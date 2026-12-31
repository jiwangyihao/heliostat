import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {tunnels,local,type Supervisor} from "./tunnel.js";
import {userUnits,fingerprint} from "./user-units.js";
const key="ssh-ed25519 "+Buffer.alloc(51,1).toString("base64");
const blue={node:"blue",session:"one",port:32001,fingerprint:fingerprint(key)};
const green={...blue,node:"green",session:"two",port:32002};
function fixture(){
 let data:Record<string,unknown>|null=null;
 const store={async getState(){return structuredClone(data)},async setState(_:string,x:Record<string,unknown>){data=structuredClone(x)}};
 const up=new Set<number>(),bad=new Set<number>(),events:string[]=[];
 const host:Supervisor={verify:t=>t.fingerprint===blue.fingerprint,async running(t){return up.has(t.port)},
 async start(t){events.push("start "+t.node);up.add(t.port)},async stop(t){events.push("stop "+t.node);up.delete(t.port)},
 async healthy(t){return !bad.has(t.port)}};
 return {store,host,events,up,bad};
}
test("first start and adoption after panel restart",async()=>{
 const f=fixture(),a=await tunnels(f.store,f.host);await a.connect(blue);await a.refresh();
 const b=await tunnels(f.store,f.host);assert.equal(b.origin(),local(blue.port));
 await Promise.all([b.connect(blue),b.refresh()]);assert.deepEqual(f.events,["start blue"]);
});
test("unhealthy routes detach, recover, restart after unit loss, stop persists",async()=>{
 const f=fixture(),a=await tunnels(f.store,f.host);await a.connect(blue);await a.refresh();
 f.bad.add(blue.port);await a.refresh();assert.equal((await a.transport("https://example.invalid/health")).status,503);
 f.bad.clear();await a.refresh();assert.ok(a.origin());f.up.clear();await a.refresh();assert.equal(a.origin(),null);
 await a.refresh();assert.ok(a.origin());await a.reconnect();await a.refresh();assert.equal(f.events.filter(e=>e.startsWith("start")).length,3);
 await a.stop();const b=await tunnels(f.store,f.host);assert.equal(b.origin(),null);assert.equal(f.up.size,0);
});
test("blue stays until green is healthy and old response drains",async()=>{
 const f=fixture();const a=await tunnels(f.store,f.host,async u=>new Response(String(u)));
 await a.connect(blue);await a.refresh();const old=await a.transport("https://example.invalid/v1/models");
 f.bad.add(green.port);await a.connect(green);await a.refresh();assert.equal(a.origin(),local(blue.port));
 f.bad.clear();await a.refresh();assert.equal(a.origin(),local(green.port));assert.equal(f.up.size,2);
 assert.equal(await old.text(),local(blue.port)+"/v1/models");await a.refresh();assert.deepEqual([...f.up],[green.port]);
});
test("mismatched pin or port collision never launches",async()=>{
 const f=fixture(),a=await tunnels(f.store,f.host);
 await assert.rejects(a.connect({...blue,fingerprint:fingerprint("ssh-ed25519 "+Buffer.alloc(51).toString("base64"))}));
 assert.deepEqual(f.events,[]);await a.connect(blue);await assert.rejects(a.connect({...green,port:blue.port}));
});
test("strict SSH pin and stable systemd identity without invoking either binary",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"tunnel-"));t.after(()=>rm(dir,{recursive:true,force:true}));
 const calls:string[][]=[];const host=userUnits({blue:{session:"one",port:blue.port,sshPort:2222,remotePort:9000,identity:join(dir,"key"),proxy:join(dir,"cli"),publicKey:key}},dir,async(c,args)=>{calls.push([c,...args]);return "active"});
 await assert.rejects(host.start({...blue,session:"two"}));assert.equal(calls.length,0);
 await host.start(blue);await host.running(blue);assert.ok(calls[0].includes("StrictHostKeyChecking=yes"));
 assert.ok(calls[0].includes("--unit="+calls[1].at(-1)));
});
import {buildApp} from "./app.js";
import {openStore} from "./store.js";
test("admin control persists across Fastify restarts without interrupting the worker",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"panel-test-"));
 const store=await openStore({test:true,casDir:dir});
 const f=fixture();f.host.initial=blue;f.up.add(blue.port);
 const opts={supervisor:f.host,control:"mock-control"};
 const headers={authorization:"Bearer mock-control"};
 let app=await buildApp(store,opts);
 t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true,force:true})});
 const url="/api/deployment/tunnel";
 assert.equal((await app.inject({url:url+"/stop",method:"POST"})).statusCode,401);
 assert.equal((await app.inject({url,headers})).json().healthy,true);
 await app.close();app=await buildApp(store,opts);
 assert.equal((await app.inject({url,headers})).json().healthy,true);
 assert.deepEqual(f.events,[]);
 assert.equal((await app.inject({url:url+"/stop",method:"POST",headers})).statusCode,200);
 await app.close();app=await buildApp(store,opts);
 assert.equal((await app.inject({url,headers})).json().healthy,false);
 assert.deepEqual(f.events,["stop blue"]);
});
test("adopt only matching SSH host key before probing the local service",async()=>{
 const dir=tmpdir();let pin=key,calls=0;
 const host=userUnits({blue:{session:"one",port:blue.port,remotePort:9000,sshPort:2222,identity:join(dir,"key"),proxy:join(dir,"cli"),publicKey:key}},dir,
   async()=>"17",async()=>{calls++;return Response.json({loaded:true})},
   async f=>f.endsWith("cmdline")?["ssh","StrictHostKeyChecking=yes","UserKnownHostsFile=hosts","ProxyCommand=cli ssh --proxy-mode -s one -i key",`127.0.0.1:${blue.port}:127.0.0.1:9000`].join("\0"):"host "+pin);
 assert.equal(await host.healthy(blue),true);pin="unknown";
 assert.equal(await host.healthy(blue),false);assert.equal(calls,1);
});
