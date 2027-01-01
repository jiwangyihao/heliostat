// SPDX-License-Identifier: MPL-2.0
import {test,type TestContext} from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {modelSource} from "./models.js";
import {catalog} from "./catalog.js";
import {registerOpenAI} from "./openai.js";

const headers={authorization:"Bearer test",cookie:"example=mock"};
const url="/v1/chat/completions";
const payload={model:"deepseek-v4.1-flash",messages:[{role:"user",content:"Hello"}]};
function setup(t:TestContext,transport:typeof fetch=async()=>{throw Error()}){
  const previous=process.env.HELIOSTAT_COLAB_MODELS;
  process.env.HELIOSTAT_COLAB_MODELS=payload.model;
  t.after(()=>{if(previous===undefined)delete process.env.HELIOSTAT_COLAB_MODELS;else process.env.HELIOSTAT_COLAB_MODELS=previous});
  const app=Fastify(),records:number[][]=[];
  const mock=t.mock.fn(transport);
  const activeModels=modelSource(mock,()=>"fixture");
  registerOpenAI(app,{key:async req=>req.headers.authorization===headers.authorization?{id:7}:null,
    record:async(id,n)=>{await new Promise<void>(resolve=>setImmediate(resolve));records.push([id,n])}},catalog(undefined,activeModels,mock));
  t.after(()=>app.close());
  return {app,records,mock,activeModels,post:(extra:object={})=>app.inject({method:"POST",url,headers,payload:{...payload,...extra}})};
}

test("authentication, model listing, body and rate limits",async t=>{
  const {app,post,mock}=setup(t);
  assert.equal((await app.inject("/v1/models")).statusCode,401);
  assert.equal((await app.inject({method:"POST",url,payload})).statusCode,401);
  for(const bad of [{model:"unknown"},{messages:[]},{max_tokens:262145},{api_key:"test"},{stream:"true"}])
    assert.equal((await post(bad)).statusCode,400);
  assert.equal((await post({messages:[{role:"user",content:"x".repeat(16777217)}]})).statusCode,413);
  const list=()=>app.inject({url:"/v1/models",headers});
  assert.equal((await list()).json().data[0].id,payload.model);
  for(let i=0;i<53;i++)assert.equal((await list()).statusCode,200);
  assert.equal((await list()).statusCode,429);
  assert.equal(mock.mock.callCount(),0);
});

test("fixed upstream without credentials; non-streaming usage",async t=>{
  const result={choices:[],usage:{total_tokens:17}};
  const {post,records,mock}=setup(t,async()=>Response.json(result));
  assert.deepEqual((await post({max_completion_tokens:64})).json(),result);
  const [target,init]=mock.mock.calls[0].arguments;
  assert.equal(target,"/v1/chat/completions");
  assert.equal(init?.redirect,"error");
  assert.deepEqual(init?.headers,{"Content-Type":"application/json",Accept:"application/json"});
  assert.deepEqual(JSON.parse(String(init?.body)),{...payload,max_tokens:64,stream:false});
  assert.deepEqual(records,[[7,17]]);
});

test("SSE split across bytes, opt-in usage and exactly one record",async t=>{
  const text="data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n\r\ndata: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":4}}\n\ndata: [DONE]\n\n";
  const {post,records,mock}=setup(t,async()=>new Response(new ReadableStream({start(c){
    for(const b of Buffer.from(text))c.enqueue(Uint8Array.of(b));c.close();
  }}),{headers:{"content-type":"text/event-stream"}}));
  for(const include_usage of [false,true]){
    const r=await post({stream:true,stream_options:{include_usage}});
    assert.match(r.body,/你好/);assert.ok(r.body.includes("data: [DONE]"));
    assert.equal(r.body.includes("usage"),include_usage);
  }
  assert.equal(JSON.parse(String(mock.mock.calls[0].arguments[1]?.body)).stream_options.include_usage,true);
  assert.deepEqual(records,[[7,7],[7,7]]);
});

test("same-key parallel request reaches upstream; disconnect aborts upstream and frees slot",async t=>{
  const client=globalThis.fetch;
  let notify!:()=>void;
  const cancelled=new Promise<void>(resolve=>{notify=resolve});
  const {app,post}=setup(t,async(_,init)=>{
    if(JSON.parse(String(init?.body)).stream===false)return new Response("private upstream message",{status:500});
    return new Response(new ReadableStream({start(c){
      c.enqueue(Buffer.from("data: {}\n\n"));
      init?.signal?.addEventListener("abort",()=>{c.close();notify()});
    }}),{headers:{"content-type":"text/event-stream"}});
  });
  const origin=await app.listen({host:"127.0.0.1",port:0});
  const controller=new AbortController();
  const r=await client(origin+url,{method:"POST",headers:{...headers,"Content-Type":"application/json"},
    body:JSON.stringify({...payload,stream:true}),signal:controller.signal});
  try{assert.equal((await post()).statusCode,503)}finally{controller.abort()}
  assert.equal(r.status,200);
  await cancelled;
  const retry=await post();assert.equal(retry.statusCode,503);assert.doesNotMatch(retry.body,/private/);
});

