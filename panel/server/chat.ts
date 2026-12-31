import {legacy} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
import {catalog} from "./catalog.js";
import type {FastifyInstance} from "fastify";
import {generationTimeout,bodyLimit} from "./gateway-limits.js";
import {Readable} from "node:stream";
import {z} from "zod";
import {reasoningFor,activeModels,modelReady} from "./models.js";

const chat=z.strictObject({reasoning_effort:z.string().max(32).optional(),model:z.string().min(1).optional(),messages:z.array(z.strictObject({
  role:z.enum(["user","assistant"]),content:z.string().trim().min(1).max(bodyLimit)
})).min(1).max(1024)}).refine(v=>v.messages.length%2===1 && v.messages.every((m,i)=>m.role===(i%2?"assistant":"user")));

export function registerChat(api:FastifyInstance, transport:typeof fetch=fetch,
  getModels:()=>Promise<string[]> = activeModels,registry=catalog(undefined,getModels)){
  const base=legacy;
  let inFlight=0;
  api.get("/chat/status",async()=>{
    try{
      const entries=await registry.list(),models=entries.map(e=>e.id);
      if(!models.length)return {models,ready:false};
      const reasoning=Object.fromEntries(entries.filter(e=>e.reasoning).map(e=>[e.id,e.reasoning]));
      return {models,ready:await modelReady(transport),...(Object.keys(reasoning).length?{reasoning}:{})};
    }catch{return {models:[],ready:false}}
  });
  api.post("/chat",{bodyLimit},async(req,reply)=>{
    const {messages,reasoning_effort,model:requested}=chat.parse(req.body);
    if(inFlight>=32)return reply.code(429).send({error:"并发请求过多，请稍后重试"});
    inFlight++;
    const abort=new AbortController();
    // A streaming reply outlives the route handler. Release exactly once on close.
    reply.raw.once("close",()=>{inFlight--;abort.abort()});
    try{
      const models=await getModels();
      if(abort.signal.aborted)return;
      if(!models.length)return reply.code(503).send({error:"暂无可用模型"});
      const model=requested??models[0];
      const resolved=await registry.resolve(model);if(!resolved)return reply.code(400).send({error:"所选模型不可用"});
      if(reasoning_effort!==undefined&&!resolved.reasoning?.supported_efforts.includes(reasoning_effort))return reply.code(400).send({error:"不支持该思考强度"});
      const r=await transport(base+"/v1/chat/completions",{method:"POST",redirect:"error",
        headers:{"Content-Type":"application/json","Accept":"text/event-stream"},
        body:JSON.stringify({model,messages,reasoning_effort,stream:true,stream_options:{include_usage:true}}),
        signal:AbortSignal.any([abort.signal,AbortSignal.timeout(generationTimeout())])});
      if(!r.ok||!r.body||!r.headers.get("content-type")?.includes("text/event-stream")){
        await r.body?.cancel();throw Error();
      }
      reply.header("Cache-Control","no-store, no-transform").header("X-Accel-Buffering","no");
      return reply.type("text/event-stream; charset=utf-8").send(Readable.fromWeb(r.body as import("node:stream/web").ReadableStream));
    }catch{
      if(!abort.signal.aborted&&!reply.sent)return reply.code(503).send({error:"模型服务尚未就绪或隧道已断开"});
    }
  });
}
