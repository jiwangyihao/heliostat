// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { buildApp } from "./app.js";
import { openStore } from "./store.js";

function frame(...words:number[]) {
  const b = Buffer.alloc(28 + 4 * words.length);
  [0x43523131,1,2,0,3,1,words.length,...words].forEach((w,i) => b.writeUInt32LE(w,4*i));
  return b;
}

test("CR11: protected ordered binary ingestion and idempotent totals", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cr11-"));
  const store = await openStore({test:true,casDir:dir});
  const control = randomUUID(), stream = randomUUID();
  const app = await buildApp(store,{control});
  t.after(async () => { await app.close(); await store.close(); await rm(dir,{recursive:true}); });
  const post = (payload:Buffer, seq="0", auth:string=control, type="application/octet-stream") => app.inject({
    method:"POST", url:"/api/telemetry/engram_cooccur", payload,
    headers:{authorization:`Bearer ${auth}`,"content-type":type,"x-cr11-stream":stream,"x-cr11-seq":seq}
  });
  const batch = Buffer.concat([frame(0x80000001, 2, 0x80000003), frame()]);
  assert.equal((await post(batch,"0","wrong")).statusCode,401);
  assert.equal((await post(batch,"0",control,"application/json")).statusCode,415);
  for (const data of [Buffer.alloc(0),frame(2),frame(0x80000000+768022850),batch.subarray(0,-1),frame(0x80000001,...Array(8).fill(1))])
    assert.equal((await post(data)).statusCode,400);
  assert.equal((await post(batch,"-1")).statusCode,400);
  assert.equal((await post(Buffer.alloc(1048577))).statusCode,413);
  assert.equal((await post(Buffer.concat(Array(1025).fill(frame())))).statusCode,413);
  const first = await post(batch,"1");
  assert.equal(first.statusCode,200,first.body);
  assert.deepEqual(first.json().result,{frames:2,positions:2,coldRows:3,duplicate:false});
  assert.equal((await post(batch,"1")).json().result.duplicate,true);
  assert.equal((await post(frame(),"1")).statusCode,409);
  assert.equal((await post(frame())).statusCode,200);
  const rows = await store.db.execute(sql`SELECT payload FROM engram_cooccur_batches ORDER BY batch_seq`);
  assert.deepEqual(rows.rows.map(r=>Buffer.from(r.payload as Uint8Array)),[frame(),batch]);
  const totals = await store.db.execute(sql`SELECT batches,frames,positions,cold_rows FROM engram_cooccur_totals`);
  assert.deepEqual(Object.values(totals.rows[0]).map(Number),[2,3,3,3]);
  const full = Buffer.concat(Array(1024).fill(frame()));
  await store.db.execute(sql`ALTER TABLE engram_cooccur_batches RENAME TO unavailable_batches`);
  assert.equal((await post(full,"2")).statusCode,503);
  await store.db.execute(sql`ALTER TABLE unavailable_batches RENAME TO engram_cooccur_batches`);
  assert.equal((await post(full,"2")).json().result.frames,1024);
  const burst = await Promise.all(Array.from({length:40},()=>post(batch,"1")));
  assert.ok(burst.some(r=>r.statusCode===429));
  assert.ok(burst.every(r=>[200,429].includes(r.statusCode)));
});
