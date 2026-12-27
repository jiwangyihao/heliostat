// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { googleAllowed, registerGoogle } from "./google.js";

test("Google: missing settings disable login",async t=>{
  const app=Fastify(); t.after(()=>app.close());
  registerGoogle(app,app,{});
  assert.deepEqual((await app.inject("/google/status")).json(),{configured:false});
  assert.equal((await app.inject({method:"POST",url:"/google/start"})).statusCode,503);
});

test("Google offline: bound flows, PKCE, OIDC, encrypted restart, account checks and logout",async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),"panel-google-"));
  t.after(()=>rm(dataDir,{recursive:true}));
  const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const key={...publicKey.export({format:"jwk"}),alg:"RS256",kid:"offline",use:"sig"};
  const origin="https://panel.example",redirect=origin+"/api/google/callback",email=["test","example.invalid"].join("@");
  const encode=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString("base64url");
  let query:URLSearchParams, calls=0, mode="";
  const fetcher:typeof fetch=async(url,opts)=>{
    if(url==="https://www.googleapis.com/oauth2/v3/certs") return Response.json({keys:[key]});
    calls++;
    assert.equal(url,"https://oauth2.googleapis.com/token");
    const body=opts!.body as URLSearchParams;
    assert.equal(body.get("redirect_uri"),redirect);
    assert.equal(body.get("code"),"sample");
    assert.equal(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"),query.get("code_challenge"));
    const iat=Math.floor(Date.now()/1000);
    const payload={iss:"https://accounts.google.com",aud:"test",iat,exp:iat+600,sub:"123",email,email_verified:true,nonce:query.get("nonce"),
      ...(mode?{[mode]:mode==="exp"?iat-1:"invalid"}:{})};
    const data=encode({alg:key.alg,kid:key.kid})+"."+encode(payload);
    const signature=sign("RSA-SHA256",Buffer.from(data+(mode==="signature"?"x":"")),privateKey);
    return Response.json({id_token:data+"."+signature.toString("base64url"),access_token:"never-save"});
  };
  function build(){
    const app=Fastify();
    app.register(async api=>{
      registerGoogle(app,api,{clientId:"test",secret:"fake",redirect,dataDir,fetcher});
      api.get("/check",async req=>[await googleAllowed(req,email),await googleAllowed(req,"other-"+email),await googleAllowed(req,"")]);
    },{prefix:"/api"});
    t.after(()=>app.close()); return app;
  }
  const app=build();
  assert.equal((await app.inject({method:"POST",url:"/api/google/start"})).statusCode,400);
  for(mode of ["nonce","aud","iss","exp","signature","email_verified",""]){
    const start=await app.inject({method:"POST",url:"/api/google/start",headers:{origin}});
    const target=new URL(start.json().result.url);
    assert.equal(target.origin,"https://accounts.google.com");
    query=target.searchParams;
    assert.equal(query.get("code_challenge_method"),"S256");
    assert.equal(query.get("scope"),"openid email");
    const cookie=start.headers["set-cookie"] as string;
    assert.match(cookie,/HttpOnly; SameSite=Lax; Secure/);
    const headers={cookie:cookie.split(";")[0]};
    const url="/api/google/callback?code=sample&state="+query.get("state");
    const before=calls;
    assert.equal((await app.inject(url)).statusCode,400);
    assert.equal((await app.inject({url:url+"wrong",headers})).statusCode,400);
    assert.equal(calls,before);
    const result=await app.inject({url,headers});
    assert.equal(calls,before+1);
    assert.equal((await app.inject({url,headers})).statusCode,400);
    assert.equal(result.statusCode,mode?400:200,mode);
    if(mode) continue;
    const session=result.cookies.find(c=>c.name.endsWith("Session"))!;
    const cookies={[session.name]:session.value};
    const file=join(dataDir,"google-login","session.bin");
    assert.equal((await stat(file)).mode&0o777,0o600);
    const data=await readFile(file);
    for(const value of [email,session.value,"never-save"]) assert.ok(!data.includes(value));
    const restarted=build();
    const check=()=>restarted.inject({url:"/api/check",cookies});
    assert.deepEqual((await check()).json(),[true,false,false]);
    assert.deepEqual((await restarted.inject("/api/check")).json(),[false,false,false]);
    assert.deepEqual((await restarted.inject({url:"/api/google/status",cookies})).json(),{configured:true,email});
    await restarted.inject({method:"POST",url:"/api/google/logout",cookies});
    assert.deepEqual((await check()).json(),[false,false,false]);
  }
});
