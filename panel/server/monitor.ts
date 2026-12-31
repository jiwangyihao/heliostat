import {legacy} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
import type {FastifyInstance} from "fastify";
import {Transform,Readable} from "node:stream";
import {StringDecoder} from "node:string_decoder";
type Sample={at:number;ok:boolean;ttft:number|null;tps:number|null};
function stats(xs:number[]){
 const latest=xs.at(-1)??null;xs.sort((a,b)=>a-b);
 return {latest,avg:xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null,p95:xs[Math.ceil(xs.length*.95)-1]??null};
}
type Owner={userId?:number;keyId?:number;model?:string};
type Bill=Parameters<typeof import("./usage.js").recordUsage>[1];
const token=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0?n:null;
export class Monitor {
 private tasks=new WeakMap<object,ReturnType<Monitor["begin"]>>();
 private writes=new Set<Promise<void>>();
 persist?:(event:Bill)=>Promise<void>;
 identify(req:object,owner:Owner){this.tasks.get(req)?.identify(owner)}
 usage(req:object,usage:unknown){this.tasks.get(req)?.event({usage})}
 async flush(){await Promise.all(this.writes)}
 private rows:Sample[]=[]; private active=0;
 constructor(private clock=Date.now){}
 begin(owner:Owner={}){
  let input:number|null=null,output:number|null=null,reasoning:number|null=null,cached:number|null=null;
  const start=this.clock();this.active++;let first:number|undefined,tokens=0,closed=false,complete=false,failed=false;
  const event=(x:any)=>{
    if(x==="[DONE]"){complete=true;return}
    if(x?.error||["error","response.failed","response.cancelled","response.incomplete"].includes(x?.type))failed=true;
    if(x?.type==="response.completed")complete=true;
    const d=x?.choices?.[0]?.delta;
    if(d?.content||d?.reasoning_content||(x?.delta&&["response.output_text.delta","response.reasoning_text.delta","response.reasoning_summary_text.delta"].includes(x?.type)))first??=this.clock();
    const u=x?.usage??x?.response?.usage;
    if(u){input=token(u.prompt_tokens??u.input_tokens)??input;output=token(u.completion_tokens??u.output_tokens)??output;
     reasoning=token(u.completion_tokens_details?.reasoning_tokens??u.output_tokens_details?.reasoning_tokens)??reasoning;
     cached=token(u.prompt_tokens_details?.cached_tokens??u.input_tokens_details?.cached_tokens)??cached}
    if(!owner.model)owner.model=x?.model??x?.response?.model;
    const n=x?.usage?.completion_tokens??x?.response?.usage?.output_tokens??x?.usage?.output_tokens;
    if(Number.isSafeInteger(n)&&n>0)tokens=n;
  };
  const finish=(success=true,stream=true)=>{
   if(closed)return;closed=true;this.active--;const at=this.clock(),ok=success&&!failed&&(!stream||complete);
   if(this.persist&&(owner.userId||owner.keyId)){
    const model=typeof owner.model==="string"&&/^[a-zA-Z0-9_./:-]{1,256}$/.test(owner.model)?owner.model:"unknown";
    const task=this.persist({...owner,channel:owner.keyId?"api":"web",model,ok,input,output,reasoning,cached,durationMs:Math.max(0,at-start),at}).catch(()=>console.error("usage write failed"));
    this.writes.add(task);void task.finally(()=>this.writes.delete(task));
   }
   this.rows.push({at,ok,ttft:first===undefined?null:first-start,tps:ok&&tokens&&at>start?tokens*1000/(at-start):null});
   if(this.rows.length>100000)this.rows.splice(0,1000);
  };return {event,finish,identify:(update:Owner)=>Object.assign(owner,update)};
 }
 snapshot(){
  const at=this.clock();this.rows=this.rows.filter(r=>at-r.at<900000);
  return {at,active:this.active,windows:[1,5,15].map(minutes=>{
   const rows=this.rows.filter(r=>at-r.at<minutes*60000),count=rows.length,errors=rows.filter(r=>!r.ok).length;
   return {minutes,count,errors,success:count?(count-errors)/count:null,ttft:stats(rows.flatMap(r=>r.ttft===null?[]:[r.ttft])),tps:stats(rows.flatMap(r=>r.tps===null?[]:[r.tps]))};
  })};
 }
 install(app:FastifyInstance){
  const tasks=this.tasks;app.addHook("onClose",async()=>this.flush());
  app.addHook("preHandler",async req=>{const model=(req.body as {model?:unknown})?.model;if(typeof model==="string")this.identify(req,{model})});
  app.addHook("onRequest",async(req,reply)=>{
    if(req.method!=="POST"||!["/api/chat","/v1/chat/completions","/v1/responses"].includes(req.routeOptions.url??""))return;
    const t=this.begin();tasks.set(req,t);
    reply.raw.once("close",()=>t.finish(reply.raw.writableFinished&&reply.statusCode<400,String(reply.getHeader("content-type")).includes("event-stream")));
  });
  app.addHook("onSend",async(req,reply,payload)=>{
    const t=tasks.get(req);if(!t)return payload;
    if(typeof payload==="string"){try{t.event(JSON.parse(payload))}catch{}return payload}
    if(!(payload instanceof Readable)||!String(reply.getHeader("content-type")).includes("event-stream"))return payload;
    const decoder=new StringDecoder();let pending="";
    const consume=(line:string)=>{if(!line.startsWith("data:"))return;const data=line.slice(5).trim();try{t.event(data==="[DONE]"?data:JSON.parse(data))}catch{}}
    const tap=new Transform({transform(chunk,_,done){
      const lines=(pending+decoder.write(chunk)).split(String.fromCharCode(10));pending=lines.pop()??"";if(pending.length>1048576)pending="";
      lines.forEach(consume);done(null,chunk);
    },flush(done){consume(pending+decoder.end());done()}});
    payload.on("error",err=>tap.destroy(err));tap.once("close",()=>payload.destroy());return payload.pipe(tap);
  });
 }
}
const num=(x:unknown)=>typeof x==="number"&&Number.isFinite(x)?x:null;
export async function probe(transport:typeof fetch=fetch){
 async function get(path:string){try{const res=await transport(legacy+"/"+path,{redirect:"error",signal:AbortSignal.timeout(2800)});if(!res.ok){await res.body?.cancel();return null}return await res.json()}catch{return null}}
 const [h,m,models]=await Promise.all([get("health"),get("metrics"),get("v1/models")]);
 const l=m?.live,g=m?.hardware?.gpus?.[0],hw=m?.hardware;
 const ids=Array.isArray(models?.data)?models.data.map((i:any)=>i?.id).filter((x:unknown)=>typeof x==="string"):[];
 return {at:Date.now(),ready:!!h&&h.loaded!==false&&h.ready!==false&&ids.length>0,models:ids,percent:num(h?.percent),
 context:num(h?.max_context??m?.engine?.max_context),slots:num(l?.slots?.total),running:num(l?.slots?.active),queued:num(l?.slots?.queue_depth??l?.queued),
 tps:num(l?.tok_s),gpu:num(g?.util),vram:num(g?.mem_used),vramTotal:num(g?.mem_total),ram:num(hw?.ram_used),ramTotal:num(hw?.ram_total),
 kv:num(l?.kv?.used_tokens),disk:num(hw?.disk_read_mb),expert:num(l?.expert_hit_rate),draft:num(l?.dspark_acceptance),reused:num(m?.totals?.reused),prompt:num(m?.totals?.prompt)};
}
