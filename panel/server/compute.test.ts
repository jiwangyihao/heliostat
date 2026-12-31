// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {createComputeRuntime, type ComputeHost, type Launch} from "./compute.js";
import {createLaunchRuntime, command, hardware} from "./compute-fixture.js";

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

test("compute passes injected command without accepting overrides",async()=>{
  const {host,events,commands} = fake();
  host.probe = async(_, code)=>{events.push(code); return hardware.match};
  const runtime = createLaunchRuntime(host,cfg);
  await assert.rejects(runtime.start({confirm:"START_G4",argv:["unsafe"]},auth));
  assert.deepEqual(events,[]);
  await runtime.start({confirm:"START_G4"},auth);
  assert.deepEqual(events,["idle",hardware.sku,hardware.probe]);
  assert.deepEqual(commands,[command]);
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
