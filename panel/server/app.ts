import {tunnels,registerTunnels,target as binding,type Supervisor} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
import {catalog} from "./catalog.js";
import {recordUsage,registerUsage} from "./usage.js";
import {Monitor,probe} from "./monitor.js";
import {Slots} from "./gateway-limits.js";
import {registerCooccurrence} from "./engram-cooccur.js";
import Fastify from "fastify";
import staticFiles from "@fastify/static";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Store } from "./store.js";
import {originState,type OriginConfig} from "./public-origin.js";
import {telemetryIngest,type TelemetryIngest} from "./telemetry-ingest.js";
import {registerChat} from "./chat.js";

import {discoverEngines,type Engine} from "./engines.js";
import {modelReady,modelSource} from "./models.js";
import {registerGoogle} from "./google.js";
import {registerColab} from "./colab-plugin.js";

import type {createAccounts} from "./accounts.js";
import {registerOpenAI} from "./openai.js";
import {registerResponses} from "./responses.js";
type Options = { transport?:typeof fetch; supervisor?:Supervisor; telemetryIngest?:TelemetryIngest; publicOrigin?:OriginConfig; engines?:Engine[]; accounts?:ReturnType<typeof createAccounts>; control?:string; artifact?:string; imports?:string; web?:string; pluginsDir?:string; dataDir?:string };

const ok = (result:unknown) => ({ok:true,result});
const serialize = (data:unknown) => Buffer.from(JSON.stringify(data));
function authorized(token:string|undefined, header:string|undefined){
  if(!token || !header) return false;
  const expected=Buffer.from(`Bearer ${token}`), got=Buffer.from(header);
  return expected.length===got.length && timingSafeEqual(expected,got);
}

