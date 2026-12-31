// SPDX-License-Identifier: MPL-2.0
import {activeModels,reasoningFor,publicModel} from "./models.js";
export type AliasRule={name?:string;description?:string;parameters?:string[];id:string;aliases:string[];matches:(name:string)=>boolean};
export function catalog(rule:()=>AliasRule|undefined=()=>undefined,source=activeModels,transport:typeof fetch=(...args)=>fetch(...args)){
 async function list(){
  const config=rule(),ids=await source();
  const first=config&&ids.find(config.matches);
  return ids.map(raw=>{
   const matched=config&&first===raw;
   return {raw,public:publicModel(matched?config.id:raw,raw,matched?config:undefined),id:matched?config.id:raw,aliases:matched?config.aliases:[],reasoning:reasoningFor(raw)};
  });
 }
 async function resolve(name:string){
  const items=await list();return items.find(i=>i.raw===name||i.id===name||i.aliases.includes(name));
 }
 async function route(input:Parameters<typeof fetch>[0],init?:RequestInit){
  if(typeof init?.body!=="string")return transport(input,init);
  const body=JSON.parse(init.body);
  if(typeof body.model!=="string")return transport(input,init);
  const target=await resolve(body.model);
  if(!target)return Response.json({error:{message:"Invalid model"}},{status:400});
  if((body.max_output_tokens??body.max_tokens??0)>target.public.max_output_tokens)return Response.json({error:{message:"Invalid output limit"}},{status:400});
  if(target.raw===body.model)return transport(input,init);
  const r=await transport(input,{...init,body:JSON.stringify({...body,model:target.raw})});
  if(!r.ok||!r.body)return r;
  const restore=(obj:any)=>{for(const item of [obj,obj?.response])if(typeof item?.model==="string")item.model=body.model;return obj};
  const type=r.headers.get("content-type")??"";
  if(type.includes("application/json"))return Response.json(restore(await r.json()),{status:r.status});
  if(!type.includes("text/event-stream"))return r;
  const nl=String.fromCharCode(10);let rest="";
  function line(s:string){if(!s.startsWith("data:"))return s;try{return "data: "+JSON.stringify(restore(JSON.parse(s.slice(5))))}catch{return s}}
  const stream=r.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string,string>({
   transform(chunk,c){const lines=(rest+chunk).split(nl);rest=lines.pop()!;if(rest.length>8388608)throw Error("Event too large");for(const s of lines)c.enqueue(line(s)+nl)},
   flush(c){if(rest)c.enqueue(line(rest))}
  })).pipeThrough(new TextEncoderStream());
  return new Response(stream,{status:r.status,headers:{"content-type":type}});
 }
 return {list,resolve,route};
}
