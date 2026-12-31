import {pathToFileURL} from "node:url";
// SPDX-License-Identifier: MPL-2.0
import { resolve } from "node:path";
import { buildApp } from "./app.js";
import { openStore } from "./store.js";
import {createAccounts,validateOrigin} from "./accounts.js";
import {publicOrigin} from "./public-origin.js";

const env=process.env;
if(!env.HELIOSTAT_PANEL_TOKEN || env.HELIOSTAT_PANEL_TOKEN===env.HELIOSTAT_ARTIFACT_TOKEN) throw Error("Configure independent panel and artifact tokens");
const allowedOrigins=env.HELIOSTAT_ALLOWED_ORIGINS?.split(",").map(s=>s.trim());
const proxyPeers=env.HELIOSTAT_TRUSTED_PROXIES?.split(",").map(s=>s.trim());
// Account CSRF policy never derives from an incoming Host or the telemetry cache.
const origin=validateOrigin(env.HELIOSTAT_PUBLIC_ORIGIN ?? publicOrigin(env.HELIOSTAT_PUBLIC_URL) ??
  (allowedOrigins?.length===1 ? publicOrigin(allowedOrigins[0]) : undefined) ?? "");
const store=await openStore({databaseUrl:env.HELIOSTAT_DATABASE_URL,casDir:resolve(env.HELIOSTAT_DATA_DIR??"data","blobs/sha256")});
try {
  const accounts=createAccounts(store,env.HELIOSTAT_BOOTSTRAP??"",origin);
  let supervisor;
  if(env.HELIOSTAT_DEPLOYMENT){
    // Module paths and provider options are trusted operator settings, never request fields.
    const {compute,model}=JSON.parse(env.HELIOSTAT_DEPLOYMENT);
    const load=(entry:string)=>import(pathToFileURL(resolve(entry)).href);
    const [provider,inference]=await Promise.all([load(compute.entry),load(model.entry)]);
    supervisor={compute:await provider.createProvider(compute.options,resolve(env.HELIOSTAT_DATA_DIR??"data","providers")),
      model:await inference.createInference(model.options)};
  }
  const app=await buildApp(store,{supervisor,accounts,pluginsDir:env.HELIOSTAT_PLUGINS_DIR,dataDir:resolve(env.HELIOSTAT_DATA_DIR??"data"),control:env.HELIOSTAT_PANEL_TOKEN,artifact:env.HELIOSTAT_ARTIFACT_TOKEN,
    publicOrigin:{override:env.HELIOSTAT_PUBLIC_URL, configured:origin, proxyPeers,allowedOrigins,
      publish(value){env.BASALT_TELEMETRY_ORIGIN=value ?? "";}},
    imports:env.HELIOSTAT_ARTIFACT_DIR,web:resolve(env.HELIOSTAT_WEB_DIR??"../web/dist")});
  app.addHook("onClose",async()=>store.close());
  for(const sig of ["SIGINT","SIGTERM"] as const) process.once(sig,()=>void app.close());
  await app.listen({host:env.HELIOSTAT_HOST??"127.0.0.1",port:Number(env.HELIOSTAT_PORT??8787)});
} catch(e){await store.close(); throw e}