// Only local files with fixed names are eligible. Never accept a client path.
async function seed(store:Store, dir:string,names:string[]){
  for(const name of names){
    const file=await open(join(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(err=>{
      if(err.code!=="ENOENT") throw err;
    });
    if(!file) continue;
    try {
      const info=await file.stat();
      if(!info.isFile() || info.size>512*1024**2) throw Error("Invalid import");
      const data=await file.readFile();
      if(name.endsWith(".json")) JSON.parse(data.toString());
      await store.importObject(name,data);
    } finally { await file.close() }
  }
}

interface Allocation {start():Promise<unknown>;stop():Promise<unknown>;status():unknown}
// Local control-plane deployment: no gateway, database, inference provider or public listener.
export function allocationPanel(service:Allocation,token:string){
  const app=Fastify({bodyLimit:1024});
  app.addHook("onRequest",async(req,reply)=>{
    reply.header("Cache-Control","no-store");
    if(req.url.startsWith("/v1/"))return reply.code(503).send({error:"Inference isolated"});
    if(!authorized(token,req.headers.authorization))return reply.code(401).send({error:"Unauthorized"});
  });
  app.get("/api/colab/allocation",async()=>service.status());
  app.post("/api/colab/allocation/start",async(_,reply)=>{
    try{return await service.start()}catch{return reply.code(409).send({error:"Account unavailable or busy"})}
  });
  app.post("/api/colab/allocation/stop",async()=>service.stop());
  app.addHook("onClose",async()=>{await service.stop()});
  return app;
}

export async function buildApp(store:Store, opts:Options){
  const app=Fastify({bodyLimit:8*1024**2});
  const origin=await originState(store,opts.publicOrigin??{});
  const ingest=telemetryIngest(opts);
  const monitor=new Monitor();monitor.install(app);
  let reading:ReturnType<typeof probe>|undefined,expires=0;
  const engines=opts.engines??await discoverEngines();
  const names=engines.flatMap(e=>e.assets??[]);
  if(opts.imports)await seed(store,opts.imports,names);

  const manifests=()=>engines.map(p=>p.engine);
  const switches=await store.plugins();
  let chosen=(await store.getState("host-engine"))?.selected;
  const selected=()=>engines.find(e=>e.engine.id===chosen&&switches[e.engine.id]!==false)??engines.find(e=>switches[e.engine.id]!==false);
  const ext=import.meta.url.endsWith(".ts")?"ts":"js";
  const plugins = {

    "eval-telemetry":await import("./plugins/telemetry.js"),
    "autotune-experts":await import("./plugins/tuning.js"),
  };
  const files={"eval-telemetry":"telemetry","autotune-experts":"tuning"};
  for(const plugin of Object.values(plugins)){
    await store.migratePlugin(plugin.id,plugin.version,s=>s);
    await store.setPlugin(plugin.id,true);
  }
  const managed=opts.supervisor?await tunnels(store,opts.supervisor,opts.transport):null;
  const transport:typeof fetch=managed?.transport??(async()=>Response.json({error:"No inference provider"},{status:503}));
  const source=modelSource(transport,()=>managed?.origin()??null);
  const modelsApi=catalog(()=>selected()?.alias,source,transport);
  if(managed){
    let pending=false;
    const timer=setInterval(async()=>{
      if(pending)return;pending=true;
      try{await managed.refresh();reading=undefined}finally{pending=false}
    },5000);
    timer.unref();app.addHook("onClose",async()=>{clearInterval(timer)});
  }
  let until=0;
  const remaining=()=>Math.max(0,(until-Date.now())/1000);
  const versions=()=>Object.values(plugins).map(({id,version})=>({id,version:String(version)}));
  let tail=Promise.resolve();
  let colabUserRoutes: ((path?: string) => boolean) | undefined;
  function serial<T>(fn:()=>Promise<T>){
    const result=tail.then(fn); tail=result.then(()=>{},()=>{}); return result;
  }
  app.setErrorHandler((err,req,reply)=>{
    if(err instanceof z.ZodError) return reply.code(400).send({ok:false,error:"Invalid input",field:err.issues[0]?.path});
    const status=(err as {statusCode?:number}).statusCode ?? 500;
    return reply.code(status).send({ok:false,error:status===500?"Panel operation failed":"Invalid request"});
  });
  if(opts.accounts){
    opts.accounts.register(app);
    monitor.persist=event=>recordUsage(store,event);
    const gateway={key:opts.accounts.key,record:async()=>{}}; // Monitor commits usage and key counters atomically.
    const slots=new Slots();
    registerOpenAI(app,gateway,modelsApi,monitor,slots);
    registerResponses(app,gateway,monitor,modelsApi.route,slots);
  }
  if(opts.web) await app.register(staticFiles,{root:opts.web,wildcard:false});
  app.get("/health",()=>({ok:true}));
  await app.register(async api=>{
    api.addHook("onRequest",async(req,reply)=>{
      reply.header("Cache-Control","no-store");
      if(ingest.permits(req))return;
      const asset=["/api/artifacts/","/api/blobs/"].some(prefix=>req.routeOptions.url?.startsWith(prefix));
      const user=await opts.accounts?.user(req);
      const path=req.routeOptions.url;
      if(user && opts.accounts && !asset){
        if(req.method!=="GET" && req.headers.origin!==opts.accounts.origin) return reply.code(403).send({error:"Origin denied"});
        if(path==="/api/chat")monitor.identify(req,{userId:user.id});
        if(user.role!=="admin" && path!=="/api/usage/me" && path!=="/api/chat" && path!=="/api/chat/status" && !(colabUserRoutes?.(path)))return reply.code(403).send({error:"Admin only"});
        if(user.role==="admin")await origin.authenticated(req);

        return;
      }
      if(req.headers["x-panel-public"] || !authorized(asset?opts.artifact:opts.control,req.headers.authorization)){
        return reply.code(401).send({ok:false,error:"Unauthorized"});
      }
      if(!asset)await origin.authenticated(req);
    });
    ingest.register(api,origin.current);
    if(managed)registerTunnels(api,managed);
    const inference=()=>{
      const model=opts.supervisor?.model;
      return model && model.engineId===selected()?.engine.id ? model : undefined;
    };
    const unavailable={error:"No inference plugin registered for the selected engine"};
    api.post("/deployment/start",async(req,reply)=>serial(async()=>{
      if(!managed||!inference())return reply.code(503).send(unavailable);
      return managed.connect(req.body,true);
    }));
    api.get("/deployment/origin",async()=>({origin:origin.current()??null}));
    api.get("/status",async()=>({plugins:versions(),samples:[...new Map((await store.recent("runtime",60)).reverse().map(s=>[s.domain,s])).values()],remaining_s:remaining()}));
    if(opts.accounts)registerUsage(api,store,opts.accounts);
    if(opts.accounts)registerGoogle(app,api);
    if(opts.accounts&&opts.dataDir)colabUserRoutes=await registerColab(api,opts.accounts,opts.dataDir,opts.pluginsDir);
    registerChat(api,modelsApi.route,source,modelsApi);
    api.get("/monitor",async()=>{
      if(!reading||Date.now()>=expires){reading=probe(transport);expires=Date.now()+5000}
      return {engine:await reading,proxy:monitor.snapshot()};
    });
    api.addHook("preHandler",async(req,reply)=>{
      const path=req.routeOptions.url??"";
      for(const e of manifests())if(switches[e.id]===false && e.routes.some(r=>r.endsWith("/")?path.startsWith(r):path===r))
        return reply.code(404).send({error:"Extension disabled"});
    });
    // Telemetry-only senders append counters, never replace the control-plane artifact.
    api.addHook("preHandler",async(req,reply)=>{
      if(ingest.accepted(req) && req.routeOptions.url==="/api/telemetry/experts"){
        await store.append("experts",plugins["eval-telemetry"].experts.parse(req.body));
        return reply.send(ok({accepted:true}));
      }
    });
    api.get("/engines",async()=>{
      const models=(await modelsApi.list()).map(m=>m.id);
      const ready=models.length>0 && await modelReady(transport);
      const engines=manifests().map(({id,label,extensions})=>{
        const enabled=switches[id]!==false;
        return {id,label,enabled,extensions:enabled?extensions:[],models:enabled&&selected()?.engine.id===id?models:[],ready:enabled&&selected()?.engine.id===id&&ready};
      });
      return {active:selected()?.engine.id??null,engines};
    });
    api.post<{Params:{id:string}}>("/engines/:id/enabled",async(req,reply)=>serial(async()=>{
      const {id}=req.params;
      if(!manifests().some(e=>e.id===id))return reply.code(404).send({error:"Unknown engine"});
      const {enabled}=z.strictObject({enabled:z.boolean()}).parse(req.body);
      await store.setPlugin(id,enabled);switches[id]=enabled;return ok({id,enabled});
    }));
    api.post<{Params:{id:string}}>("/engines/:id/select",async(req,reply)=>serial(async()=>{
      const {id}=req.params;
      if(!engines.some(e=>e.engine.id===id)||switches[id]===false)return reply.code(404).send({error:"Engine unavailable"});
      await store.setState("host-engine",{selected:id});chosen=id;return ok({id});
    }));
    api.post<{Params:{id:string}}>("/engines/:id/control",async(req,reply)=>serial(async()=>{
      const {action}=z.strictObject({action:z.enum(["start","stop","status"])}).parse(req.body);
      const engine=selected();
      if(!engine||engine.engine.id!==req.params.id)return reply.code(409).send({error:"Engine not selected"});
      if(!engine.control)return reply.code(404).send({error:"Unsupported operation"});
      return ok(await engine.control(action));
    }));
    api.get("/plugins",async()=>({plugins:versions()}));
    api.post<{Params:{id:string}}>("/plugins/:id/reload",async(req,reply)=>serial(async()=>{
      const id=req.params.id as keyof typeof files;
      if(!Object.hasOwn(files,id)) return reply.code(404).send({ok:false});
      const next=await import(`./plugins/${files[id]}.${ext}?generation=${randomUUID()}`);
      if(next.id!==id || !Number.isSafeInteger(next.version)) throw Error("Manifest mismatch");
      for(const [name,value] of Object.entries(plugins[id])){
        if(typeof next[name]!==typeof value) throw Error("Plugin contract mismatch");
      }
      await store.migratePlugin(id,next.version,s=>s);
      plugins[id]=next;
      return ok({id,version:next.version});
    }));
    api.get("/colab/queue",async()=>({queue:null}));
    for(const action of ["start","stop"])api.post("/colab/"+action,async(_,reply)=>reply.code(403).send({error:"未获实例移交授权"}));
    for(const plugin of engines)plugin.mount?.(api,store,serial);
    api.post("/deploy",async(req,reply)=>{
      if(!selected())return reply.code(404).send({error:"No active engine"});
      const model=inference();
      if(!model||!managed)return reply.code(503).send(unavailable);
      const {binding:raw,...options}=z.record(z.string(),z.unknown()).parse(req.body);
      const t=raw===undefined?managed.status().desired??undefined:binding.parse(raw);
      if(t&&!opts.supervisor!.compute.accepts(t))return reply.code(400).send({error:"Invalid binding"});
      return ok(await model.preview(options,t));
    });
    registerCooccurrence(api,store);
    api.post("/telemetry/deep_capture",async req=>{
      const {seconds}=z.strictObject({seconds:z.literal(0)}).or(plugins["eval-telemetry"].capture).parse(req.body);
      until=Date.now()+seconds*1000; return ok({remaining_s:remaining()});
    });
    api.post("/telemetry/runtime",async req=>{
      const {timeline,...sample}=plugins["eval-telemetry"].runtime.parse(req.body);
      const trace=remaining() && timeline?.length ? await store.importObject(`trace-${randomUUID()}.json`,serialize(timeline)):undefined;
      await store.append("runtime",{...sample,trace,ts:Date.now()});
      return ok({remaining_s:remaining(),trace});
    });
    for(const kind of ["artifacts","blobs"]){
      api.get<{Params:{key:string}}>(`/${kind}/:key`,async(req,reply)=>{
        const key=req.params.key;
        if(kind==="artifacts"?!names.includes(key):!/^[a-f0-9]{64}$/.test(key)) return reply.code(404).send({ok:false});
        const data=await store.readObject(key);
        if(!data) return reply.code(404).send({ok:false});
        return reply.type(key.endsWith(".json")?"application/json":"application/octet-stream").send(data);
      });
    }
  },{prefix:"/api"});
  return app;
}
