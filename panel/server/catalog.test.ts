import test from "node:test";
import assert from "node:assert/strict";
import {catalog} from "./catalog.js";
import {alias} from "./plugins/deploy.js";
test("plugin alias discovery, upstream ID, fragmented JSON and SSE",async t=>{
 const raw="DeepSeek-V4.1-Flash-1214-STQ-3Tier-ZeroSpill";
 const registry=catalog(()=>alias,async()=>[raw],(...args)=>fetch(...args));
 assert.deepEqual((await registry.list()).map(m=>m.id),[alias.id]);
 t.mock.method(globalThis,"fetch",async(_url:string,init:RequestInit)=>{
  const body=JSON.parse(String(init.body));assert.equal(body.model,raw);
  if(!body.stream)return Response.json({model:raw,content:raw});
  const text="data: "+JSON.stringify({response:{model:raw},model:raw,content:raw})+String.fromCharCode(10,10);
  return new Response(new ReadableStream({start(c){for(const b of new TextEncoder().encode(text))c.enqueue(Uint8Array.of(b));c.close()}}),{headers:{"content-type":"text/event-stream"}});
 });
 for(const model of [alias.id,...alias.aliases,raw])for(const stream of [false,true]){
  const response=await registry.route("http://localhost/",{body:JSON.stringify({model,stream})});
  const x=stream?JSON.parse((await response.text()).slice(6)):await response.json();
  assert.equal(x.model,model);assert.equal(x.content,raw);if(stream)assert.equal(x.response.model,model);
 }
});
