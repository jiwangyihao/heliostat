// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {sql} from "drizzle-orm";
import {openStore, type Store} from "./store.js";
import {midnightBjt, registerStream, runDaily} from "./daily-reorder.js";

const identity={model:"fixture",hashParams:{seed:7}};
const cutoff=new Date("2026-12-31T16:00:00Z");
const job=()=>({...identity,cutoff,runId:randomUUID(),pageSize:1});
function frame(words=[0x80000009,3,3,0x80000003,9], n=1) {
  const b=Buffer.alloc(28+4*words.length);
  [0x43523131,1,2,0,0,n,words.length,...words].forEach((x,i)=>b.writeUInt32LE(x,4*i));return b;
}
async function add(s:Store,id:string,seq:number,data=frame(),at="2026-12-31T15:59:59.999999Z",n=1){
  await s.db.execute(sql`INSERT INTO engram_cooccur_batches VALUES (${id},${seq},${at},1,${n},5,${data})`);
}
async function values(s:Store) {
  return (await s.db.execute(sql`SELECT day_bjt::text AS day,batch_seq::text seq,row_freq,edge_freq FROM reorder_shards ORDER BY batch_seq`)).rows;
}

test("daily ledger",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"daily-"));
  const db=async()=>{const s=await openStore({test:true,casDir:dir});t.after(()=>s.close());return s;};
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const s=await db(), stream=randomUUID();
  await registerStream(s,stream,identity);
  await t.test("midnight, microsecond cursor, holes, late arrivals and replay",async()=>{
    assert.equal(midnightBjt(new Date("2026-12-31T16:00:01Z")).toISOString(),cutoff.toISOString());
    await add(s,stream,2);await add(s,stream,0);await add(s,stream,3,frame(),cutoff.toISOString());
    const batch=job();assert.equal((await runDaily(s,batch)).batches,2);
    assert.equal((await runDaily(s,batch)).state,"replayed");
    await assert.rejects(runDaily(s,{...batch,model:"other"}),/identity/);
    assert.equal(Number((await s.db.execute(sql`SELECT missing FROM reorder_watermarks`)).rows[0].missing),1);
    assert.deepEqual((await values(s))[0],{day:"2026-12-31",seq:"0",row_freq:{3:2,9:2},edge_freq:{"3:9":2}});
    await add(s,stream,1,frame(),"2026-12-30T15:00:00Z");
    const late=job();assert.equal((await runDaily(s,late)).batches,1);
    assert.equal(Number((await s.db.execute(sql`SELECT missing FROM reorder_watermarks WHERE run_id=${late.runId}`)).rows[0].missing),0);
    assert.equal((await runDaily(s,job())).state,"empty");
    assert.equal((await values(s)).length,3);
    await assert.rejects(s.db.execute(sql`DELETE FROM reorder_shards`));
  });
  await t.test("mid-run failure rolls back, retry equals fresh replay",async()=>{
    const replay=await db();await registerStream(replay,stream,identity);
    for (const i of [2,0,1]) await add(replay,stream,i,frame(),i===1?"2026-12-30T15:00:00Z":"2026-12-31T15:59:59.999999Z");
    await replay.db.execute(sql`ALTER TABLE reorder_shards ADD CONSTRAINT crash CHECK(batch_seq<>0)`);
    const attempt=job();await assert.rejects(runDaily(replay,attempt));
    for(const name of ["reorder_runs","reorder_sessions","reorder_applied","reorder_shards"])
      assert.equal((await replay.db.execute(sql`SELECT * FROM ${sql.identifier(name)}`)).rows.length,0);
    await replay.db.execute(sql`ALTER TABLE reorder_shards DROP CONSTRAINT crash`);
    assert.equal((await runDaily(replay,attempt)).batches,3);assert.deepEqual(await values(replay),await values(s));
  });
  await t.test("unregistered, incompatible, malformed, out of bounds, conflict and count mismatch",async()=>{
    const unknown=randomUUID(),wrong=randomUUID();await registerStream(s,wrong,{...identity,model:"wrong"});
    await add(s,unknown,0);await add(s,wrong,0);await add(s,stream,4,Buffer.alloc(5));
    await add(s,stream,5,frame([0x80000000+768022850]));await add(s,stream,6,frame([0x80000001]));
    await add(s,stream,7);await s.db.execute(sql`INSERT INTO reorder_conflicts VALUES (${stream},7)`);
    await add(s,stream,8);const result=await runDaily(s,job());
    assert.equal(result.quarantined,6);assert.equal(result.batches,1);
    await registerStream(s,unknown,identity);assert.equal((await runDaily(s,job())).batches,1);
  });
  await t.test("session budget spans pages and runs",async()=>{
    const id=randomUUID();await registerStream(s,id,identity);
    for(let i=0;i<16;i++)await add(s,id,i,frame(undefined,256),undefined,256);
    await runDaily(s,job());await add(s,id,16);assert.equal((await runDaily(s,job())).clipped,1);
    const row=(await s.db.execute(sql`SELECT row_freq,edge_freq FROM reorder_shards WHERE stream_id=${id} AND batch_seq=16`)).rows[0];
    assert.deepEqual(row,{row_freq:{},edge_freq:{}});
  });
  await t.test("wrong mask and post-commit conflict never reach training",async()=>{
    const id=randomUUID();
    await s.db.execute(sql`INSERT INTO reorder_streams(stream_id,model,hash_params,mask_pin,schema_version)
      VALUES (${id},${identity.model},${JSON.stringify(identity.hashParams)}::jsonb,${'0'.repeat(64)},'CR11')`);
    await add(s,id,0);const run=job();await runDaily(s,run);
    assert.equal((await s.db.execute(sql`SELECT reason FROM reorder_alerts WHERE stream_id=${id} AND run_id=${run.runId}`)).rows[0].reason,"identity");
    await s.db.execute(sql`INSERT INTO reorder_conflicts VALUES (${stream},0)`);
    assert.equal((await s.db.execute(sql`SELECT * FROM reorder_training WHERE stream_id=${stream} AND batch_seq=0`)).rows.length,0);
    assert.equal((await s.db.execute(sql`SELECT * FROM reorder_shards WHERE stream_id=${stream} AND batch_seq=0`)).rows.length,1);
  });
  await t.test("concurrent invocation rejected",async()=>{
    const a=runDaily(s,job());await assert.rejects(runDaily(s,job()),/busy/);await a;
  });
});
