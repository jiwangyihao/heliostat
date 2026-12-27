// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,rm,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openStore } from "./store.js";
import { buildApp } from "./app.js";

test("Fastify + PGlite: isolated controls, hot reload, telemetry, approvals and CAS",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"panel-"));
  const store=await openStore({test:true,casDir:join(dir,"blobs/sha256")});
  const control=randomUUID(), artifact=randomUUID();
  await writeFile(join(dir,"basalt.tar.gz"),"synthetic");
  const app=await buildApp(store,{control,artifact,imports:dir});
  t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true})});
  async function call(url:string,payload?:object,token:string=control,status=200){
    const r=await app.inject({url:`/api/${url}`,method:payload?"POST":"GET",headers:{authorization:`Bearer ${token}`},payload});
    assert.equal(r.statusCode,status,`${url}: ${r.body.slice(0,180)}`); return r;
  }
  await call("deploy",{},artifact,401);
  await call("artifacts/basalt.tar.gz",undefined,control,401);
  assert.equal((await call("artifacts/basalt.tar.gz",undefined,artifact)).body,"synthetic");
  for(const name of ["artifacts/secret.json","artifacts/..%2Fsecret","blobs/invalid"]) await call(name,undefined,artifact,404);
  for(const p of (await call("status")).json().plugins) await call(`plugins/${p.id}/reload`,{});
  await call("plugins/constructor/reload",{},control,404);
  const d=(await call("deploy",{})).json().result;
  assert.equal(d.env.HF_HUB_ENABLE_HF_TRANSFER,"0"); assert.equal(d.max_running,16);
  await call("deploy",{source:"other"},control,400);
  await call("telemetry/deep_capture",{seconds:30});
  const sample=(await call("telemetry/runtime",{domain:"code",scheduler:{total_tps:42},timeline:[[1,2,3]]})).json().result;
  assert.ok(sample.remaining_s>0);
  assert.deepEqual((await call(`blobs/${sample.trace.sha256}`,undefined,artifact)).json(),[[1,2,3]]);
  assert.equal((await call("status")).json().samples[0].scheduler.total_tps,42);
  await call("telemetry/deep_capture",{seconds:0});
  const profile={domain:"code",shape:[40,384],hits:Array(15360).fill(1)};
  await call("telemetry/experts",{...profile,hits:[]},control,400);
  await call("telemetry/experts",profile);
  assert.deepEqual((await call("artifacts/expert-profile.json",undefined,artifact)).json(),profile);
  const proof={seconds:60,healthy:true,defense:true,writing:true};
  await call("autotune/plan",{});
  await call("autotune/commit",proof,control,400);
  await call("autotune/approve",{});
  await call("autotune/commit",proof);
  const device=(n:number)=>({total_bytes:n*10+15,reserve_bytes:5,fixed_bytes:5});
  await call("autotune/plan",{sensitivity:{code:profile.hits},pool:{hot:2.25,cold:2,high_ids:[]},
    budget:{cold_bytes:10,hot_bytes:15,gpu:device(4608),host:device(10752)}});
  await call("autotune/approve",{});
  await call("autotune/commit",proof,control,400);
  await call("autotune/commit",{...proof,artifacts:{engine:"engine",weights:"weights"},layout_verified:true});
  assert.equal((await call("artifacts/startup-plan.json",undefined,artifact)).json().level,2);
  await call("autotune/rollback",{});
  assert.equal((await call("autotune/status",{})).json().result.current.level,1);
});
