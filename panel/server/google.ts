// SPDX-License-Identifier: MPL-2.0
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createCipheriv, createDecipheriv, createHash, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

const callback = "/api/google/callback";
const random = () => randomBytes(32).toString("base64url");
const digest = (s:string) => createHash("sha256").update(s).digest("base64url");
const now = () => Math.floor(Date.now()/1000);
type Options = { clientId?:string; secret?:string; redirect?:string; dataDir?:string; fetcher?:typeof fetch };
function defaults():Options {
  const {HELIOSTAT_GOOGLE_CLIENT_ID:clientId, HELIOSTAT_GOOGLE_CLIENT_SECRET:secret, HELIOSTAT_GOOGLE_REDIRECT_URI:redirect, HELIOSTAT_DATA_DIR:dataDir}=process.env;
  return {clientId,secret,redirect,dataDir};
}
function originOf(uri:string){
  if(!URL.canParse(uri)) return;
  const url=new URL(uri);
  if(uri!==url.origin+callback) return;
  if(url.protocol==="https:" || (url.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(url.hostname))) return url.origin;
}

const decode=(s:string):unknown=>JSON.parse(Buffer.from(s,"base64url").toString());
const claims=z.object({
  iss:z.enum(["https://accounts.google.com","accounts.google.com"]), aud:z.string(), azp:z.string().optional(),
  sub:z.string().min(1).max(255), email:z.string().email(), email_verified:z.literal(true),
  nonce:z.string(), exp:z.number().int(), iat:z.number().int(), nbf:z.number().int().optional()
});
async function identity(jwt:string, clientId:string, nonce:string, fetcher:typeof fetch){
  if(!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) throw Error("Malformed token");
  const [head,body,sig]=jwt.split(".");
  const {kid}=z.object({alg:z.literal("RS256"),kid:z.string().min(1),crit:z.never().optional()}).parse(decode(head));
  const res=await fetcher("https://www.googleapis.com/oauth2/v3/certs",{redirect:"error",signal:AbortSignal.timeout(6000)});
  if(!res.ok) throw Error("Key retrieval failed");
  const jwk=z.object({kid:z.string(),kty:z.literal("RSA"),alg:z.literal("RS256"),use:z.literal("sig"),n:z.string(),e:z.string()});
  const keys=z.object({keys:z.array(jwk)}).parse(await res.json()).keys;
  const key=keys.find(k=>k.kid===kid);
  if(!key || !verify("RSA-SHA256",Buffer.from(head+"."+body),createPublicKey({key,format:"jwk"}),Buffer.from(sig,"base64url"))) throw Error("Invalid signature");
  const c=claims.parse(decode(body));
  const t=now();
  if(c.aud!==clientId || (c.azp!==undefined && c.azp!==clientId) || c.nonce!==nonce ||
     c.exp<=t || c.iat>t+60 || c.iat<t-660 || (c.nbf??0)>t) throw Error("Invalid claims");
  return {sub:c.sub,email:c.email,exp:Math.min(c.exp,t+3600)};
}

// Single-account panel: only the latest login is active. Never store provider tokens.
function sessions(root:string, secret:string, audience:string){
  const dir=resolve(root,"google-login"), file=resolve(dir,"session.bin");
  const key=Buffer.from(hkdfSync("sha256",secret,audience,"panel/google/session/v1",32));
  async function get(id:string){
    if(!id) return;
    try {
      const data=await readFile(file);
      const cipher=createDecipheriv("aes-256-gcm",key,data.subarray(0,12));
      cipher.setAuthTag(data.subarray(12,28));
      const session=JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString());
      if(session.hash===digest(id) && session.exp>now()) return session.email as string;
    } catch { return undefined }
  }
  async function save(id:string, user:Awaited<ReturnType<typeof identity>>){
    const iv=randomBytes(12), cipher=createCipheriv("aes-256-gcm",key,iv);
    const encrypted=Buffer.concat([cipher.update(JSON.stringify({...user,hash:digest(id)})),cipher.final()]);
    await mkdir(dir,{recursive:true,mode:0o700});
    const tmp=resolve(dir,random());
    try {
      await writeFile(tmp,Buffer.concat([iv,cipher.getAuthTag(),encrypted]),{mode:0o600,flag:"wx"});
      await rename(tmp,file);
    } finally { await rm(tmp,{force:true}) }
  }
  return {get,save,async logout(id:string){ if(await get(id)) await rm(file,{force:true}) }};
}

