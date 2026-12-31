// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {createColabHost} from "./colab.js";
import {createLaunchRuntime, plan, runtime} from "./plugins/launch.js";

const cfg = {enabled:true, platform:"linux", home:"/mock/home", files:{expertProfile:"/mock/profile",deploymentRoot:"/mock",binary:"/mock/bin",model:"/mock/test.basalt",ple:"/mock/ple",projEdit:"/mock/test.npz"}, token:"mock", control:"panel", artifact:"artifact"};
const auth = "Bearer mock", body = {confirm:"START_G4", attempts:3};
const empty = "[colab] No active sessions found on server.";
function setup(reply: (cmd:string) => string | Promise<string>) {
  const calls: string[][] = [];
  const client = createLaunchRuntime(createColabHost(cfg, async ({home, argv, stdin}) => {
    assert.equal(home,cfg.home); assert.deepEqual(argv.slice(0,2),["--auth","adc"]);
    calls.push(argv.slice(2));
    if (stdin?.includes("Popen")) {
      assert.ok(stdin.includes(JSON.stringify(JSON.stringify({argv:plan({},cfg.files).preview_args,env:plan({},cfg.files).env}))));
      return "";
    }
    if (stdin) assert.match(stdin,/RTX PRO 6000 BLACKWELL/);
    return reply(stdin ? "probe" : argv[2]);
  }),cfg);
  return {client,calls};
}
test("plan remains dry and default controller has no execution path",async()=>{
  assert.equal(plan({}).paid_actions_executed,false);
  assert.throws(()=>plan({dry_run:false}));
  assert.equal(runtime.status().enabled,false);
  await assert.rejects(runtime.start(body,auth),{statusCode:503});
  for (const patch of [{platform:"other"},{home:"relative"},{token:"panel"},{token:"artifact"},{enabled:false}])
    assert.equal(createLaunchRuntime(createColabHost({...cfg,...patch},async()=>""),{...cfg,...patch}).status().enabled,false);
});
test("independent authorization and strict request before CLI",async()=>{
  const {client,calls}=setup(()=>empty);
  await assert.rejects(client.start(body,"Bearer panel"),{statusCode:403});
  await assert.rejects(client.stop(),{statusCode:403});
  for(const extra of [{attempts:4},{script:"/tmp/x.py"},{confirm:false},{session:"other"}])
    await assert.rejects(client.start({...body,...extra},auth));
  assert.deepEqual(calls,[]);
});
test("never adopts or stops an existing assignment",async()=>{
  const {client,calls}=setup(()=>"[another] active");
  await assert.rejects(client.start(body,auth),{statusCode:409});
  await client.stop(auth); assert.deepEqual(calls,[["sessions"]]);
});
test("release before retry, fixed launch, single owner and explicit stop",async()=>{
  let n=0;
  const {client,calls}=setup(cmd=>cmd==="probe" ? (++n===1?"WRONG_GPU":"G4_OK") : empty);
  const started=client.start(body,auth);
  await assert.rejects(client.start(body,auth),{statusCode:409});
  const result=await started;
  assert.equal(result.phase,"running"); assert.equal(result.attempt,2);
  await assert.rejects(client.start(body,auth),{statusCode:409});
  assert.equal((await client.stop(auth)).phase,"idle");
  assert.deepEqual(calls.map(c=>c[0]),["sessions","new","exec","stop","sessions","sessions","new","exec","exec","stop","sessions"]);
  assert.deepEqual(calls[3],["stop","-s",calls[1][2]]);
  assert.deepEqual(calls[8],["exec","-s",result.session]);
  assert.deepEqual(calls[9],["stop","-s",result.session]);
});
test("mismatch retries are bounded",async()=>{
  const {client,calls}=setup(cmd=>cmd==="probe"?"WRONG_GPU":empty);
  await assert.rejects(client.start(body,auth),/wrong_gpu/);
  assert.equal(calls.filter(c=>c[0]==="stop").length,3); assert.equal(client.status().session,null);
});
test("unconfirmed release blocks allocation and retains owned name for stop",async()=>{
  let failed=false;
  const {client,calls}=setup(cmd=>{
    if(cmd==="stop"&&!failed){failed=true;throw Error("private");}
    return cmd==="probe"?"WRONG_GPU":empty;
  });
  await assert.rejects(client.start(body,auth),/release_unconfirmed/);
  assert.equal(client.status().phase,"release_pending");
  await assert.rejects(client.start(body,auth),{statusCode:409});
  await client.stop(auth); assert.deepEqual(calls[3],calls[4]);
});
test("stop during allocation waits for cleanup without running script",async()=>{
  let resume!: (value:string)=>void, entered!: ()=>void;
  const pending=new Promise<string>(resolve=>resume=resolve), ready=new Promise<void>(resolve=>entered=resolve);
  const {client,calls}=setup(cmd=>{if(cmd==="new"){entered();return pending;}return empty;});
  const start=client.start(body,auth); await ready;
  const stop=client.stop(auth); resume("ready");
  await assert.rejects(start,{statusCode:409}); assert.equal((await stop).phase,"idle");
  assert.deepEqual(calls.map(c=>c[0]),["sessions","new","stop","sessions"]);
});
