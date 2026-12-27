// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {claim,queue} from "./queue.js";
test("kernel lease across CLI and host",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"g4-test-"));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const check=()=>spawnSync("flock",["-n",join(dir,"g4-owner.lock"),"true"]).status;
 const release=await claim(dir);
 assert.equal(check(),1); await assert.rejects(claim(dir),{statusCode:409});
 await release(); assert.equal(check(),0);
});
test("redacted recent attempts",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"g4-data-"));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const recent_attempts=[1,2].map(attempt=>({attempt,utc_launch:`2026-12-27T07:00:0${attempt}Z`,outcome:"NEW_FAILED_OR_OOS",new_err:"private"}));
 await writeFile(join(dir,"g4-probe-live.json"),JSON.stringify({state:"idle",updated_utc:new Date().toISOString(),recent_attempts}));
 const data=await queue(dir);assert.equal(data?.rows[0].interval,1);assert.ok(!JSON.stringify(data).includes("private"));
});
