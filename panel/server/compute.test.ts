// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {createComputeRuntime, type ComputeHost, type Launch} from "./compute.js";
import {createLaunchRuntime, plan, hardware} from "./plugins/launch.js";

const cfg = {enabled:true, token:"fake", control:"control",
  files:{expertProfile:"/mock/profile",deploymentRoot:"/mock",binary:"/fake/bin", model:"/fake/model.basalt", ple:"/fake/ple", projEdit:"/fake/edit.safetensors"}};
const auth = "Bearer fake";
function fake() {
  const events:string[] = [], commands:Launch[] = [];
  const host:ComputeHost = {
    enabled:true, live:false,
    async idle(){events.push("idle"); return true},
    async allocate(_, sku){events.push(sku)},
    async probe(_, code){events.push(code); return "ok"},
    async launch(_, command){commands.push(command)},
    async release(){events.push("release")},
  };
  return {host, events, commands};
}

test("a second plugin supplies its own SKU, probe, verdicts and command", async()=>{
  const {host,events,commands} = fake();
  const command = {argv:["other"],env:{}};
  const runtime = createComputeRuntime(host,cfg,{
    hardware:{sku:"test-sku",probe:"inspect",match:"ok",mismatch:"bad"},
    parseStart:()=>({attempts:1,command}),
  });
  await runtime.start({},auth);
  await runtime.stop(auth);
  assert.deepEqual(events,["idle","test-sku","inspect","release"]);
  assert.deepEqual(commands,[command]);
});

test("three-tier preview and fake execution share exact arguments and environment",async()=>{
  const {host,events,commands} = fake();
  host.probe = async(_, code)=>{events.push(code); return hardware.match};
  const preview = plan({},cfg.files);
  assert.deepEqual(preview.tiers_bpw,[3.25,2.75]);
  assert.deepEqual(preview.preview_args,[cfg.files.binary,"serve",cfg.files.model,"--max-running","16",
    "--max-context","1048576","--kv-pool","4194304","--vram-reserve-mib","1792","--vision","dynamic","--ple-io","direct","--ple-row-cache","1048576","--pool-workers","24","--spec","8","--draft-experts","32","--ple-file",cfg.files.ple,"--proj-edit",cfg.files.projEdit,"--expert-profile",cfg.files.expertProfile]);
  const fallback = plan({max_context:65536});
  assert.equal(fallback.max_context,65536);
  assert.ok(!fallback.preview_args.includes("--kv-pool"));
  assert.throws(()=>plan({max_context:123}));
  assert.deepEqual(plan({}).unresolved,["binary","model","ple","projEdit","expertProfile","deploymentRoot"]);
  assert.throws(()=>createLaunchRuntime(host,{...cfg,files:{...cfg.files,projEdit:"relative.npz"}}));
  const runtime = createLaunchRuntime(host,cfg);
  await assert.rejects(runtime.start({confirm:"START_G4",argv:["unsafe"]},auth));
  assert.deepEqual(events,[]);
  await runtime.start({confirm:"START_G4"},auth);
  assert.deepEqual(events,["idle",hardware.sku,hardware.probe]);
  assert.deepEqual(commands,[{argv:preview.preview_args,env:preview.env}]);
  await runtime.stop(auth);
});

test("live policy rejects retries; ambiguous probe releases without launching", async()=>{
  const {host,events,commands} = fake();
  const runtime = createLaunchRuntime({...host,live:true},cfg);
  await assert.rejects(runtime.start({confirm:"START_G4",attempts:2},auth),/single_attempt_only/);
  assert.deepEqual(events,[]);
  await assert.rejects(runtime.start({confirm:"START_G4"},auth),/probe_failed/);
  assert.equal(events.at(-1),"release");
  assert.deepEqual(commands,[]);
});

test("launch failure retains ownership until explicit release",async()=>{
  const {host,events} = fake();
  host.probe = async()=>hardware.match;
  host.launch = async()=>{throw Error("private diagnostics")};
  const runtime = createLaunchRuntime(host,{...cfg,acquire:async()=>async()=>{events.push("unlock")}});
  await assert.rejects(runtime.start({confirm:"START_G4"},auth),/^Error: script_failed$/);
  assert.ok(runtime.status().session);
  assert.deepEqual(events,["idle",hardware.sku]);
  await runtime.stop(auth);
  assert.deepEqual(events.slice(-2),["release","unlock"]);
});
