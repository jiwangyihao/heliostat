// SPDX-License-Identifier: MPL-2.0
import {readdir} from "node:fs/promises";
import type {FastifyInstance} from "fastify";
import type {Store} from "./store.js";
export type Engine = {id:string;version:number;engine:{id:string;label:string;routes:string[];extensions:string[]};
  control?:(action:"start"|"stop"|"status")=>Promise<unknown>;
  alias?:import("./catalog.js").AliasRule; assets?:string[]; plan(body:unknown):unknown; mount?(api:FastifyInstance,store:Store,serial:<T>(fn:()=>Promise<T>)=>Promise<T>):void};
export async function discoverEngines(){
  const dir=new URL("./plugins/",import.meta.url);
  const suffix=import.meta.url.endsWith(".ts")?".ts":".js";
  const result:Engine[]=[];
  for(const file of await readdir(dir,{withFileTypes:true})){
    if(!file.isFile()||!file.name.endsWith(suffix)||!/^[-a-z0-9]+[.](ts|js)$/.test(file.name))continue;
    const plugin=await import(new URL(file.name,dir).href);
    if(!plugin.engine)continue;
    if(typeof plugin.plan!=="function"||!/^[-a-z0-9]+$/.test(plugin.engine.id)||result.some(x=>x.engine.id===plugin.engine.id))throw Error("Invalid engine manifest");
    result.push(plugin);
  }
  return result;
}
