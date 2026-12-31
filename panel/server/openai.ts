import {legacy} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
import {catalog} from "./catalog.js";
import type {FastifyInstance,FastifyRequest,FastifyReply} from "fastify";
import {Readable} from "node:stream";
import {z} from "zod";

import {reasoningFor,activeModels} from "./models.js";
const endpoint=legacy+"/v1/chat/completions";
import {generationTimeout,bodyLimit,outputLimit,Slots} from "./gateway-limits.js";
const limit=z.int().min(1).max(outputLimit);
const name=z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const callId=z.string().min(1).max(256);
const text=z.string().min(1).max(bodyLimit);
const content=z.union([text,z.array(z.strictObject({type:z.literal("text"),text})).min(1).max(128)
  .refine(parts=>parts.reduce((n,p)=>n+p.text.length,0)<=bodyLimit)]);
const toolCall=z.strictObject({id:callId,type:z.literal("function"),
  function:z.strictObject({name,arguments:z.string().max(524288)})});
const message=z.discriminatedUnion("role",[
  z.strictObject({role:z.enum(["system","developer","user"]),content,name:name.optional()}),
  z.strictObject({role:z.literal("assistant"),content:content.nullish(),name:name.optional(),
    tool_calls:z.array(toolCall).min(1).max(128).optional()}).refine(m=>!!m.content || !!m.tool_calls),
  z.strictObject({role:z.literal("tool"),tool_call_id:callId,content})
 ]);
const schema=z.record(z.string(),z.unknown());
const definition={name,description:z.string().max(524288).optional(),strict:z.boolean().nullish()};
const tool=z.strictObject({type:z.literal("function"),
  function:z.strictObject({...definition,parameters:schema.optional()})});
const penalty=z.number().min(-2).max(2).optional();
const completion=z.strictObject({
  model:z.string().min(1).max(256),
  reasoning_effort:z.string().regex(/^[a-z0-9_-]{1,32}$/i).optional(),
  messages:z.array(message).min(1).max(1024),
  frequency_penalty:penalty,presence_penalty:penalty,seed:z.int().optional(),
  user:z.string().max(256).optional(),parallel_tool_calls:z.boolean().optional(),
  tools:z.array(tool).max(128).optional(),
  tool_choice:z.union([z.enum(["none","auto","required"]),
    z.strictObject({type:z.literal("function"),function:z.strictObject({name})})]).optional(),
  response_format:z.union([z.strictObject({type:z.enum(["text","json_object"])}),
    z.strictObject({type:z.literal("json_schema"),json_schema:z.strictObject({...definition,schema})})]).optional(),
  logprobs:z.boolean().optional(),top_logprobs:z.int().min(0).max(20).optional(),
  logit_bias:z.record(z.string().regex(/^\d+$/),z.number().min(-100).max(100)).optional(),
  stream:z.boolean().default(false),
  stream_options:z.strictObject({include_usage:z.boolean().optional()}).optional(),
  max_tokens:limit.optional(),max_completion_tokens:limit.optional(),
  temperature:z.number().min(0).max(2).optional(),top_p:z.number().min(0).max(1).optional(),
  n:z.literal(1).optional(),stop:z.union([z.string().max(256),z.array(z.string().max(256)).max(4)]).optional()
}).refine(v=>!(v.max_tokens && v.max_completion_tokens) && (v.stream || !v.stream_options));

function tokens(usage?:{total_tokens?:number,prompt_tokens?:number,completion_tokens?:number}){
  const n=usage?.total_tokens ?? ((usage?.prompt_tokens??0)+(usage?.completion_tokens??0));
  return Number.isSafeInteger(n) && n>=0 ? n : 0;
}

// OpenAI emits one JSON data line per event. Network chunks need not align with UTF-8 or lines.
async function* events(body:ReadableStream<Uint8Array>,includeUsage:boolean,count:(n:number,usage:unknown)=>void,record:()=>Promise<void>){
  const reader=body.getReader(),decoder=new TextDecoder();
  let pending="";
  try{
    for(;;){
      const {value,done}=await reader.read();
      pending+=decoder.decode(value,{stream:!done});
      const lines=pending.split("\n");
      pending=done?"":lines.pop()!;
      if(pending.length>1048576)throw Error("Invalid event");
      for(const line of lines){
        if(!line.startsWith("data:"))continue;
        const data=line.slice(5).trim();
        if(!data)continue;
        if(data==="[DONE]"){await record();yield "data: [DONE]\n\n";return}
        const chunk=JSON.parse(data);
        if(chunk.error)throw Error("Upstream error");
        if(chunk.usage)count(tokens(chunk.usage),chunk.usage);
        if(!includeUsage && chunk.usage && !chunk.choices?.length)continue;
        if(!includeUsage)delete chunk.usage;
        yield `data: ${JSON.stringify(chunk)}\n\n`;
      }
      if(done)throw Error("Incomplete stream");
    }
  }catch{
    yield 'data: {"error":{"message":"Model stream interrupted","type":"server_error"}}\n\n';
  }finally{await reader.cancel().catch(()=>{})}
}

