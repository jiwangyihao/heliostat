// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createAccounts} from "./accounts.js";
import {openStore} from "./store.js";
import {buildApp} from "./app.js";

test("opt-in multi-account plugins route authenticated users, forward actor identity, and keep origin checks", async t => {
  const dir = await mkdtemp(join(tmpdir(), "colab-multi-host-"));
  const origin = "https://panel.example";
  const password = randomUUID();
  const code = randomUUID();
  const control = randomUUID();
  const store = await openStore({test:true,casDir:dir});
  const accounts = createAccounts(store, code, origin);
  await writeFile(join(dir,"plugins.config.json"),JSON.stringify({
    "compute.colab":{id:"colab-auth",trusted:true,entry:"multi.mjs"},
  }));
  await writeFile(join(dir,"multi.mjs"),`
    export default {id:"colab-auth",capability:"compute.colab",apiVersion:1,supportsUsers:true,create(){
      return {
        async close(){},
        async handle(req){
          if(req.op==="status"||req.op==="account") return {connected:false,op:req.op};
          return {ok:true,result:{url:"https://accounts.google.com/o/oauth2/auth?state=fixture",req:{
            userId:req.userId,role:req.role,owner:req.owner,op:req.op,code:req.code,accountId:req.accountId,label:req.label,
          }}};
        },
        multi:{
          async listAccounts(req){ return {accounts:[{actor:req}]}; },
          async account(req){ if(req.accountId==="acct-err000000000") return {error:"boom"}; return {account:{actor:req,refresh:req.refresh}}; },
          async disconnectAccount(req){ return {ok:true,result:{accountId:req.accountId,actor:req}}; },
          async setEnabled(req){ return {ok:true,result:{account:{accountId:req.accountId,enabled:req.enabled,actor:req}}}; },
          async acquire(req){ return {ok:true,result:{lease:{leaseId:"lease-000000000000",accountId:"acct-000000000000",actor:req},account:{actor:req}}}; },
          async release(req){ return {ok:true,result:{account:{actor:req}}}; },
          async rotationStatus(req){ return {rotation:{actor:req,accounts:[],leases:[],cursor:null}}; },
        },
      };
    }};
  `);
  const app = await buildApp(store,{accounts,control,dataDir:dir,pluginsDir:dir});
  t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true,force:true})});
  const call = (url: string, cookie = "", payload?: object, source = origin) => app.inject({
    method: payload ? "POST" : "GET", url, payload,
    headers: {cookie, origin:source, ...(payload ? {"content-type":"application/json"} : {})},
  });
  const boot = await call("/auth/bootstrap","",{username:"admin",password,code});
  assert.equal(boot.statusCode,200);
  const admin = String(boot.headers["set-cookie"]).split(";")[0];
  const invite = (await call("/auth/invites",admin,{maxUses:1,expiresHours:1})).json();
  const signup = await call("/auth/register","",{username:"member",password,code:invite.code});
  assert.equal(signup.statusCode,200);
  const member = String(signup.headers["set-cookie"]).split(";")[0];
  const adminId = (await call("/auth/me",admin)).json().id;
  const memberId = (await call("/auth/me",member)).json().id;

  assert.equal((await app.inject({url:"/api/colab/accounts"})).statusCode,401);
  assert.equal((await call("/api/colab/oauth/status",member)).statusCode,200);
  assert.deepEqual((await call("/api/colab/oauth/status",member)).json(),{connected:false,op:"status"});
  const begin = await call("/api/colab/oauth/begin",member,{label:"lab",accountId:"acct-000000000000"});
  assert.equal(begin.statusCode,200);
  const beginReq = begin.json().result.req;
  assert.equal(beginReq.userId,memberId);
  assert.equal(beginReq.role,"user");
  assert.match(beginReq.owner,/^[0-9a-f]{64}$/);
  assert.equal(beginReq.op,"begin");
  assert.equal(beginReq.label,"lab");
  const finish = await call("/api/colab/oauth/finish",member,{code:"good-code"});
  assert.equal(finish.statusCode,200);
  assert.equal(finish.json().result.req.code,"good-code");
  assert.equal(finish.json().result.req.userId,memberId);

  assert.deepEqual((await call("/api/colab/accounts",member)).json(),{accounts:[{actor:{userId:memberId,role:"user"}}]});
  assert.deepEqual((await call("/api/colab/accounts",admin)).json(),{accounts:[{actor:{userId:adminId,role:"admin"}}]});
  const detail = await call("/api/colab/accounts/acct-000000000000?refresh=1",member);
  assert.equal(detail.statusCode,200);
  assert.equal(detail.json().account.refresh,true);
  assert.equal(detail.json().account.actor.userId,memberId);
  assert.equal((await call("/api/colab/accounts/acct-err000000000",member)).statusCode,409);
  assert.deepEqual((await call("/api/colab/accounts/acct-err000000000",member)).json(),{error:"boom"});

  const disabled = await call("/api/colab/accounts/acct-000000000000/enabled",member,{enabled:false});
  assert.equal(disabled.statusCode,200);
  assert.equal(disabled.json().result.account.enabled,false);
  assert.equal((await call("/api/colab/accounts/acct-000000000000/enabled",member,{enabled:"no"})).statusCode,400);
  const disconnect = await call("/api/colab/accounts/acct-000000000000/disconnect",member,{});
  assert.equal(disconnect.statusCode,200);
  assert.equal(disconnect.json().result.accountId,"acct-000000000000");

  assert.equal((await call("/api/colab/accounts/acct-000000000000/disconnect",member,{}, "https://evil.example")).statusCode,403);
  assert.equal((await call("/api/colab/rotation/status",member)).statusCode,200);
  const acquire = await call("/api/colab/rotation/acquire",member,{purpose:"deploy",ttlMs:60000});
  assert.equal(acquire.statusCode,200);
  assert.equal(acquire.json().result.lease.actor.userId,memberId);
  assert.equal(acquire.json().result.lease.actor.purpose,"deploy");
  assert.equal(acquire.json().result.lease.actor.ttlMs,60000);
  assert.equal((await call("/api/colab/rotation/acquire",member,{ttlMs:"slow"})).statusCode,400);
  const release = await call("/api/colab/rotation/release",member,{leaseId:"lease-000000000000",success:false,errorCode:"quota",cooldownMs:5000});
  assert.equal(release.statusCode,200);
  assert.equal(release.json().result.account.actor.success,false);
  assert.equal(release.json().result.account.actor.cooldownMs,5000);
  assert.equal((await call("/api/colab/rotation/release",member,{success:true})).statusCode,400);
  assert.equal((await call("/api/colab/rotation/acquire",member,{purpose:"x".repeat(8200)})).statusCode,413);
});
