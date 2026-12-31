import {legacy} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
const endpoint=legacy+"/v1/models";
const valid=(id:unknown):id is string=>typeof id==="string" && id.length>0 && id.length<=256 && !/[\x00-\x1f\x7f]/.test(id);

export type Efforts={supported_efforts:string[];default_effort:string|null};
const capabilities=new Map<string,Efforts>();
export const reasoningFor=(id:string)=>capabilities.get(id);
import {outputLimit} from "./gateway-limits.js";
const positive=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0?n:undefined;
const modalities=(a:unknown)=>Array.isArray(a)?a.filter((s:unknown)=>typeof s==="string"&&/^[a-z_-]{1,32}$/.test(s)):undefined;
const discovered=Math.floor(Date.now()/1000);
function details(m:any){
 const context=positive(m.context_length)??positive(m.meta?.n_ctx)??positive(m.context_window);
 const max=Math.min(outputLimit,context??Infinity,positive(m.max_output_tokens)??Infinity,positive(m.max_completion_tokens)??Infinity);
 const input=modalities(m.architecture?.input_modalities),output=modalities(m.architecture?.output_modalities);
 return {created:positive(m.created)??discovered,context_length:context,context_window:context,max_context:context,
  max_output_tokens:max,max_completion_tokens:max,top_provider:{context_length:context,max_completion_tokens:max},
  meta:context?{n_ctx:context}:undefined,architecture:input||output?{input_modalities:input,output_modalities:output}:undefined,
  status:valid(m.status?.value)?{value:m.status.value}:undefined,slots:positive(m.basalt?.slots)??positive(m.slots)};
}
const info=new Map<string,ReturnType<typeof details>>();
export function publicModel(id:string,raw:string,plugin?:{name?:string;description?:string;parameters?:string[]}){
 const {slots,...data}=info.get(raw)??details({});const reasoning=reasoningFor(raw);
 const parameters=new Set(plugin?.parameters??[]);
 if(reasoning){parameters.add("reasoning");parameters.add("reasoning_effort")}
 const input=data.architecture?.input_modalities,tools=parameters.has("tools")?true:undefined;
 return {id,object:"model",owned_by:"colab",name:plugin?.name??id,description:plugin?.description,...data,reasoning,
  supported_parameters:[...parameters],capabilities:{tools,function_calling:tools,reasoning:reasoning?true:undefined,
   streaming:parameters.has("stream")?true:undefined,responses:plugin?.parameters?true:undefined,websocket:plugin?.parameters?true:undefined,vision:input?.includes("image")},
  metadata:{upstream:raw,slots}};
}
async function discover(transport:typeof fetch):Promise<string[]>{
  try{
    const r=await transport(endpoint,{headers:{Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(3000)});
    if(!r.ok){await r.body?.cancel();return []}
    const result=await r.json();
    if(!Array.isArray(result?.data))return [];
    capabilities.clear();info.clear();
    for(const m of result.data){
      if(valid(m?.id)&&!info.has(m.id))info.set(m.id,details(m));
      const r=m?.reasoning;
      if(!valid(m?.id)||!Array.isArray(r?.supported_efforts))continue;
      const supported_efforts:string[]=[...new Set<string>(r.supported_efforts.filter((v:unknown)=>typeof v==="string"&&/^[a-z0-9_-]{1,32}$/i.test(v)))];
      if(supported_efforts.length)capabilities.set(m.id,{supported_efforts,default_effort:supported_efforts.includes(r.default_effort)?r.default_effort:null});
    }
    const ids=result.data.map((entry:{id?:unknown}|null)=>entry?.id).filter(valid) as string[];
    return [...new Set(ids.filter(id=>id.trim()===id))];
  }catch{return []}
}

export function modelSource(transport:typeof fetch, origin:()=>string|null){
let previous:string|null=null;
let cache:{expires:number,models:Promise<string[]>}|undefined;
return async function activeModels():Promise<string[]>{
  const current=origin();
  if(previous!==current){cache=undefined;previous=current;capabilities.clear();info.clear()}
  if(!current)return [];
  const configured=process.env.HELIOSTAT_COLAB_MODELS?.trim();
  if(configured)return [...new Set(configured.split(",").map(id=>id.trim()).filter(valid))];
  // Share concurrent discovery, but retry an offline tunnel quickly.
  if(!cache || Date.now()>=cache.expires){
    const entry={expires:Infinity,models:discover(transport)};
    cache=entry;
    entry.models.then(ids=>{entry.expires=Date.now()+(ids.length?15000:2000)});
  }
  return [...await cache.models];
}

}
export const activeModels=modelSource((...args)=>fetch(...args),()=>legacy);
export async function modelReady(transport:typeof fetch=fetch){
  try {
    const r=await transport(legacy+"/health",{redirect:"error",signal:AbortSignal.timeout(3000)});
    if(!r.ok){await r.body?.cancel();return false}
    if(!r.headers.get("content-type")?.includes("json")){await r.body?.cancel();return true}
    const state=await r.json();
    return state?.loaded!==false && state?.ready!==false;
  } catch {return false}
}
