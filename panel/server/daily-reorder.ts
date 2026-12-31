// SPDX-License-Identifier: MPL-2.0
import { sql } from "drizzle-orm";
import { scan } from "./engram-cooccur.js";
import type { Store } from "./store.js";

export const MASK_PIN = "079d80d0ed97be3d2fe91f510ff2631cafea8d22b3e48d36709a5eecbaef852a";
export type Identity = { model: string; hashParams: Record<string, unknown> };
type Job = Identity & {runId:string; cutoff?:Date; pageSize?:number};
const busy = new WeakSet<Store>();
const limit = 4096;

export function midnightBjt(now = new Date()) {
  const offset = 8 * 3600000;
  return new Date(Math.floor((now.getTime()+offset)/86400000)*86400000-offset);
}

// Only the trusted operator can bind a stream. Never infer identity from an upload.
export async function registerStream(store:Store, stream:string, id:Identity) {
  await store.db.execute(sql`INSERT INTO reorder_streams(stream_id,model,hash_params,mask_pin,schema_version)
    VALUES (${stream},${id.model},${JSON.stringify(id.hashParams)}::jsonb,${MASK_PIN},'CR11')`);
}

function frames(data:Buffer) {
  const result = [];
  for (let off=0;off<data.length;) {
    const session=data.readUInt32LE(off+4), pos=data.readUInt32LE(off+16);
    const n=data.readUInt32LE(off+20), words=data.readUInt32LE(off+24);
    if (pos+n>1048576) return null;
    off+=28;
    result.push({session,n,off,end:off+4*words});
    off+=4*words;
  }
  return result;
}

// Compact day partitions: row keys are decimal, unordered edges use "lower:upper".
function histogram(data:Buffer, parts:NonNullable<ReturnType<typeof frames>>, used:Map<number,number>) {
  const rows:Record<string,number>={}, edges:Record<string,number>={};
  let clipped=0;
  for (const {session,n,off,end} of parts) {
    const before=used.get(session) ?? 0;
    // CR11 suppresses empty groups, so a partial frame cannot be split by position.
    used.set(session,Math.min(limit,before+n));
    if (before+n>limit) { clipped+=n; continue; }
    const group=new Set<number>();
    for (let i=off;i<end;i+=4) {
      const word=data.readUInt32LE(i), row=word & 0x7fffffff;
      if (word>>>31) group.clear();
      if (group.has(row)) continue;
      rows[row]=(rows[row]??0)+1;
      for (const other of group) {
        const key=`${Math.min(other,row)}:${Math.max(other,row)}`;
        edges[key]=(edges[key]??0)+1;
      }
      group.add(row);
    }
  }
  return {rows,edges,clipped};
}

