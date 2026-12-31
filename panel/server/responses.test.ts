import {legacy} from "./tunnel.js";
// SPDX-License-Identifier: MPL-2.0
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import Fastify from "fastify";
import WebSocket from "ws";
import { registerResponses } from "./responses.js";

const url = "/v1/responses";
const headers = { authorization: "Bearer secret", cookie: "session=secret" };
const payload = { model: "mock", input: "hello", tools: [{ type: "function", name: "time" }], tool_choice: "auto" };
const delta = { type: "response.output_text.delta", delta: "你好" };
const completed = { type: "response.completed", response: { id: "r1", usage: { total_tokens: 17 } } };
const sse = [delta, completed].map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("") + "data: [DONE]\n\n";

function fixture(t: TestContext, mock?: (signal: AbortSignal) => Response | Promise<Response>) {
  const app = Fastify(), calls: Record<string, unknown>[] = [], records: number[][] = [];
  const fetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = fetch; await app.close(); });
  globalThis.fetch = async (endpoint, init) => {
    assert.equal(endpoint, legacy+"/v1/responses");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.deepEqual([...new Headers(init?.headers).keys()], ["accept", "content-type"]);
    assert.ok(!JSON.stringify(init).includes("secret"));
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (mock) return mock(init!.signal!);
    if (!body.stream) return Response.json({ id: "r0", usage: { input_tokens: 4, output_tokens: 5 } });
    return new Response(new ReadableStream({ start(c) {
      for (const byte of Buffer.from(sse)) c.enqueue(Uint8Array.of(byte));
      c.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  };
  let revoked = false;
  registerResponses(app, {
    async key(req) {
      if (req.headers.authorization === other.authorization) return { id: 8 };
      return !revoked && req.headers.authorization === headers.authorization ? { id: 7 } : null;
    },
    async record(id, tokens) { records.push([id, tokens]); }
  });
  const listen = async () => (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:") + url;
  return { app, calls, records, listen, revoke: () => { revoked = true; } };
}

test("POST and upgrade reject invalid credentials before fetch", { timeout: 5000 }, async t => {
  const { app, calls, listen } = fixture(t);
  assert.equal((await app.inject({ method: "POST", url, payload })).statusCode, 401);
  const ws = new WebSocket(await listen(), { headers: { authorization: "Bearer wrong" } });
  const [, res] = await once(ws, "unexpected-response");
  res.resume();
  assert.equal(res.statusCode, 401);
  assert.deepEqual(calls, []);
});

test("POST preserves tool parameters, isolates credentials and records usage once", async t => {
  const { app, calls, records } = fixture(t);
  const res = await app.inject({ method: "POST", url, headers, payload: { ...payload, reasoning_effort:"low", api_key: "secret", headers } });
  assert.equal(res.json().id, "r0");
  assert.deepEqual(calls, [{ ...payload, reasoning:{effort:"low"}, stream: false }]);
  assert.deepEqual(records, [[7, 9]]);
});

test("SSE handles fragmented UTF-8 and CRLF without double billing DONE", async t => {
  const { app, records } = fixture(t);
  const res = await app.inject({ method: "POST", url, headers, payload: { ...payload, stream: true } });
  assert.match(String(res.headers["content-type"]), /^text\/event-stream/);
  assert.equal(res.body.replaceAll("\r", ""), sse.replaceAll("\r", ""));
  assert.deepEqual(records, [[7, 17]]);
});

test("WebSocket supports successive response.create turns with tool output", { timeout: 5000 }, async t => {
  const { listen, records, calls } = fixture(t);
  const ws = new WebSocket(await listen(), { headers });
  await once(ws, "open");
  const follow = { ...payload, previous_response_id: "r1", input: [{ type: "function_call_output", call_id: "c1", output: "12" }] };
  for (const turn of [payload, follow]) {
    const messages: unknown[] = [];
    await new Promise<void>(resolve => {
      function receive(data: WebSocket.RawData) {
        messages.push(JSON.parse(data.toString()));
        if (messages.length === 2) { ws.off("message", receive); resolve(); }
      }
      ws.on("message", receive);
      ws.send(JSON.stringify({ type: "response.create", ...turn, authorization: "secret" }));
    });
    assert.deepEqual(messages, [delta, completed]);
  }
  ws.close();
  assert.deepEqual(calls, [payload, follow].map(x => ({ ...x, stream: true })));
  assert.deepEqual(records, [[7, 17], [7, 17]]);
});

test("WebSocket disconnect aborts upstream", { timeout: 5000 }, async t => {
  let started!: (s: AbortSignal) => void;
  const pending = new Promise<AbortSignal>(resolve => { started = resolve; });
  const { listen } = fixture(t, signal => new Promise((_, reject) => {
    started(signal);
    signal.onabort = () => reject(Error());
  }));
  const ws = new WebSocket(await listen(), { headers });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "response.create", ...payload }));
  const signal = await pending;
  ws.terminate();
  await once(signal, "abort");
});

const other = { authorization: "Bearer other-secret" };
async function turn(ws: WebSocket, id: string) {
  const message = once(ws, "message");
  ws.send(JSON.stringify({ type: "response.create", ...payload, previous_response_id: id }));
  return JSON.parse((await message)[0].toString());
}

test("HTTP → SSE → WebSocket → HTTP binds completed IDs to one key", { timeout: 5000 }, async t => {
  const { app, calls, listen } = fixture(t, () => {
    const id = `id-${calls.length}`;
    return calls.at(-1)?.stream
      ? new Response(`data: ${JSON.stringify({ type: "response.completed", response: { id } })}\n\n`)
      : Response.json({ id });
  });
  const post = (previous_response_id?: string, stream = false, auth = headers.authorization) =>
    app.inject({ method: "POST", url, headers: { authorization: auth }, payload: { ...payload, previous_response_id, stream } });
  assert.equal((await post()).json().id, "id-1");
  assert.match((await post("id-1", true)).body, /id-2/);
  const address = await listen();
  const ws = new WebSocket(address, { headers });
  await once(ws, "open");
  assert.equal((await turn(ws, "id-2")).response.id, "id-3");
  assert.equal((await post("id-3")).json().id, "id-4");
  assert.deepEqual(calls.map(x => x.previous_response_id), [undefined, "id-1", "id-2", "id-3"]);
  const second = new WebSocket(address, { headers: other });
  await once(second, "open");
  const unknown = await post("unknown");
  assert.equal(unknown.statusCode, 400);
  assert.doesNotMatch(unknown.body, /secret/);
  for (const id of ["id-1", "id-2", "id-3", "unknown"]) {
    for (const stream of [false, true]) {
      const denied = await post(id, stream, other.authorization);
      assert.equal(denied.statusCode, 400);
      assert.equal(denied.body, unknown.body);
    }
    assert.deepEqual(await turn(second, id), { type: "error", ...unknown.json() });
  }
  assert.equal(calls.length, 4);
  ws.close();
  second.close();
});

test("revocation on an open socket rejects the next turn and closes it", { timeout: 5000 }, async t => {
  const { app, listen, calls, revoke } = fixture(t);
  await app.inject({ method: "POST", url, headers, payload });
  const ws = new WebSocket(await listen(), { headers });
  await once(ws, "open");
  revoke();
  const closed = once(ws, "close");
  const result = await turn(ws, "r0");
  assert.equal(result.error.type, "authentication_error");
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.equal((await closed)[0], 1008);
  assert.equal(calls.length, 1);
});

test("truncated stream emits a sanitized error and does not bind a created ID", { timeout: 5000 }, async t => {
  const { app, listen, calls } = fixture(t, () => new Response(
    'data: {"type":"response.created","response":{"id":"early"}}\n\ndata: [DONE]\n\n'));
  const ws = new WebSocket(await listen(), { headers });
  await once(ws, "open");
  const messages: string[] = [];
  await new Promise<void>(resolve => {
    ws.on("message", data => {
      messages.push(data.toString());
      if (messages.length === 2) resolve();
    });
    ws.send(JSON.stringify({ type: "response.create", ...payload }));
  });
  assert.equal(JSON.parse(messages[1]).error.type, "server_error");
  assert.doesNotMatch(messages[1], /secret/);
  const res = await app.inject({ method: "POST", url, headers, payload: { ...payload, previous_response_id: "early" } });
  assert.equal(res.statusCode, 400);
  assert.equal(calls.length, 1);
  ws.close();
});
test("large Responses input is not clipped",async t=>{
 const {app,calls}=fixture(t);const input="FIRST"+"x".repeat(2500000)+"MIDDLE"+"y".repeat(2500000)+"LAST";
 const res=await app.inject({url,method:"POST",headers,payload:{...payload,input}});
 assert.equal(res.statusCode,200);assert.ok(calls[0].input===input);
});
test("Responses permits 256K and rejects excess",async t=>{
 const {app,calls}=fixture(t);
 const post=(max_output_tokens:number)=>app.inject({method:"POST",url,headers,payload:{...payload,max_output_tokens}});
 assert.equal((await post(262144)).statusCode,200);assert.equal(calls[0].max_output_tokens,262144);
 assert.equal((await post(262145)).statusCode,400);assert.equal(calls.length,1);
});
