import {legacy} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
import type {Monitor} from "./monitor.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ServerResponse, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";

const path = "/v1/responses";
const endpoint = legacy+"/v1/responses";
import {generationTimeout,bodyLimit as limit,outputLimit,Slots} from "./gateway-limits.js";
const validOutput=(v:unknown)=>v===undefined||(typeof v==="number"&&Number.isSafeInteger(v)&&v>0&&v<=outputLimit);
interface Accounts {
  key(req: FastifyRequest): Promise<{ id: number } | null>;
  record(id: number, tokens: number): Promise<void>;
}
type Obj = Record<string, unknown>;
function object(x: unknown): x is Obj {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function tokens(usage: unknown) {
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
  if (!object(usage)) return 0;
  return count(usage.total_tokens ?? (count(usage.input_tokens) + count(usage.output_tokens)));
}
const error = (message: string, type = "invalid_request_error") => ({ error: { type, message } });
const unavailable = error("Model unavailable", "server_error");
const unauthorized = error("Invalid API key", "authentication_error");
const invalidPrevious = error("Unknown or unavailable previous_response_id");

// Forward Responses parameters, never the client transport or credential envelope.
const fields = new Set([
  "model", "input", "instructions", "previous_response_id", "conversation", "tools", "tool_choice",
  "parallel_tool_calls", "max_tool_calls", "max_output_tokens", "temperature", "top_p", "top_logprobs",
  "text", "reasoning", "truncation", "store", "stream_options", "include", "metadata", "service_tier",
  "prompt", "prompt_cache_key", "prompt_cache_retention", "safety_identifier", "user", "background", "generate"
]);
async function upstream(route:typeof fetch,input: Obj, stream: boolean, signal: AbortSignal) {
  const params:Obj = Object.fromEntries(Object.entries(input).filter(([key]) => fields.has(key)));
  if(typeof input.reasoning_effort==="string"&&/^[a-z0-9_-]{1,32}$/i.test(input.reasoning_effort)){
    const existing=object(params.reasoning)?params.reasoning:{};
    params.reasoning={effort:input.reasoning_effort,...existing};
  }
  return route(endpoint, {
    method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(generationTimeout(input.max_output_tokens))]),
    headers: { "Content-Type": "application/json", Accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ ...params, stream })
  });
}

// Decode UTF-8 and SSE independently of network chunk boundaries. Keep event names for HTTP.
async function* events(response: Response, record: (usage?: unknown) => Promise<void>, bind: (id: Obj) => void) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "", terminal = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = done ? "" : frames.pop()!;
      if (pending.length > 8 * 1024 * 1024) throw Error();
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
        if (!data) continue;
        if (data === "[DONE]") {
          if (!terminal) throw Error();
          yield { frame, data: null };
          return;
        }
        const event = JSON.parse(data);
        if (terminal || !object(event) || typeof event.type !== "string") throw Error();
        if (event.type === "response.completed" && object(event.response)) bind(event.response);
        terminal = ["response.completed", "response.failed", "response.incomplete", "response.cancelled", "error"].includes(event.type);
        if (terminal) await record(object(event.response) ? event.response.usage : event.usage);
        yield { frame, data, terminal };
      }
      if (done) {
        if (!terminal) throw Error();
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    await record();
  }
}