const lookups=new WeakMap<object,(req:FastifyRequest)=>Promise<string|undefined>>();
export async function googleAllowed(req:FastifyRequest, allowedEmail=process.env.HELIOSTAT_GOOGLE_ALLOWED_EMAIL):Promise<boolean>{
  if(!allowedEmail?.trim()) return false;
  const email=await lookups.get(req.server.server)?.(req);
  return email?.toLowerCase()===allowedEmail.trim().toLowerCase();
}

// api is the panel-authenticated /api scope. Only the bound callback is public.
export function registerGoogle(app:FastifyInstance, api:FastifyInstance, opts:Options=defaults()){
  const {clientId="",secret="",redirect="",fetcher=fetch}=opts;
  const origin=originOf(redirect);
  const store=origin && clientId.trim() && secret.trim() ? sessions(opts.dataDir??"data",secret,clientId+"|"+origin) : undefined;
  const secure=origin?.startsWith("https:");
  const name=(kind:string)=>(secure?"__Host-":"")+"panelGoogle"+kind;
  const cookie=(kind:string,value:string,age:number)=>`${name(kind)}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${secure?"; Secure":""}`;
  const read=(req:FastifyRequest,kind:string)=>req.headers.cookie?.split(/;\s*/).find(v=>v.startsWith(name(kind)+"="))?.slice(name(kind).length+1)??"";
  const pending=new Map<string,{state:string;nonce:string;verifier:string;until:number}>();
  const lookup=async(req:FastifyRequest)=>store?.get(read(req,"Session"));
  lookups.set(app.server,lookup);
  api.get("/google/status",async req=>({configured:!!store,email:await lookup(req)}));
  api.post("/google/start",async(req,reply)=>{
    if(!store) return reply.code(503).send({ok:false,error:"Google 登录未配置"});
    if(req.headers.origin!==origin) return reply.code(400).send({ok:false,error:"请从 Google 回调地址对应的面板源登录"});
    pending.delete(read(req,"Flow"));
    for(const [id,f] of pending) if(f.until<=now()) pending.delete(id);
    if(pending.size>=128) return reply.code(429).send({ok:false,error:"请稍后再试"});
    const id=random(), state=random(), nonce=random(), verifier=random();
    pending.set(id,{state,nonce,verifier,until:now()+600});
    reply.header("Set-Cookie",cookie("Flow",id,600));
    const query=new URLSearchParams({client_id:clientId,redirect_uri:redirect,response_type:"code",scope:"openid email",
      state,nonce,code_challenge:digest(verifier),code_challenge_method:"S256",prompt:"select_account"});
    return {ok:true,result:{url:`https://accounts.google.com/o/oauth2/v2/auth?${query}`}};
  });
  api.post("/google/logout",async(req,reply)=>{
    pending.delete(read(req,"Flow"));
    await store?.logout(read(req,"Session"));
    reply.header("Set-Cookie",[cookie("Session","",0),cookie("Flow","",0)]);
    return {ok:true,result:null};
  });
  app.get(callback,async(req,reply)=>{
    reply.header("Cache-Control","no-store").header("Referrer-Policy","no-referrer").type("text/plain; charset=utf-8");
    if(!store) return reply.code(503).send("Google 登录未配置");
    const id=read(req,"Flow"), f=pending.get(id);
    const query=z.object({state:z.string(),code:z.string().min(1).optional(),error:z.string().optional()}).safeParse(req.query);
    if(!f || f.until<=now() || !query.success || query.data.state!==f.state) return reply.code(400).send("登录请求无效或已过期，请返回面板重试。");
    pending.delete(id);
    reply.header("Set-Cookie",cookie("Flow","",0));
    if(!query.data.code || query.data.error!==undefined) return reply.code(400).send("未完成授权，请返回面板。");
    try {
      const res=await fetcher("https://oauth2.googleapis.com/token",{method:"POST",redirect:"error",signal:AbortSignal.timeout(8000),
        body:new URLSearchParams({grant_type:"authorization_code",code:query.data.code,code_verifier:f.verifier,
          client_id:clientId,client_secret:secret,redirect_uri:redirect})});
      if(!res.ok) throw Error("Exchange failed");
      const {id_token}=z.object({id_token:z.string()}).parse(await res.json());
      const user=await identity(id_token,clientId,f.nonce,fetcher);
      const session=random();
      await store.save(session,user);
      reply.header("Set-Cookie",cookie("Session",session,user.exp-now()));
      return "Google 身份已验证，请关闭此页并返回面板。登录不代表算力授权。";
    } catch { return reply.code(400).send("Google 登录验证失败，请返回面板重试。") }
  });
}
