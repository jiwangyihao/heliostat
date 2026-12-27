import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {Readable} from "node:stream";
import {Monitor,probe} from "./monitor.js";
test("rolling latency, throughput, errors and expiration",()=>{
 let time=0;const m=new Monitor(()=>time),a=m.begin();assert.equal(m.snapshot().active,1);
 time=100;a.event({choices:[{delta:{content:"sample"}}]});time=1000;a.event({usage:{completion_tokens:20}});a.event("[DONE]");a.finish();a.finish();
 const b=m.begin();b.finish(false);const w=m.snapshot().windows[0];assert.equal(w.ttft.p95,100);assert.equal(w.tps.avg,20);assert.equal(w.errors,1);assert.equal(w.success,.5);
 time+=60000;assert.deepEqual(m.snapshot().windows.map(w=>w.count),[0,2,2]);time+=240000;assert.deepEqual(m.snapshot().windows.map(w=>w.count),[0,0,2]);time+=600000;assert.equal(m.snapshot().windows[2].count,0);
});
test("fragmented SSE stays byte identical",async t=>{
 const app=Fastify(),m=new Monitor();m.install(app);t.after(()=>app.close());
 const body=["data: "+JSON.stringify({choices:[{delta:{content:"示例"}}]}),"","data: [DONE]", "", ""].join(String.fromCharCode(10));
 app.post("/api/chat",async(_,reply)=>reply.type("text/event-stream").send(Readable.from([...Buffer.from(body)].map(x=>Buffer.from([x])))));
 const r=await app.inject({url:"/api/chat",method:"POST"});assert.equal(r.body,body);await new Promise(r=>setImmediate(r));assert.equal(m.snapshot().windows[0].success,1);assert.equal(m.snapshot().active,0);
});
test("unready health and private fields",async()=>{const r=await probe(async()=>Response.json({loaded:false,data:[{id:"demo"}],conversation:"internal"}));assert.equal(r.ready,false);assert.ok(!JSON.stringify(r).includes("internal"))});
