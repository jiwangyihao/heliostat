// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sql } from "drizzle-orm";
import Fastify from "fastify";
import { openStore } from "./store.js";
import { recordUsage, registerUsage } from "./usage.js";

test("usage: isolated PGlite store and scoped routes", async t => {
  const casDir = await mkdtemp(join(tmpdir(), "panel-usage-"));
  t.after(() => rm(casDir, { recursive: true, force: true }));
  const store = await openStore({ test: true, casDir });
  t.after(() => store.close());
  const { db } = store;
  await db.execute(sql`INSERT INTO users(username,role,salt,verifier) VALUES
    ('alice','user','',''), ('bob','admin','',''), ('idle','user','','')`);
  await db.execute(sql`INSERT INTO api_keys(owner,name,prefix,digest) VALUES
    (1,'batch','private','one'), (1,'unused','private','two'), (2,'hidden','private','three')`);
  const app = Fastify();
  t.after(() => app.close());
  app.register(async api => registerUsage(api, store, {
    async user(req) {
      if (req.headers.actor === "alice") return { id: 1, username: "alice", role: "user" };
      if (req.headers.actor === "bob") return { id: 2, username: "bob", role: "admin" };
      return null;
    },
  }), { prefix: "/api" });
  const get = (actor: string, path: string) => app.inject({ method: "GET", url: `/api/usage/${path}`, headers: { actor } });
  const today = Date.parse(new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10) + "T00:00:00+08:00");
  const week = today - 6 * 86400000;
  const event = { keyId: 1, userId: 2, channel: "api" as const, model: "tiny", ok: true,
    input: 10, output: 4, cached: 3, reasoning: 2, durationMs: 8, at: today, body: "ignored" };
  const web = { userId: 1, channel: "web" as const, model: "unknown", ok: false,
    input: null, output: null, cached: null, reasoning: null, durationMs: 2, at: today + 1 };

  await t.test("RBAC, period validation and idle inventory", async () => {
    assert.equal((await get("", "me")).statusCode, 401);
    assert.equal((await get("alice", "admin")).statusCode, 403);
    assert.equal((await get("alice", "me?period=no")).statusCode, 400);
    const response = await get("bob", "admin");
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers["cache-control"], "no-store");
    const empty = response.json();
    assert.equal(empty.summary.calls, 0);
    assert.equal(empty.summary.lastAt, null);
    assert.equal(empty.users.length, 3);
    assert.deepEqual(empty.models, []);
  });

  await t.test("authoritative key ownership, atomic counters and metadata only", async () => {
    await recordUsage(store, event);
    await assert.rejects(recordUsage(store, { ...event, cached: -1 }));
    const counts = await db.execute(sql`SELECT calls::int, tokens::int FROM api_keys WHERE id = 1`);
    assert.deepEqual(counts.rows, [{ calls: 1, tokens: 14 }]);
    const saved = await db.execute(sql`SELECT * FROM usage_events`);
    assert.equal(saved.rows.length, 1);
    assert.equal(saved.rows[0]?.owner, 1);
    assert.doesNotMatch(JSON.stringify(saved.rows), /ignored|private|batch/);
  });

  await t.test("Beijing boundaries, distinct actors, errors, zero vs missing and isolation", async () => {
    await recordUsage(store, web);
    await recordUsage(store, { ...web, at: week, input: 0, output: 0 });
    await recordUsage(store, { ...web, at: week - 1 });
    await recordUsage(store, { ...event, keyId: 3, model: "secret-model" });
    const mine = await get("alice", "me?period=today&userId=2");
    assert.equal(mine.statusCode, 200, mine.body);
    assert.doesNotMatch(mine.body, /secret-model|bob|hidden|private|ignored/);
    const data = mine.json();
    assert.equal(data.since, today);
    assert.deepEqual(data.summary, { label: "合计", calls: 2, errors: 1, input: 10, output: 4, cached: 3,
      reasoning: 2, total: 14, active: 1, keyCount: 1, lastAt: today + 1 });
    assert.equal(data.users[0].keyCount, 2);
    assert.equal(data.channels.length, 2);
    assert.equal(data.models[0].total, null);
    const weekly = (await get("alice", "me?period=week")).json();
    assert.equal(weekly.since, week);
    assert.equal(weekly.summary.calls, 3);
    assert.equal(weekly.models[0].total, 0);
    const all = (await get("bob", "admin?period=all")).json();
    assert.equal(all.since, 0);
    assert.equal(all.summary.calls, 5);
    assert.equal(all.summary.active, 2);
    assert.equal(all.users[1].role, "admin");
    assert.equal((await get("bob", "me")).json().summary.calls, 1);
  });

  await t.test("revocation preserves history but prevents new attribution", async () => {
    await db.execute(sql`DELETE FROM api_keys WHERE id=1`);
    await recordUsage(store, event);
    const data = (await get("bob", "admin")).json();
    assert.equal(data.summary.calls, 3);
    assert.equal(data.users[0].keyCount, 1);
    assert.match(JSON.stringify(data.keys), /已撤销/);
  });
});
