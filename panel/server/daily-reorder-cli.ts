// SPDX-License-Identifier: MPL-2.0
import {readFile} from "node:fs/promises";
import {z} from "zod";
import {openStore} from "./store.js";
import {midnightBjt, registerStream, runDaily} from "./daily-reorder.js";

async function main() {
  const [action,key,file,day]=process.argv.slice(2);
  const databaseUrl=process.env.REORDER_DATABASE_URL, casDir=process.env.REORDER_CAS_DIR;
  if (!databaseUrl || !casDir || !["register","run"].includes(action) || !file || process.argv.length>6)
    throw Error("expected explicit store and register STREAM UUID or run RUN UUID, identity JSON and optional date");
  z.uuid().parse(key);
  const id=z.strictObject({model:z.string().trim().min(1),hashParams:z.record(z.string(),z.unknown())
    .refine(v=>Object.keys(v).length>0)}).parse(JSON.parse(await readFile(file,"utf8")));
  const cutoff=day===undefined ? midnightBjt() : new Date(z.iso.date().parse(day)+"T00:00:00+08:00");
  if (action==="register" && day!==undefined) throw Error("unexpected date");
  const store=await openStore({databaseUrl,casDir});
  try {
    if (action==="register") await registerStream(store,key,id);
    else console.log(JSON.stringify(await runDaily(store,{...id,runId:key,cutoff})));
  } finally { await store.close(); }
}

// Do not include database URLs, query parameters or binary telemetry in diagnostics.
main().catch(()=>{console.error("Daily reorder failed; check settings, lock and run identity");process.exitCode=1;});