export function registerResponses(app: FastifyInstance, accounts: Accounts, monitor?:Monitor,route:typeof fetch=fetch,slots=new Slots()) {
  // Shared across transports, but never across server instances. Eviction and
  // restarts fail closed; store only the authenticated key ID, not its token.
  const history=new Map<string,{until:number;bytes:number;items:unknown[]}>();
  const expire=()=>{for(const [id,h] of history)if(h.until<=Date.now())history.delete(id)};
  const cleanup=setInterval(expire,60000);cleanup.unref();
  app.addHook("onClose",async()=>{clearInterval(cleanup);history.clear()});
  function context(input:Obj){
    expire();const prior=input.previous_response_id;
    const past=typeof prior==="string"?history.get(prior)?.items:[];
    if(!past)return null;
    const next=typeof input.input==="string"?[{role:"user",content:input.input}]:input.input;
    return Array.isArray(next)?[...past,...next]:null;
  }
  async function forward(input:Obj,stream:boolean,signal:AbortSignal){
    const r=await upstream(route,input,stream,signal);
    if(r.status!==400||!input.previous_response_id)return r;
    const e=await r.clone().json().catch(()=>null);
    if(e?.error?.param!=="previous_response_id"||e.error.code!=="unsupported_parameter")return r;
    const items=context(input);if(!items||Buffer.byteLength(JSON.stringify(items))>limit)return r;
    await r.body?.cancel();return upstream(route,{...input,previous_response_id:undefined,input:items},stream,signal);
  }
  function remember(key:number,input:Obj,result:Obj){
    const id=result.id;if(input.store===false||typeof id!=="string")return;
    bind(key,id);const items=context(input);if(!items||!Array.isArray(result.output))return;
    items.push(...result.output.filter(x=>object(x)&&["message","function_call"].includes(String(x.type))));
    const bytes=Buffer.byteLength(JSON.stringify(items));if(bytes>limit)return;
    history.set(id,{until:Date.now()+900000,items,bytes});
    let total=Array.from(history.values()).reduce((n,h)=>n+h.bytes,0);
    for(const [key,h] of history){if(history.size<=128&&total<=64*1024*1024)break;total-=h.bytes;history.delete(key)}
  }
  const owners = new Map<string, number>();
  function allowed(input: Obj, keyId: number) {
    const id = input.previous_response_id;
    return id === undefined || id === null || (typeof id === "string" && owners.get(id) === keyId);
  }
  function bind(keyId: number, id: unknown) {
    if (typeof id !== "string" || !id || id.length > 512) return;
    if (owners.has(id) && owners.get(id) !== keyId) throw Error();
    owners.set(id, keyId);
    if (owners.size > 50_000) owners.delete(owners.keys().next().value!);
  }
  const authorize = (req: FastifyRequest) => /^Bearer \S+$/i.test(req.headers.authorization ?? "") ? accounts.key(req) : null;
  function meter(id: number) {
    let recorded = false;
    return async (usage?: unknown) => {
      if (recorded) return;
      recorded = true;
      try { await accounts.record(id, tokens(usage)); }
      catch { app.log.error("Failed to record Responses usage"); }
    };
  }
  const ids = new WeakMap<FastifyRequest, number>();
  app.post(path, { bodyLimit: limit, async onRequest(req, reply) {
    reply.header("Cache-Control", "no-store, no-transform");
    const key = await authorize(req);
    if (!key) return reply.header("WWW-Authenticate", "Bearer").code(401).send(unauthorized);
    ids.set(req, key.id);monitor?.identify(req,{keyId:key.id});
  } }, async (req, reply) => {
    const input = req.body;
    if (!object(input) || (input.stream !== undefined && typeof input.stream !== "boolean"))
      return reply.code(400).send(error("Invalid Responses input"));
    if (reply.raw.destroyed) return;
    const keyId = ids.get(req)!;
    if (!allowed(input, keyId)) return reply.code(400).send(invalidPrevious);
    if(!validOutput(input.max_output_tokens))return reply.code(400).send(error("Invalid output limit"));
    const release=slots.acquire(keyId);if(!release)return reply.code(429).send(error("Model busy","rate_limit_error"));
    reply.raw.once("close",release).once("finish",release);
    const controller = new AbortController(), record = meter(keyId);
    reply.raw.once("close", () => controller.abort());
    try {
      const r = await forward(input, !!input.stream, controller.signal);
      if (!r.ok || !r.body) {
        await r.body?.cancel();
        if (r.status === 400) return reply.code(400).send(error("Model rejected input"));
        throw Error();
      }
      if (!input.stream) {
        const result = await r.json();
        if (!object(result) || result.error) throw Error();
        if (result.status === undefined || result.status === "completed") remember(keyId,input,result);
        await record(result.usage);
        return reply.send(result);
      }
      async function* output() {
        try { for await (const e of events(r, record, result => remember(keyId,input as Obj,result))) yield e.frame + "\n\n"; }
        catch { yield `event: error\ndata: ${JSON.stringify({ type: "error", ...unavailable })}\n\n`; }
      }
      return reply.header("X-Accel-Buffering", "no").type("text/event-stream; charset=utf-8")
        .send(Readable.from(output(), { objectMode: false }));
    } catch {
      if (!controller.signal.aborted) return reply.code(502).send(unavailable);
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: limit, handleProtocols: () => false });
  // Route upgrades through Fastify so accounts.key sees a real FastifyRequest.
  const heads = new WeakMap<IncomingMessage, Buffer>();
  app.server.on("upgrade", (raw, socket, head) => {
    if (raw.method !== "GET" || raw.url?.split("?")[0] !== path || raw.headers.upgrade?.toLowerCase() !== "websocket") {
      if (app.server.listenerCount("upgrade") === 1) socket.destroy();
      return;
    }
    const res = new ServerResponse(raw);
    res.shouldKeepAlive = false;
    res.assignSocket(raw.socket);
    res.once("finish", () => socket.end());
    heads.set(raw, head);
    app.routing(raw, res);
  });
  app.get(path, async (req, reply) => {
    const key = await authorize(req);
    if (!key) return reply.header("WWW-Authenticate", "Bearer").code(401).send(unauthorized);
    const head = heads.get(req.raw);
    if (!head) return reply.code(426).header("Upgrade", "websocket").send(error("WebSocket upgrade required"));
    reply.hijack();
    if (req.raw.socket.destroyed) return;
    reply.raw.detachSocket(req.raw.socket);
    wss.handleUpgrade(req.raw, req.raw.socket, head, ws => {
      let active: AbortController | undefined;
      const fail = (e: typeof unavailable) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", ...e }));
      };
      ws.on("close", () => active?.abort());
      ws.on("error", () => active?.abort());
      ws.on("message", async (data, binary) => {
        let input: unknown;
        try { if (!binary) input = JSON.parse(data.toString()); } catch {}
        if (!object(input) || input.type !== "response.create") return fail(error("Expected response.create"));
        if (active) return fail(error("Response already in progress"));
        if(!validOutput(input.max_output_tokens))return fail(error("Invalid output limit"));
        const release=slots.acquire(key.id);if(!release)return fail(error("Model busy","rate_limit_error"));
        const controller = active = new AbortController();
        const trace=monitor?.begin({keyId:key.id,model:typeof input.model==="string"?input.model:undefined});
        try {
          if ((await authorize(req))?.id !== key.id) { fail(unauthorized); ws.close(1008); return; }
          if (controller.signal.aborted) return;
          if (!allowed(input, key.id)) return fail(invalidPrevious);
          const r = await forward(input, true, controller.signal);
          if (!r.ok || !r.body) {
            await r.body?.cancel();
            return fail(r.status === 400 ? error("Model rejected input") : unavailable);
          }
          for await (const e of events(r, meter(key.id), result => remember(key.id,input as Obj,result))) {
            if(e.data)trace?.event(JSON.parse(e.data));
            if (!e.data || ws.readyState !== WebSocket.OPEN) break;
            await new Promise<void>((resolve, reject) => ws.send(e.data, err => err ? reject(err) : resolve()));
            if (e.terminal) break;
          }
        } catch { fail(unavailable); }
        finally { release();trace?.finish();active = undefined; controller.abort(); }
      });
    });
  });
  app.addHook("preClose", async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });
}
