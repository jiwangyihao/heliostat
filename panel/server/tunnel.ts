// SPDX-License-Identifier: MPL-2.0
import {z} from "zod";
import type {Store} from "./store.js";
import type {FastifyInstance} from "fastify";

const label=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
export const target=z.strictObject({node:label,session:label,port:z.number().int().min(1024).max(65535),
  fingerprint:z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/)});
export type Target=z.infer<typeof target>;
export interface Supervisor {
  initial?:Target;
  verify(t:Target):boolean;
  running(t:Target):Promise<boolean>;
  start(t:Target):Promise<void>;
  stop(t:Target):Promise<void>;
  healthy(t:Target):Promise<boolean>;
}
const state=z.object({desired:target.nullable(),active:target.nullable(),retiring:z.array(target)});
const same=(a:Target|null,b:Target|null)=>a?.port===b?.port && a?.node===b?.node && a?.session===b?.session && a?.fingerprint===b?.fingerprint;
const key="inference-tunnel";
export const local=(port:number)=>`http://127.0.0.1:${port}`;
export const legacy=local(Number(process.env.HELIOSTAT_INFERENCE_PORT||18080));

export async function tunnels(store:Pick<Store,"getState"|"setState">,host:Supervisor,send:typeof fetch=fetch){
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
      if(leases.get(old.port))continue;
      await host.stop(old);
      await save({...s,retiring:s.retiring.filter(t=>!same(t,old))});
    }
  }
  async function usable(t:Target){
    if(!host.verify(t)){fault="fingerprint_mismatch";return false}
    if(!await host.running(t)){await host.start(t);return false}
    return host.healthy(t);
  }
  async function reconcile(){
    fault=null;
    try {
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
  function connect(value:unknown){return serial(async()=>{
    const t=target.parse(value);
    if(!host.verify(t))throw Object.assign(Error("fingerprint mismatch"),{statusCode:400});
    const all=[s.active,s.desired,...s.retiring];
    if(all.some(x=>x?.port===t.port&&!same(x,t))||s.retiring.some(x=>same(x,t)))
      throw Object.assign(Error("port conflict"),{statusCode:409});
    const old=s.desired;
    await save({...s,desired:t,retiring:old&&!same(old,t)&&!same(old,s.active)?[...s.retiring,old]:s.retiring});
    return reconcile();
  })}
  function stop(){return serial(async()=>{
    const old=[...s.retiring];
    for(const t of [s.active,s.desired])if(t&&!old.some(o=>same(o,t)))old.push(t);
    await save({desired:null,active:null,retiring:old});live=null;return reconcile();
  })}
  function reconnect(){return serial(async()=>{
    const t=s.desired;if(!t)return status();
    if(!host.verify(t))return reconcile();
    if(leases.get(t.port))throw Object.assign(Error("in use"),{statusCode:409});
    if(same(t,live))live=null;
    await host.stop(t);return reconcile();
  })}
  const transport:typeof fetch=async(input,init)=>{
    const t=live;if(!t)return Response.json({error:"No healthy inference tunnel"},{status:503});
    const url=new URL(input instanceof Request?input.url:String(input));
    const port=t.port;leases.set(port,(leases.get(port)??0)+1);
    let done=false;
    function release(){
      if(done)return;done=true;leases.set(port,leases.get(port)!-1);
      if(s.retiring.some(o=>o.port===port))void serial(reap).catch(()=>{fault="cleanup_pending"});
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
  return {refresh,connect,stop,reconnect,status,transport,origin:()=>live?local(live.port):null};
}
export function registerTunnels(api:FastifyInstance,t:Awaited<ReturnType<typeof tunnels>>){
  api.get("/deployment/tunnel",async()=>t.status());
  api.post("/deployment/tunnel/connect",req=>t.connect(req.body));
  api.post("/deployment/tunnel/reconnect",()=>t.reconnect());
  api.post("/deployment/tunnel/stop",()=>t.stop());
}