export async function runDaily(store:Store, job:Job) {
  const cutoff=(job.cutoff??midnightBjt()).toISOString(), size=job.pageSize??16;
  if (!Number.isInteger(size)||size<1||size>128) throw Error("invalid page size");
  const spec=JSON.stringify({model:job.model,hashParams:job.hashParams,mask:MASK_PIN,schema:"CR11",limit});
  const run=job.runId;
  // Single-connection PGlite queues transactions, so reject local overlap before submitting.
  if (busy.has(store)) throw Error("daily reorder busy");
  busy.add(store);
  try {
    return await store.db.transaction(async tx=>{
      await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
      const lock=await tx.execute(sql`SELECT pg_try_advisory_xact_lock(73417002) AS acquired`);
      if (!lock.rows[0].acquired) throw Error("daily reorder busy");
      const started=await tx.execute(sql`INSERT INTO reorder_runs(run_id,cutoff_bjt,identity_spec,state)
        VALUES (${run},${cutoff},${spec}::jsonb,'running') ON CONFLICT DO NOTHING RETURNING run_id`);
      if (!started.rows.length) {
        const same=await tx.execute(sql`SELECT run_id FROM reorder_runs WHERE run_id=${run}
          AND cutoff_bjt=${cutoff} AND identity_spec=${spec}::jsonb`);
        if (!same.rows.length) throw Error("run identity mismatch");
        return {runId:run,state:"replayed"};
      }
      let batches=0, count=0, quarantined=0, clipped=0;
      let stamp="-infinity", stream="00000000-0000-0000-0000-000000000000", seq="-1";
      for (;;) {
        // Keep timestamp microseconds and int8 precision across the JS boundary.
        const page=await tx.execute(sql`SELECT b.*,b.received_at::text stamp,b.batch_seq::text seq,
            (b.received_at AT TIME ZONE 'Asia/Shanghai')::date::text AS day,
            s.stream_id IS NULL AS unknown, c.stream_id IS NOT NULL AS conflict,
            s.model=${job.model} AND s.hash_params=${JSON.stringify(job.hashParams)}::jsonb
              AND s.mask_pin=${MASK_PIN} AND s.schema_version='CR11' AS compatible
          FROM engram_cooccur_batches b LEFT JOIN reorder_streams s USING(stream_id)
          LEFT JOIN reorder_conflicts c USING(stream_id,batch_seq)
          LEFT JOIN reorder_applied a USING(stream_id,batch_seq)
          WHERE b.received_at < ${cutoff} AND a.stream_id IS NULL
            AND (b.received_at,b.stream_id,b.batch_seq)>(${stamp}::timestamptz,${stream}::uuid,${seq}::bigint)
          ORDER BY b.received_at,b.stream_id,b.batch_seq LIMIT ${size}`);
        if (!page.rows.length) break;
        for (const b of page.rows) {
          stamp=String(b.stamp); stream=String(b.stream_id); seq=String(b.seq);
          const data=Buffer.from(b.payload as Uint8Array);
          const stats=scan(data);
          const parts=typeof stats==="number" ? null : frames(data);
          const reason=b.conflict?"conflict":b.unknown?"unregistered":!b.compatible?"identity":
            !Number.isSafeInteger(Number(seq))||!parts||typeof stats==="number"?"invalid":
            stats.frames!==b.frames||stats.positions!==b.positions||stats.coldRows!==b.cold_rows?"counts":null;
          if (reason || !parts) {
            await tx.execute(sql`INSERT INTO reorder_alerts VALUES (${run},${stream},${seq},${reason})`);
            ++quarantined; continue;
          }
          const claimed=await tx.execute(sql`INSERT INTO reorder_applied VALUES (${stream},${seq},${run})
            ON CONFLICT DO NOTHING RETURNING batch_seq`);
          if (!claimed.rows.length) continue;
          const sessions=[...new Set(parts.map(f=>f.session))];
          const prior=await tx.execute(sql`SELECT session_id,positions FROM reorder_sessions WHERE stream_id=${stream}
            AND session_id IN (${sql.join(sessions.map(x=>sql`${x}`),sql`,`)})`);
          const used=new Map<number,number>(prior.rows.map(x=>[Number(x.session_id),Number(x.positions)]));
          const h=histogram(data,parts,used);
          await tx.execute(sql`INSERT INTO reorder_sessions VALUES
            ${sql.join([...used].map(([id,n])=>sql`(${stream},${id},${n})`),sql`,`)}
            ON CONFLICT(stream_id,session_id) DO UPDATE SET positions=excluded.positions`);
          await tx.execute(sql`INSERT INTO reorder_shards VALUES (${run},${b.day},${stream},${seq},
            ${JSON.stringify(h.rows)}::jsonb,${JSON.stringify(h.edges)}::jsonb)`);
          ++batches; count+=parts.length; clipped+=h.clipped;
        }
      }
      await tx.execute(sql`INSERT INTO reorder_watermarks
        SELECT ${run},stream_id,max(batch_seq),max(batch_seq)::numeric+1-count(*)
        FROM reorder_applied GROUP BY stream_id`);
      const state=batches?"complete":"empty";
      await tx.execute(sql`UPDATE reorder_runs SET state=${state},completed_at=clock_timestamp(),
        batches=${batches},frames=${count},quarantined=${quarantined},clipped_positions=${clipped} WHERE run_id=${run}`);
      return {runId:run,state,batches,frames:count,quarantined,clipped};
    });
  } finally { busy.delete(store); }
}
