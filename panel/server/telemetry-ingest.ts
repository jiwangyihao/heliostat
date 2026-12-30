// SPDX-License-Identifier: MPL-2.0
import { randomBytes, timingSafeEqual } from "node:crypto";
import type {FastifyInstance,FastifyRequest} from "fastify";

export type TelemetryIngest = {token:string; expiresAtMs:number};
const routes = new Set(["runtime","experts","engram_cooccur"].map(name=>`/api/telemetry/${name}`));
const lifetime = 10 * 60_000;

function matches(value:string|undefined, token:string|undefined) {
  if(!value || !token) return false;
  const got=Buffer.from(value), expected=Buffer.from(`Bearer ${token}`);
  return got.length===expected.length && timingSafeEqual(got,expected);
}

export function telemetryIngest(opts:{control?:string;artifact?:string;telemetryIngest?:TelemetryIngest}) {
  const grants=new Map<string,number>();
  const accepted=new WeakSet<FastifyRequest>();
  const first=opts.telemetryIngest;
  if(first){
    if(!first.token || first.token===opts.control || first.token===opts.artifact ||
       !Number.isSafeInteger(first.expiresAtMs) || first.expiresAtMs>Date.now()+lifetime) throw Error("Invalid ingest grant");
    grants.set(first.token,first.expiresAtMs);
  }
  function expire(){const now=Date.now(); for(const [key,end] of grants) if(end<=now) grants.delete(key);}
  return {
    accepted:(req:FastifyRequest)=>accepted.has(req),
    permits(req:FastifyRequest) {
      if(req.method!=="POST" || !routes.has(req.url) || req.routeOptions.url!==req.url) return false;
      expire();
      for(const key of grants.keys()) if(matches(req.headers.authorization,key)) {accepted.add(req);return true;}
      return false;
    },
    register(api:FastifyInstance,origin:()=>string|undefined){
      api.post("/deployment/telemetry-grant",async(req,reply)=>{
        if(req.headers["x-panel-public"]!==undefined || req.headers["x-forwarded-for"]!==undefined ||
           !["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.raw.socket.remoteAddress??"") ||
           !matches(req.headers.authorization,opts.control)) return reply.code(403).send({ok:false});
        const target=origin();
        if(!target) return reply.code(503).send({ok:false});
        expire();
        if(grants.size>=32) return reply.code(429).send({ok:false});
        const token=randomBytes(32).toString("base64url"), expiresAtMs=Date.now()+lifetime;
        grants.set(token,expiresAtMs);
        return reply.header("Cache-Control","no-store").send({origin:target,token,expiresAtMs});
      });
    }
  };
}
