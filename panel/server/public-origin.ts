// SPDX-License-Identifier: MPL-2.0
import type {FastifyRequest} from "fastify";
import type {Store} from "./store.js";
import {isIP} from "node:net";

export function publicOrigin(raw:unknown): string | undefined {
  if(typeof raw!=="string" || !/^https:[/][/][a-z0-9.-]+(:[0-9]+)?[/]?$/i.test(raw)) return;
  try {
    const u=new URL(raw), h=u.hostname;
    if(isIP(h) || !h.includes(".") || /(^|[.])(localhost|local|internal)$/.test(h) ||
       !h.split(".").every(label=>/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))) return;
    return u.origin;
  } catch { return; }
}

export type OriginConfig = {
  override?:string; configured?:string; proxyPeers?:string[]; allowedOrigins?:string[];
  publish?:(origin:string|undefined)=>void;
};

export async function originState(store:Store, cfg:OriginConfig) {
  const key="public-origin";
  const allowed=new Set((cfg.allowedOrigins??[]).map(publicOrigin).filter(Boolean));
  const discover=!!cfg.proxyPeers?.length && !!cfg.allowedOrigins?.length;
  const saved=publicOrigin((await store.getState(key))?.origin);
  const configured=publicOrigin(cfg.configured);
  let value=cfg.override!==undefined ? publicOrigin(cfg.override) : discover
    ? (allowed.has(saved) ? saved : allowed.has(configured) ? configured : undefined)
    : (configured ?? (cfg.allowedOrigins===undefined || allowed.has(saved) ? saved : undefined));
  if(value && saved!==value) await store.setState(key,{origin:value});
  cfg.publish?.(value);
  return {
    current:()=>value,
    async authenticated(req:FastifyRequest) {
      if(cfg.override!==undefined || !discover || !cfg.proxyPeers?.includes(req.raw.socket.remoteAddress??"")) return;
      const headers=req.headers, host=headers["x-forwarded-host"]??headers.host;
      if(headers["x-forwarded-proto"]!=="https" || typeof host!=="string")return;
      const origin=publicOrigin(`https://${host}`);
      if(!origin || !allowed.has(origin) || value===origin) return;
      await store.setState(key,{origin}); value=origin;cfg.publish?.(origin);
    }
  };
}
