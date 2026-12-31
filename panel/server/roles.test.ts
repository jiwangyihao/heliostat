import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createAccounts} from "./accounts.js";
import {openStore} from "./store.js";
import {buildApp} from "./app.js";
test("public role boundaries and personal key lifecycle",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"roles-")),code=randomUUID(),password=randomUUID(),control=randomUUID();
 const databaseUrl=process.env.HELIOSTAT_ISOLATED_TEST_URL;
 if(databaseUrl && !/^[/]heliostat_test_[0-9]+$/.test(new URL(databaseUrl).pathname)) throw Error("Expected isolated database");
 const store=await openStore({test:!databaseUrl,databaseUrl,casDir:dir});
 const accounts=createAccounts(store,code,"https://panel.example");
 const prior=process.env.HELIOSTAT_COLAB_MODELS; process.env.HELIOSTAT_COLAB_MODELS="fixture-model";
 t.after(()=>{if(prior===undefined)delete process.env.HELIOSTAT_COLAB_MODELS;else process.env.HELIOSTAT_COLAB_MODELS=prior});
 const transport=async(...args:Parameters<typeof fetch>)=>fetch(...args);
 const app=await buildApp(store,{accounts,control,dataDir:dir,transport,supervisor:{
  compute:{initial:{instanceId:"test",generation:1,localPort:32003,remotePort:9001,probe:"/health"},accepts:()=>true,async run(){},async reconcile(){return true},async disconnect(){}},
  model:{engineId:"fixture",preview:()=>({}),async start(){},async stop(){},async healthy(){return true}}}});
 t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true})});
 const call=(url:string,cookie="",payload?:object,authorization="",method: "GET"|"POST"|"DELETE"=payload?"POST":"GET")=>app.inject({method,url,payload,headers:{cookie,authorization,origin:"https://panel.example","x-panel-public":"1"}});
 for(const url of ["/api/status","/api/chat/status","/v1/models"])assert.equal((await call(url,"",undefined,"Bearer "+control)).statusCode,401);
 assert.equal((await call("/api/colab/oauth/begin","",{})).statusCode,401);
 const boot=await call("/auth/bootstrap","",{username:"admin",password,code});
 assert.equal(boot.statusCode,200);const admin=String(boot.headers["set-cookie"]).split(";")[0];
 assert.equal((await call("/api/status",admin)).statusCode,200);
 const invite=(await call("/auth/invites",admin,{maxUses:1,expiresHours:1})).json();
 const signup=await call("/auth/register","",{username:"member",password,code:invite.code});
 assert.equal(signup.statusCode,200);const user=String(signup.headers["set-cookie"]).split(";")[0];
 for(const url of ["/api/status","/api/colab/queue","/auth/invites","/auth/members"])assert.equal((await call(url,user)).statusCode,403);
 assert.equal((await call("/auth/members",admin)).json().items.length,2);
 const engine=(await call("/api/engines",admin)).json().active;
 const toggle=`/api/engines/${engine}/enabled`;
 assert.equal((await call(toggle,user,{enabled:false})).statusCode,403);
 assert.equal((await call(toggle,admin,{enabled:false})).statusCode,200);
 assert.equal((await call("/api/engines",admin)).json().active,null);
 assert.equal((await call("/api/deploy",admin,{})).statusCode,404);
 assert.equal((await call("/api/status",admin)).statusCode,200);
 assert.equal((await call("/auth/me",user)).statusCode,200);
 assert.equal((await call(toggle,admin,{enabled:true})).statusCode,200);
 assert.equal((await call("/api/deploy",admin,{})).statusCode,503);
 assert.equal((await call("/api/colab/start",admin,{})).statusCode,403);
 assert.equal((await call("/api/colab/oauth/begin",user,{})).statusCode,403);
 assert.equal((await call("/api/colab/oauth/finish",admin,{code:"invalid"})).statusCode,409);
 const {key}=(await call("/auth/keys",user,{name:"test"})).json();
 assert.equal((await call("/v1/models","",undefined,"Bearer "+key)).statusCode,200);
 const model="fixture-model",messages=[{role:"user",content:"sample"}],auth="Bearer "+key;
 t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
  const req=JSON.parse(String(init.body));
  const usage={prompt_tokens:10,completion_tokens:5,total_tokens:15,prompt_tokens_details:{cached_tokens:3},completion_tokens_details:{reasoning_tokens:2}};
  const obj=url.endsWith("responses")?{id:randomUUID(),status:"completed",model,output:[],usage}:{model,choices:[{delta:{content:"ok"}}],usage};
  if(!req.stream)return Response.json(obj);
  const event=url.endsWith("responses")?{type:"response.completed",response:obj}:obj;
  return new Response(["data: "+JSON.stringify(event),"","data: [DONE]","", ""].join(String.fromCharCode(10)),{headers:{"content-type":"text/event-stream"}});
 });
 assert.equal((await call("/api/chat",admin,{model,messages})).statusCode,200);
 for(const stream of [true,false])for(const path of ["/v1/chat/completions","/v1/responses"])assert.equal((await call(path,"",{model,stream,...(path.endsWith("responses")?{input:"sample"}:{messages})},auth)).statusCode,200);
 const {default:WS}=await import("ws");const base=await app.listen({host:"127.0.0.1",port:0});
 const ws=new WS(base.replace("http:","ws:")+"/v1/responses",{headers:{authorization:auth}});
 await new Promise<void>((resolve,reject)=>{ws.on("open",()=>ws.send(JSON.stringify({type:"response.create",model,input:"hello"})));ws.on("message",b=>{if(JSON.parse(b.toString()).type!=="response.completed")reject(Error("unexpected event"));ws.close()});ws.on("close",()=>resolve());ws.on("error",reject)});
 assert.equal((await call("/api/usage/admin",user)).statusCode,403);
 const mine=(await call("/api/usage/me",user)).json();const all=(await call("/api/usage/admin",admin)).json();
 assert.equal(mine.summary.calls,5);assert.equal(mine.summary.total,75);assert.equal(mine.summary.cached,15);assert.equal(mine.summary.reasoning,10);assert.equal(mine.users.length,1);
 assert.equal(all.summary.calls,6);assert.equal(all.summary.active,2);assert.equal(all.summary.total,90);
 const stats=(await call("/auth/keys",user)).json().items[0];assert.equal(stats.calls,5);assert.equal(stats.tokens,75);
 const id=(await call("/auth/keys",user)).json().items[0].id;
 await call("/auth/keys/"+id,user,undefined,"","DELETE");
 assert.equal((await call("/v1/models","",undefined,"Bearer "+key)).statusCode,401);
});

