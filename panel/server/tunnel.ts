// SPDX-License-Identifier: MPL-2.0
import {z} from "zod";
import {Agent} from "undici";
import {generationTimeout} from "./gateway-limits.js";
import type {Store} from "./store.js";
import type {FastifyInstance} from "fastify";

const label=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
import type {Binding,ComputePluginV2,InferencePlugin} from "@heliostat/plugin-sdk";
export const target=z.strictObject({instanceId:label,generation:z.number().int().positive(),
  localPort:z.number().int().min(1024).max(65535),remotePort:z.number().int().positive().max(65535),probe:z.literal("/health")});
type Target=Binding;
export type Supervisor={compute:ComputePluginV2;model:InferencePlugin};
const state=z.object({desired:target.nullable(),active:target.nullable(),paused:z.boolean().default(false),retiring:z.array(target),owned:z.array(target).default([])});
const same=(a:Target|null,b:Target|null)=>a?.localPort===b?.localPort && a?.instanceId===b?.instanceId && a?.generation===b?.generation && a?.remotePort===b?.remotePort;
const key="inference-tunnel";
export const local=(port:number)=>`http://127.0.0.1:${port}`;

// Node fetch otherwise applies its own 300s header and body idle deadlines.
const inferenceAgent=new Agent({headersTimeout:generationTimeout(),bodyTimeout:generationTimeout()});
const forward:typeof fetch=(input,init)=>{
  const options=init?.method==="POST"?{...init,dispatcher:inferenceAgent}:init;
  return fetch(input,options);
};
export async function tunnels(store:Pick<Store,"getState"|"setState">,{compute:host,model}:Supervisor,send:typeof fetch=forward){
  const saved=await store.getState(key);
  let s=state.parse(saved??{desired:host.initial??null,active:null,retiring:[]});
  if(!saved&&host.initial)await store.setState(key,s);
  let live:Target|null=null, fault:string|null=null, tail=Promise.resolve();
  const leases=new Map<number,number>();
  function serial<T>(fn:()=>Promise<T>){
    const job=tail.then(fn);tail=job.then(()=>{},()=>{});return job;
  }
  async function save(next:typeof s){await store.setState(key,next);s=next}
  function status(){return {...s,healthy:!!live,fault}}
  async function reap(){
    for(const old of s.retiring){
      if(leases.get(old.localPort))continue;
      await host.disconnect(old);
      if(s.owned.some(t=>same(t,old)))await model.stop(old,host);
      await save({...s,owned:s.owned.filter(t=>!same(t,old)),retiring:s.retiring.filter(t=>!same(t,old))});
    }
  }
  async function usable(t:Target){
    if(!host.accepts(t)){fault="untrusted_binding";return false}
    return host.reconcile(t,model.healthy);
  }
  async function reconcile(){
    fault=null;
    try {
      if(s.paused){
        live=null;
        for(const t of [s.active,s.desired])if(t&&!leases.get(t.localPort))await host.disconnect(t);
        return status();
      }
      if(s.active){
        try{live=await usable(s.active)?s.active:null}catch{live=null;fault="unavailable"}
      } else live=null;
      if(s.desired && !same(s.active,s.desired) && await usable(s.desired)){
        const next=s.desired;
        await save({...s,active:next,retiring:s.active?[...s.retiring,s.active]:s.retiring});
        live=next;fault=null;
      }
      await reap();
    }catch{fault="unavailable"}
    return status();
  }
  const refresh=()=>serial(reconcile);
  function connect(value:unknown,deploy=false){return serial(async()=>{
    const t=target.parse(value);
    if(!host.accepts(t))throw Object.assign(Error("untrusted binding"),{statusCode:400});
    const all=[s.active,s.desired,...s.retiring];
    if(all.some(x=>x?.localPort===t.localPort&&!same(x,t))||s.retiring.some(x=>same(x,t)))
      throw Object.assign(Error("port conflict"),{statusCode:409});
    if(deploy&&!s.owned.some(o=>same(t,o))){
      if(same(t,s.active)||same(t,s.desired))throw Object.assign(Error("already adopted"),{statusCode:409});
      await model.start(t,host);
    }
    const owned=deploy&&!s.owned.some(o=>same(t,o))?[...s.owned,t]:s.owned;
    const old=s.desired;
    await save({...s,paused:false,owned,desired:t,retiring:old&&!same(old,t)&&!same(old,s.active)?[...s.retiring,old]:s.retiring});
    return reconcile();
  })}
  function stop(){return serial(async()=>{
    const old=[...s.retiring];
    for(const t of [s.active,s.desired])if(t&&!old.some(o=>same(o,t)))old.push(t);
    await save({...s,paused:false,desired:null,active:null,retiring:old});live=null;return reconcile();
  })}
  function reconnect(){return serial(async()=>{
    const t=s.desired;if(!t)return status();
    if(!host.accepts(t))return reconcile();
    if(leases.get(t.localPort))throw Object.assign(Error("in use"),{statusCode:409});
    if(s.paused)await save({...s,paused:false});
    if(same(t,live))live=null;
    await host.disconnect(t);return reconcile();
  })}
  const transport:typeof fetch=async(input,init)=>{
    const t=live;if(!t)return Response.json({error:"No healthy inference tunnel"},{status:503});
    const url=new URL(String(input),local(t.localPort));
    const port=t.localPort;leases.set(port,(leases.get(port)??0)+1);
    let done=false;
    function release(){
      if(done)return;done=true;leases.set(port,leases.get(port)!-1);
      if(s.retiring.some(o=>o.localPort===port))void serial(reap).catch(()=>{fault="cleanup_pending"});
    }
    try{
      const res=await send(local(port)+url.pathname+url.search,{...init,redirect:"error"});
      if(!res.body){release();return res}
      const reader=res.body.getReader();
      const body=new ReadableStream<Uint8Array>({
        async pull(c){try{const r=await reader.read();if(r.done){release();c.close()}else c.enqueue(r.value)}catch(e){release();c.error(e)}},
        async cancel(reason){try{await reader.cancel(reason)}finally{release()}}
      });
      return new Response(body,{status:res.status,statusText:res.statusText,headers:res.headers});
    }catch(e){release();throw e}
  };
  await refresh();
  const pause=()=>serial(async()=>{await save({...s,paused:true});return reconcile()});
  return {refresh,connect,pause,stop,reconnect,status,transport,origin:()=>live?local(live.localPort):null};
}
export function registerTunnels(api:FastifyInstance,t:Awaited<ReturnType<typeof tunnels>>){
  api.get("/deployment/tunnel",async()=>t.status());
  api.post("/deployment/stop",()=>t.stop());
  api.post("/deployment/tunnel/connect",req=>t.connect(req.body));
  api.post("/deployment/tunnel/reconnect",()=>t.reconnect());
  api.post("/deployment/tunnel/stop",()=>t.pause());
}
