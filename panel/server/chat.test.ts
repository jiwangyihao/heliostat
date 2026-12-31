import {legacy} from "./tunnel.js";
import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {registerChat} from "./chat.js";
test("listed but still loading is not ready",async t=>{
 const app=Fastify(); t.after(()=>app.close());let loaded=false;
 registerChat(app,async()=>Response.json({loaded}),async()=>["fixture"]);
 assert.equal((await app.inject("/chat/status")).json().ready,false);
 loaded=true;assert.equal((await app.inject("/chat/status")).json().ready,true);
});
test("first SSE arrives before EOF, fixed upstream, no forwarded credentials",async t=>{
 const app=Fastify(); t.after(()=>app.close());
 let finish!:()=>void; const encoder=new TextEncoder();
 registerChat(app,async (url,init)=>{
  assert.equal(url,legacy+"/v1/chat/completions");
  assert.equal(JSON.parse(String(init?.body)).model,"test-model");
  assert.equal(JSON.parse(String(init?.body)).max_tokens,undefined);
  assert.equal(new Headers(init?.headers).has("authorization"),false);
  return new Response(new ReadableStream({start(c){
   c.enqueue(encoder.encode("data: first"));finish=()=>{c.enqueue(encoder.encode("data: [DONE]"));c.close()}
  }}),{headers:{"content-type":"text/event-stream"}})
 },async()=>["test-model"]);
 const base=await app.listen({host:"127.0.0.1",port:0});
 const response=await fetch(base+"/chat",{method:"POST",signal:AbortSignal.timeout(3000),headers:{authorization:"Bearer synthetic","content-type":"application/json"},body:JSON.stringify({messages:[{role:"user",content:"你好"}]})});
 assert.equal(response.status,200);
 const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader();
 assert.equal((await reader.read()).value,"data: first");finish();
 assert.equal((await reader.read()).value,"data: [DONE]");assert.ok((await reader.read()).done);
});

test("status tracks discovery and rejects stale models before forwarding",async t=>{
 const app=Fastify(); t.after(()=>app.close());
 let available=["one","two"],calls=0;
 registerChat(app,async url=>{calls++;assert.equal(url,legacy+"/health");return new Response()},async()=>available);
 assert.deepEqual((await app.inject("/chat/status")).json(),{ready:true,models:available});
 const post=()=>app.inject({method:"POST",url:"/chat",payload:{model:"two",messages:[{role:"user",content:"hi"}]}});
 available=["one"];assert.equal((await post()).statusCode,400);
 available=[];assert.deepEqual((await app.inject("/chat/status")).json(),{ready:false,models:[]});
 assert.equal((await post()).statusCode,503);assert.equal(calls,1);
});

test("ten simultaneous streams: disconnect cancels only its own upstream",{timeout:10000},async t=>{
 const app=Fastify(); t.after(()=>app.close());
 const streams=new Map<number,{signal:AbortSignal;finish:()=>void}>();
 registerChat(app,async (_,init)=>{
  const {model,messages}=JSON.parse(String(init?.body));
  const id=Number(messages[0].content);assert.equal(model,"second");
  return new Response(new ReadableStream({start(c){
   c.enqueue(new TextEncoder().encode(`data: ${id}\n\n`));
   streams.set(id,{signal:init!.signal!,finish(){c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));c.close()}});
  }}),{headers:{"content-type":"text/event-stream"}});
 },async()=>["first","second"]);
 const base=await app.listen({host:"127.0.0.1",port:0});
 const readers=await Promise.all(Array.from({length:10},async(_,id)=>{
  const r=await fetch(base+"/chat",{method:"POST",signal:AbortSignal.timeout(5000),headers:{"content-type":"application/json"},
   body:JSON.stringify({model:"second",messages:[{role:"user",content:String(id)}]})});
  assert.equal(r.status,200);
  const reader=r.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.equal((await reader.read()).value,`data: ${id}\n\n`);return reader;
 }));
 const disconnected=new Promise<void>(resolve=>streams.get(0)!.signal.addEventListener("abort",()=>resolve(),{once:true}));
 await readers[0].cancel();await disconnected;
 for(let id=1;id<10;id++){
  const stream=streams.get(id)!;assert.equal(stream.signal.aborted,false);stream.finish();
  assert.equal((await readers[id].read()).value,"data: [DONE]\n\n");assert.ok((await readers[id].read()).done);
 }
});

test("capacity is held through EOF and released after streaming",{timeout:5000},async t=>{
 const app=Fastify(); t.after(()=>app.close());
 const held:ReadableStreamDefaultController<Uint8Array>[]=[];
 let notifyFull!:()=>void;
 const full=new Promise<void>(resolve=>{notifyFull=resolve});
 registerChat(app,async()=>new Response(new ReadableStream<Uint8Array>({start(c){
  held.push(c);if(held.length===32)notifyFull();
 }}),{headers:{"content-type":"text/event-stream"}}),async()=>["one"]);
 const post=()=>app.inject({method:"POST",url:"/chat",payload:{messages:[{role:"user",content:"hi"}]}}).then(r=>r.statusCode);
 const replies=Array.from({length:32},post);await full;
 assert.equal(await post(),429);
 for(const c of held)c.close();
 assert.deepEqual(await Promise.all(replies),Array(32).fill(200));
 const result=await app.inject({method:"POST",url:"/chat",payload:{model:"missing",messages:[{role:"user",content:"hi"}]}});
 assert.equal(result.statusCode,400);
});
test("chat forwards effort and preserves reasoning deltas",async t=>{
 const app=Fastify();t.after(()=>app.close());
 const {activeModels}=await import("./models.js");
 const old=process.env.HELIOSTAT_COLAB_MODELS;delete process.env.HELIOSTAT_COLAB_MODELS;t.after(()=>{if(old!==undefined)process.env.HELIOSTAT_COLAB_MODELS=old});
 const reasoning={supported_efforts:["high","none"],default_effort:"high"};
 t.mock.method(globalThis,"fetch",async()=>Response.json({data:[{id:"fixture-effort",reasoning}]}));
 const frames=["data: "+JSON.stringify({choices:[{delta:{reasoning_content:"fixture"}}]}),"data: [DONE]", ""].join(String.fromCharCode(10,10));
 registerChat(app,async(url,init)=>{if(String(url).endsWith("/health"))return Response.json({loaded:true});assert.equal(JSON.parse(String(init?.body)).reasoning_effort,"high");return new Response(frames,{headers:{"content-type":"text/event-stream"}})},activeModels);
 assert.deepEqual((await app.inject("/chat/status")).json().reasoning["fixture-effort"],reasoning);
 const send=(reasoning_effort:string)=>app.inject({method:"POST",url:"/chat",payload:{reasoning_effort,messages:[{role:"user",content:"hi"}]}});
 assert.equal((await send("invalid")).statusCode,400);assert.equal((await send("high")).body,frames);
});
