// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openStore} from "./store.js";
import {buildApp} from "./app.js";

test("public telemetry: scoped issuance, expiry, isolation and replay",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"ingest-")),control=randomUUID(),token=randomUUID();
 const store=await openStore({test:true,casDir:dir});
 const app=await buildApp(store,{control,telemetryIngest:{token,expiresAtMs:Date.now()-1},publicOrigin:{override:"https://panel.example.org"}});
 t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true})});
 const grant="/api/deployment/telemetry-grant";
 const post=(url:string,key:string,payload:object={},pub=true)=>app.inject({method:"POST",url,payload,headers:{authorization:`Bearer ${key}`,...(pub?{"x-panel-public":"1"}:{})}});
 const runtime="/api/telemetry/runtime";
 for(const key of [control,token,randomUUID()])assert.equal((await post(runtime,key,{domain:"code"})).statusCode,401);
 assert.equal((await post(grant,control)).statusCode,401);
 const issued=await post(grant,control,{},false);assert.equal(issued.statusCode,200);
 const key=issued.json().token;assert.ok(key && key!==control);
 assert.equal((await post(runtime,key,{domain:"code"})).statusCode,200);
 assert.equal((await post("/api/telemetry/experts",key,{domain:"code",shape:[40,384],hits:Array(15360).fill(0)})).statusCode,200);
 assert.equal(await store.readObject("expert-profile.json"),null);
 const data=Buffer.alloc(28);data.writeUInt32LE(0x43523131);data.writeUInt32LE(1,20);
 const headers={authorization:`Bearer ${key}`,"x-panel-public":"1","x-cr11-stream":randomUUID(),"x-cr11-seq":"0","content-type":"application/octet-stream"};
 for(const duplicate of [false,true]){const r=await app.inject({method:"POST",url:"/api/telemetry/engram_cooccur",headers,payload:data});assert.equal(r.statusCode,200);assert.equal(r.json().result.duplicate,duplicate)}
 for(const url of [grant,"/api/telemetry/deep_capture","/api/deploy",runtime+"?other"])assert.equal((await post(url,key)).statusCode,401);
 for(const url of ["/api/status","/api/telemetry/experts","/api/deployment/origin"])assert.equal((await app.inject({method:"GET",url,headers})).statusCode,401);
});
