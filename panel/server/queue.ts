// SPDX-License-Identifier: MPL-2.0
import {open,readFile,stat} from "node:fs/promises";
import {spawn} from "node:child_process";
import {join} from "node:path";
import {z} from "zod";

// flock is inherited on fd 3. The parent keeps the open file description alive.
export async function claim(dir:string){
  const fd=await open(join(dir,"g4-owner.lock"),"a+",0o600);
  try {
    const code=await new Promise<number|null>((resolve,reject)=>{
      const child=spawn("/usr/bin/flock",["-n","3"],{stdio:["ignore","ignore","ignore",fd.fd]});
      child.once("error",reject); child.once("exit",resolve);
    });
    if(code!==0)throw Object.assign(Error("owner_busy"),{statusCode:409});
    return ()=>fd.close();
  } catch(e){ await fd.close(); throw e }
}

const stamp=z.string().datetime();
const row=z.object({attempt:z.number().int(),utc_launch:stamp,alloc_s:z.number().nonnegative().optional(),
  outcome:z.enum(["NEW_FAILED_OR_OOS","WRONG_GPU_STOPPED","G4_SM120_ALLOCATED","BUDGET_CAP_REACHED","ABORT_PREEXISTING_SESSION"]).catch("NEW_FAILED_OR_OOS"),
  rate_limited:z.boolean().optional()});
const fields=z.object({state:z.enum(["probing","cooldown","allocated_g4_hot","idle"]),
  updated_utc:stamp,latest_attempt:z.number().int().nullish(),interval_s:z.number().nullish(),
  balance_cu:z.number().nullish(),active_assignments:z.number().nullish(),rate_cu_per_h:z.number().nullish(),
  cum_probe_cu:z.number().nullish(),probe_cap_cu:z.number().nullish(),recent_attempts:z.array(z.unknown())});
export async function queue(dir:string){
  if(!dir)return null;
  const path=join(dir,"g4-probe-live.json");
  try {
    if((await stat(path)).size>1024*1024)return null;
    const {recent_attempts,...data}=fields.parse(JSON.parse(await readFile(path,"utf8")));
    const rows=recent_attempts.flatMap(v=>{const r=row.safeParse(v);return r.success?[r.data]:[]}).slice(-10);
    const age=Math.max(0,(Date.now()-Date.parse(data.updated_utc))/1000);
    return {...data,stale:age>Math.max(120,(data.interval_s??0)+90),rows:rows.map((r,i)=>({...r,
      interval:i?(Date.parse(r.utc_launch)-Date.parse(rows[i-1].utc_launch))/1000:null})).reverse()};
  } catch {return null}
}