function fail(reply:FastifyReply,status:number,type:string,message:string){
  return reply.code(status).send({error:{type,message}});
}

export function registerOpenAI(app:FastifyInstance,accounts:{
  key(req:FastifyRequest):{id:number}|null|Promise<{id:number}|null>;
  record(keyId:number,tokens:number):void|Promise<void>;
},registry=catalog(),monitor?:import("./monitor.js").Monitor,slots=new Slots()){
  const keys=new WeakMap<FastifyRequest,number>();

  const hits=new Map<number,number>();
  let reset=Date.now()+60000;
  async function authorize(req:FastifyRequest,reply:FastifyReply){
    reply.header("Cache-Control","no-store, no-transform");
    const key=await accounts.key(req);
    if(!key)return fail(reply.header("WWW-Authenticate","Bearer"),401,"authentication_error","Invalid API key");
    const now=Date.now();
    if(now>=reset){hits.clear();reset=now+60000}
    const n=hits.get(key.id)??0;
    if(n>=60)return fail(reply.header("Retry-After",Math.ceil((reset-now)/1000)),429,"rate_limit_error","Request limit reached");
    hits.set(key.id,n+1);
    keys.set(req,key.id);monitor?.identify(req,{keyId:key.id});
  }
  app.get("/v1/models",{onRequest:authorize},async()=>({
    object:"list",data:(await registry.list()).map(m=>m.public)
  }));
  app.post("/v1/chat/completions",{onRequest:authorize,bodyLimit},async(req,reply)=>{
    const parsed=completion.safeParse(req.body);
    if(!parsed.success)return fail(reply,400,"invalid_request_error","Invalid model, messages or generation parameters");
    const models=await activeModels();
    if(reply.raw.destroyed)return;
    if(!models.length)return fail(reply,503,"server_error","Model unavailable");
    const target=await registry.resolve(parsed.data.model);
    if(!target || (parsed.data.max_tokens??parsed.data.max_completion_tokens??0)>target.public.max_output_tokens)return fail(reply,400,"invalid_request_error","Invalid model");
    const id=keys.get(req)!;
    const release=slots.acquire(id);if(!release)return fail(reply.header("Retry-After",2),429,"rate_limit_error","Model busy");
    const {stream_options,max_completion_tokens,...input}=parsed.data;
    const controller=new AbortController();
    let started=false,used=0;

    async function record(){
      if(!started)return;
      started=false;
      try{await accounts.record(id,used)}
      catch{req.log.error("Failed to record model usage")}
    }
    function finish(){
      reply.raw.off("finish",finish).off("close",finish);
      release?.();
      controller.abort();
      void record();
    }
    reply.raw.once("finish",finish).once("close",finish);
    try{
      const accept=input.stream?"text/event-stream":"application/json";
      const r=await registry.route(endpoint,{method:"POST",redirect:"error",
        headers:{"Content-Type":"application/json",Accept:accept},
        body:JSON.stringify({...input,max_tokens:input.max_tokens??max_completion_tokens,
          stream_options:input.stream?{include_usage:true}:undefined}),
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(generationTimeout(input.max_tokens??max_completion_tokens))])});
      if(!r.ok||!r.body||!r.headers.get("content-type")?.includes(accept)){
        await r.body?.cancel();
        if(r.status===400)return fail(reply,400,"invalid_request_error","Model rejected input");
        throw Error();
      }
      if(!input.stream){
        const result=await r.json();
        if(!Array.isArray(result?.choices)||result.error)throw Error();
        used=tokens(result.usage);started=true;
        await record();
        return reply.send(result);
      }
      started=true;
      const stream=events(r.body,!!stream_options?.include_usage,(n,u)=>{used=n;monitor?.usage(req,u)},record);
      return reply.header("X-Accel-Buffering","no").type("text/event-stream; charset=utf-8")
        .send(Readable.from(stream,{objectMode:false}));
    }catch{
      if(!reply.sent&&!controller.signal.aborted)return fail(reply,503,"server_error","Model unavailable");
    }
  });
}