test("external Colab override still requires an admin session and same-origin mutations", async t => {
  const dir = await mkdtemp(join(tmpdir(),"colab-role-"));
  const origin="https://panel.example", password=randomUUID(), code=randomUUID(), control=randomUUID();
  const store=await openStore({test:true,casDir:dir});
  const accounts=createAccounts(store,code,origin);
  await writeFile(join(dir,"plugins.config.json"),JSON.stringify({
    "compute.colab":{id:"colab-auth",trusted:true,entry:"custom.mjs"},
  }));
  await writeFile(join(dir,"custom.mjs"),`
    export default {id:"colab-auth",capability:"compute.colab",apiVersion:1,create(){
      let count=0;
      return {async close(){},async handle({op,owner,userId}){
        return {op,adminId:userId,count:++count,bound:/^[0-9a-f]{64}$/.test(owner)};
      }};
    }};
  `);
  const app=await buildApp(store,{accounts,control,dataDir:dir,pluginsDir:dir});
  t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true,force:true})});
  const post=(url:string,payload:object,cookie="",source=origin)=>app.inject({method:"POST",url,payload,headers:{cookie,origin:source}});
  const admin=String((await post("/auth/bootstrap",{username:"admin",password,code})).headers["set-cookie"]).split(";")[0];
  const invite=(await post("/auth/invites",{maxUses:1,expiresHours:1},admin)).json();
  const member=String((await post("/auth/register",{username:"member",password,code:invite.code})).headers["set-cookie"]).split(";")[0];
  const begin="/api/colab/oauth/begin";
  assert.equal((await post(begin,{},member)).statusCode,403);
  assert.equal((await post(begin,{},admin,"https://other.invalid")).statusCode,403);
  assert.equal((await app.inject({method:"POST",url:"/api/colab/oauth/begin",headers:{authorization:"Bearer "+control}})).statusCode,403);
  assert.equal((await post(begin,{extra:"x".repeat(8200)},admin)).statusCode,413);
  const adminId=(await app.inject({url:"/auth/me",headers:{cookie:admin}})).json().id;
  assert.deepEqual((await post(begin,{adminId:999},admin)).json(),{op:"begin",adminId,count:1,bound:true});
});
