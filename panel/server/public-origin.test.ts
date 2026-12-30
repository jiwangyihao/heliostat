// SPDX-License-Identifier: MPL-2.0
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openStore} from "./store.js";
import {buildApp} from "./app.js";
import {publicOrigin} from "./public-origin.js";

test("trusted authenticated proxy only; change domain, restart without requests, prefer deployment URL",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"origin-")),control=randomUUID();
 const store=await openStore({test:true,casDir:dir});
 const a="https://one.example.org",b="https://two.example.org";
 let current:string|undefined;
 const config={proxyPeers:["127.0.0.1"],allowedOrigins:[a,b],publish:(o?:string)=>{current=o}};
 let app=await buildApp(store,{control,publicOrigin:config});
 t.after(async()=>{await app.close();await store.close();await rm(dir,{recursive:true})});
 const hit=(host:string,token=control as string,remoteAddress="127.0.0.1")=>app.inject({url:"/api/deployment/origin",remoteAddress,headers:{authorization:`Bearer ${token}`,"x-forwarded-host":host,"x-forwarded-proto":"https"}});
 assert.equal(current,undefined);
 assert.equal((await hit("one.example.org","invalid")).statusCode,401);assert.equal(current,undefined);
 await hit("one.example.org",control,"192.0.2.1");assert.equal(current,undefined);
 await hit("bad.example.org");assert.equal(current,undefined);
 assert.equal((await hit("one.example.org")).json().origin,a);
 await hit("two.example.org");assert.equal(current,b);
 await app.close();current=undefined;app=await buildApp(store,{control,publicOrigin:config});assert.equal(current,b);
 await app.close();app=await buildApp(store,{control,publicOrigin:{...config,override:a,configured:b}});
 await hit("two.example.org");assert.equal(current,a);
 for(const x of ["https://localhost","https://127.1","https://[::1]","https://x.example.org/path","http://one.example.org","https://a.example.org,b.example.org"])assert.equal(publicOrigin(x),undefined);
});
