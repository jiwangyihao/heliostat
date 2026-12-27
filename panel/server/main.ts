// SPDX-License-Identifier: MPL-2.0
import { resolve } from "node:path";
import { buildApp } from "./app.js";
import { openStore } from "./store.js";
import {createAccounts,validateOrigin} from "./accounts.js";

const env=process.env;
if(!env.HELIOSTAT_PANEL_TOKEN || env.HELIOSTAT_PANEL_TOKEN===env.HELIOSTAT_ARTIFACT_TOKEN) throw Error("Configure independent panel and artifact tokens");
const origin=validateOrigin(env.HELIOSTAT_PUBLIC_ORIGIN??"");
const store=await openStore({databaseUrl:env.HELIOSTAT_DATABASE_URL,casDir:resolve(env.HELIOSTAT_DATA_DIR??"data","blobs/sha256")});
try {
  const accounts=createAccounts(store,env.HELIOSTAT_BOOTSTRAP??"",origin);
  const app=await buildApp(store,{accounts,pluginsDir:env.HELIOSTAT_PLUGINS_DIR,dataDir:resolve(env.HELIOSTAT_DATA_DIR??"data"),control:env.HELIOSTAT_PANEL_TOKEN,artifact:env.HELIOSTAT_ARTIFACT_TOKEN,
    imports:env.HELIOSTAT_ARTIFACT_DIR,web:resolve(env.HELIOSTAT_WEB_DIR??"../web/dist")});
  app.addHook("onClose",async()=>store.close());
  for(const sig of ["SIGINT","SIGTERM"] as const) process.once(sig,()=>void app.close());
  await app.listen({host:env.HELIOSTAT_HOST??"127.0.0.1",port:Number(env.HELIOSTAT_PORT??8787)});
} catch(e){await store.close(); throw e}