test("configured models override discovery; supported OpenAI fields pass through",async t=>{
  const {app,mock,post,records}=setup(t,async()=>Response.json({choices:[],usage:{total_tokens:9}}));
  process.env.HELIOSTAT_COLAB_MODELS=" first, second,first, ,";
  const list=await app.inject({url:"/v1/models",headers});
  assert.deepEqual(list.json().data.map((m:{id:string})=>m.id),["first","second"]);
  assert.equal((await post()).statusCode,400);
  const args={model:"second",reasoning_effort:"high",frequency_penalty:-1,presence_penalty:2,seed:3,user:"abc",
    tools:[{type:"function",function:{name:"weather",parameters:{type:"object"}}}],
    tool_choice:{type:"function",function:{name:"weather"}},parallel_tool_calls:false,
    messages:[...payload.messages,{role:"assistant",content:null,tool_calls:[{id:"c1",type:"function",
      function:{name:"weather",arguments:"{}"}}]},{role:"tool",tool_call_id:"c1",content:"sunny"}],
    response_format:{type:"json_schema",json_schema:{name:"forecast",strict:true,schema:{type:"object"}}}};
  assert.equal((await post(args)).statusCode,200);
  assert.deepEqual(JSON.parse(String(mock.mock.calls[0].arguments[1]?.body)),{...args,stream:false});
  assert.deepEqual(records,[[7,9]]);
  for(const bad of [{frequency_penalty:3},{presence_penalty:-3},{seed:1.5},{n:2},{base_url:"http://example.org"},
    {tools:[{type:"function",function:{name:"f",api_key:"secret"}}]},{messages:[{role:"assistant",content:null}]}])
    assert.equal((await post({model:"first",...bad})).statusCode,400);
  assert.equal(mock.mock.callCount(),1);
});

test("model discovery is shared, bounded and never falls back to a fake model",async t=>{
  let now=Date.now(),online=true;
  t.mock.method(Date,"now",()=>now);
  const {app,mock,post,activeModels}=setup(t,async()=>{
    if(!online)throw Error("offline");
    return Response.json({data:[{id:"local",created:1798375873,context_length:mock.mock.callCount()>1?1048576:65536,architecture:{input_modalities:["text"],output_modalities:["text"]},basalt:{slots:16},reasoning:{supported_efforts:["low","high"],default_effort:"high"}},{id:"local"},{id:null},null,{id:""}]});
  });
  delete process.env.HELIOSTAT_COLAB_MODELS;
  assert.deepEqual(await Promise.all([activeModels(),activeModels()]),[["local"],["local"]]);
  const list=()=>app.inject({url:"/v1/models",headers});
  const model=(await list()).json().data[0];
  assert.equal(model.created,1798375873);assert.equal(model.context_window,65536);assert.equal(model.meta.n_ctx,65536);assert.equal(model.metadata.slots,16);assert.equal(model.max_output_tokens,65536);assert.equal(model.capabilities.vision,false);
  assert.deepEqual((await list()).json().data[0].reasoning,{supported_efforts:["low","high"],default_effort:"high"});
  assert.equal(mock.mock.callCount(),1);
  const [target,init]=mock.mock.calls[0].arguments;
  assert.equal(target,"/v1/models");
  assert.equal(init?.redirect,"error");
  assert.deepEqual(init?.headers,{Accept:"application/json"});
  online=false;now+=16000;
  assert.deepEqual((await list()).json().data,[]);
  assert.equal((await post({model:"local"})).statusCode,503);
  assert.equal(mock.mock.callCount(),2);
  online=true;now+=2100;
  assert.deepEqual(await activeModels(),["local"]);
  assert.equal(mock.mock.callCount(),3);
  const updated=(await list()).json().data[0];assert.deepEqual([updated.context_length,updated.context_window,updated.max_context,updated.meta.n_ctx,updated.top_provider.context_length],Array(5).fill(1048576));
  assert.equal(updated.max_output_tokens,262144);assert.equal(updated.top_provider.max_completion_tokens,262144);assert.equal(updated.max_completion_tokens,262144);
});
test("short output budgets still allow four hours for long prefill",async()=>{
 const {generationTimeout}=await import("./gateway-limits.js");
 for(const budget of [undefined,0,1,64,2047,2048,2049,262144])assert.equal(generationTimeout(budget),14_400_000);
});
test("4 requests per key, 16 overall and release once",async()=>{
 const {Slots}=await import("./gateway-limits.js");const s=new Slots();
 const release=Array.from({length:16},(_,i)=>s.acquire(Math.floor(i/4)));
 assert.ok(release.every(Boolean));assert.equal(s.acquire(5),null);release[0]!();release[0]!();assert.equal(s.acquire(1),null);assert.ok(s.acquire(5));assert.equal(s.acquire(6),null);
});
test("long history and 262144 token output",async t=>{
 const {post,mock}=setup(t,async()=>Response.json({choices:[]}));
 const text="FIRST"+"a".repeat(2600000)+"MIDDLE"+"b".repeat(2600000)+"LAST";
 assert.equal((await post({messages:[{role:"user",content:text}],max_tokens:262144})).statusCode,200);
 assert.ok(JSON.parse(String(mock.mock.calls[0].arguments[1]?.body)).messages[0].content===text);
});
