import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "./store.js";
import Fastify from "fastify";
import { createAccounts } from "./accounts.js";

const origin = "https://panel.example";
const admin = { username: "Admin", password: "fake-test-only", code: "test-bootstrap" };
async function fixture(t: TestContext, bootstrap = admin.code) {
  const app = Fastify();
  const casDir = await mkdtemp(join(tmpdir(), "panel-accounts-"));
  t.after(() => rm(casDir, { recursive: true, force: true }));
  const store = await openStore({ test: true, casDir });
  const accounts = createAccounts(store, bootstrap, origin);
  accounts.register(app);
  app.get("/meter", async (req, reply) => {
    const key = await accounts.key(req);
    if (!key) return reply.code(401).send();
    await accounts.record(key.id, 23);
    return { ok: true };
  });
  t.after(async () => { await app.close(); await store.close(); });
  const call = (path: string, cookie = "", payload?: object, method: "GET" | "POST" | "DELETE" = payload ? "POST" : "GET") =>
    app.inject({ url: path.startsWith("/") ? path : `/auth/${path}`, method, payload,
      headers: path === "/meter" ? { authorization: `Bearer ${cookie}` } : { origin, cookie } });
  return { app, call };
}

test("bootstrap, session revocation, generic login errors and IP limit", async t => {
  const { call } = await fixture(t);
  assert.equal((await call("me")).statusCode, 401);
  const first = await call("bootstrap", "", admin);
  assert.deepEqual(first.json(), { id: 1, username: admin.username, role: "admin" });
  const header = String(first.headers["set-cookie"]);
  for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/", "__Host-"]) assert.ok(header.includes(flag));
  const cookie = header.split(";")[0]!;
  assert.equal((await call("me", cookie)).json().role, "admin");
  assert.equal((await call("bootstrap", "", {...admin, username: "again"})).statusCode, 401);
  assert.equal((await call("logout", cookie, {})).statusCode, 200);
  assert.equal((await call("me", cookie)).statusCode, 401);
  const bad = await call("login", "", {...admin, password: "wrong-password"});
  const absent = await call("login", "", {...admin, username: "absent"});
  assert.equal(bad.statusCode, 401);
  assert.equal(bad.body, absent.body);
  const login = await call("login", "", {...admin, username: "admin"});
  assert.equal(login.statusCode, 200);
  const previous = `__Host-colab_session=${login.cookies[0]!.value}`;
  const rotated = await call("login", previous, admin);
  assert.equal(rotated.statusCode, 200);
  assert.equal((await call("me", previous)).statusCode, 401);
  for (let i = 0; i < 4; i++) assert.equal((await call("login", "", {})).statusCode, 401);
  assert.equal((await call("login", "", admin)).statusCode, 429);
});

test("single use invite is atomic; keys are scoped, metered and revocable", async t => {
  const { call } = await fixture(t);
  const owner = (await call("bootstrap", "", admin)).cookies[0]!.value;
  const root = `__Host-colab_session=${owner}`;
  const { code } = (await call("invites", root, { maxUses: 1, expiresHours: 2 })).json();
  assert.ok(code);
  assert.equal((await call("register", "", {...admin, username: "ADMIN", code})).statusCode, 401);
  const attempts = await Promise.all(["alice", "bob"].map(username => call("register", "", {...admin, username, code})));
  assert.deepEqual(attempts.map(r => r.statusCode).sort(), [200, 401]);
  const successful = attempts.find(r => r.statusCode === 200)!;
  assert.equal(successful.json().role, "user");
  const user = `__Host-colab_session=${successful.cookies[0]!.value}`;
  assert.equal((await call("invites", user)).statusCode, 403);
  assert.equal((await call("invites", user, {maxUses: 1, expiresHours: 1})).statusCode, 403);
  const [invite] = (await call("invites", root)).json().items;
  assert.equal(invite.uses, 1);
  assert.ok(!("code" in invite) && Date.parse(invite.expiresAt) > Date.now());
  await call(`invites/${invite.id}`, root, undefined, "DELETE");
  assert.equal((await call("invites", root)).json().items.length, 0);
  const { key } = (await call("keys", user, { name: "client" })).json();
  assert.ok(key);
  assert.equal((await call("keys", root)).json().items.length, 0);
  assert.equal((await call("/meter", key)).statusCode, 200);
  const list = await call("keys", user);
  assert.ok(!list.body.includes(key));
  const [item] = list.json().items;
  assert.equal(item.tokens, 23);
  assert.equal(item.calls, 1);
  assert.ok(item.prefix && key.startsWith(item.prefix));
  await call(`keys/${item.id}`, root, undefined, "DELETE");
  assert.equal((await call("/meter", key)).statusCode, 200);
  await call(`keys/${item.id}`, user, undefined, "DELETE");
  assert.equal((await call("/meter", key)).statusCode, 401);
});

test("disabled bootstrap and origin enforcement", async t => {
  const { call, app } = await fixture(t, "");
  assert.equal((await call("bootstrap", "", admin)).statusCode, 401);

  for (const headers of [{}, {origin: "https://invalid.example"}]) {
    const r = await app.inject({ url: "/auth/bootstrap", method: "POST", payload: admin, headers });
    assert.equal(r.statusCode, 403);
  }
});

test("concurrent bootstrap creates only one admin", async t => {
  const { call } = await fixture(t);
  const responses = await Promise.all(["first", "second"].map(username => call("bootstrap", "", {...admin, username})));
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 401]);
});

test("require canonical HTTPS public origin", () => {
  for (const value of ["", "null", "http://panel.example", origin + "/", origin + "?x", "https://user"+"@"+"panel.example"])
    assert.throws(() => createAccounts({} as never, "", value), /HELIOSTAT_PUBLIC_ORIGIN/);
});
