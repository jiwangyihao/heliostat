import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {tunnels,local,type Supervisor} from "./tunnel.js";
const blue={instanceId:"blue",generation:1,localPort:32001,remotePort:9000,probe:"/health" as const};
const green={...blue,instanceId:"green",generation:2,localPort:32002};
function fixture(){
 let data:Record<string,unknown>|null=null;
 const store={async getState(){return structuredClone(data)},async setState(_:string,x:Record<string,unknown>){data=structuredClone(x)}};
 const up=new Set<number>(),bad=new Set<number>(),events:string[]=[];
 const host:Supervisor={compute:{accepts:t=>t.generation>0,async run(){},
 async reconcile(t){if(!up.has(t.localPort)){events.push("start "+t.instanceId);up.add(t.localPort);return false}return !bad.has(t.localPort)},
 async disconnect(t){if(!up.has(t.localPort))return;events.push("stop "+t.instanceId);up.delete(t.localPort)}},
 model:{engineId:"fixture",preview:()=>({}),async start(t){events.push("load "+t.generation)},async stop(t){events.push("unload "+t.generation)},async healthy(){return true}}};
 return {store,host,events,up,bad};
}
test("first start and adoption after panel restart",async()=>{
 const f=fixture(),a=await tunnels(f.store,f.host);await a.connect(blue);await a.refresh();
 const b=await tunnels(f.store,f.host);assert.equal(b.origin(),local(blue.localPort));
 await Promise.all([b.connect(blue),b.refresh()]);assert.deepEqual(f.events,["start blue"]);
});
test("unhealthy routes detach, recover, restart after unit loss, stop persists",async()=>{
 const f=fixture(),a=await tunnels(f.store,f.host);await a.connect(blue);await a.refresh();
 f.bad.add(blue.localPort);await a.refresh();assert.equal((await a.transport("https://example.invalid/health")).status,503);
 f.bad.clear();await a.refresh();assert.ok(a.origin());f.up.clear();await a.refresh();assert.equal(a.origin(),null);
 await a.refresh();assert.ok(a.origin());await a.reconnect();await a.refresh();assert.equal(f.events.filter(e=>e.startsWith("start")).length,3);
 await a.stop();const b=await tunnels(f.store,f.host);assert.equal(b.origin(),null);assert.equal(f.up.size,0);
});
test("blue stays until green is healthy and old response drains",async()=>{
 const f=fixture();const a=await tunnels(f.store,f.host,async u=>new Response(String(u)));
 await a.connect(blue);await a.refresh();const old=await a.transport("https://example.invalid/v1/models");
 f.bad.add(green.localPort);await a.connect(green);await a.refresh();assert.equal(a.origin(),local(blue.localPort));
 f.bad.clear();await a.refresh();assert.equal(a.origin(),local(green.localPort));assert.equal(f.up.size,2);
 assert.equal(await old.text(),local(blue.localPort)+"/v1/models");await a.refresh();assert.deepEqual([...f.up],[green.localPort]);
});
test("connection loss and restart never reload; retire only after promotion",async()=>{
 const f=fixture(),a=await tunnels(f.store,f.host);await a.connect(blue,true);await a.refresh();
 await a.pause();assert.ok(!f.events.includes("unload 1"));await a.reconnect();await a.refresh();f.up.clear();await a.refresh();await a.refresh();await a.reconnect();await a.refresh();
 const b=await tunnels(f.store,f.host);await b.connect(blue,true);
 assert.equal(f.events.filter(x=>x==="load 1").length,1);
 await assert.rejects(b.connect({...green,localPort:blue.localPort},true));
 await b.connect(green,true);assert.equal(b.origin(),local(blue.localPort));await b.refresh();
 assert.equal(b.origin(),local(green.localPort));assert.equal(f.events.at(-1),"unload 1");
 await b.stop();assert.equal(f.events.at(-1),"unload 2");
});
import {buildApp} from "./app.js";
import {openStore} from "./store.js";
test("admin control persists across Fastify restarts without interrupting the worker",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"panel-test-"));
 const store=await openStore({test:true,casDir:dir});
 const f=fixture();f.host.compute.initial=blue;f.up.add(blue.localPort);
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
