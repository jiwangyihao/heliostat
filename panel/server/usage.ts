// SPDX-License-Identifier: MPL-2.0
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { createAccounts } from "./accounts.js";
import type { Store } from "./store.js";

type UsageEvent = {
  userId?: number; keyId?: number; channel: "web" | "api"; model: string; ok: boolean;
  input: number | null; output: number | null; reasoning: number | null; cached: number | null;
  durationMs: number; at: number;
};

export async function recordUsage(store: Store, event: UsageEvent) {
  const { keyId, channel, model, ok, input, output, reasoning, cached, durationMs, at } = event;
  await store.db.transaction(async tx => {
    let owner = event.userId;
    if (keyId !== undefined) {
      const { rows } = await tx.execute(sql`UPDATE api_keys SET calls = calls + 1,
        tokens = tokens + ${(input ?? 0) + (output ?? 0)} WHERE id = ${keyId} RETURNING owner`);
      if (!rows.length) return; // Revoked in flight: never fall back to a supplied user ID.
      owner = rows[0]!.owner as number;
    }
    if (owner === undefined) return;
    await tx.execute(sql`INSERT INTO usage_events
      (owner, key_id, channel, model, ok, input, output, reasoning, cached, duration_ms, at_ms)
      VALUES (${owner}, ${keyId ?? null}, ${channel}, ${model}, ${ok}, ${input}, ${output},
        ${reasoning}, ${cached}, ${durationMs}, ${at})`);
  });
}

const day = 86400000;
const offset = 8 * 3600000;

async function report(store: Store, since: number, userId?: number) {
  const scope = userId === undefined ? sql`true` : sql`owner = ${userId}`;
  // Null ok marks inventory rows, so idle users and keys appear without creating calls.
  const { rows } = await store.db.execute(sql`WITH data AS (
    SELECT owner, key_id, model, channel, ok, input, output, cached, reasoning, at_ms
      FROM usage_events WHERE ${scope} AND at_ms >= ${since}
    UNION ALL
    SELECT u.id, k.id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
      FROM users u LEFT JOIN api_keys k ON k.owner = u.id
      WHERE ${userId === undefined ? sql`true` : sql`u.id = ${userId}`}
  ), totals AS (
    SELECT CASE WHEN grouping(key_id) = 0 THEN 'keys' WHEN grouping(owner) = 0 THEN 'users'
      WHEN grouping(model) = 0 THEN 'models' WHEN grouping(channel) = 0 THEN 'channels'
      ELSE 'summary' END AS kind, owner, key_id, model, channel,
      count(ok) AS calls, count(*) FILTER (WHERE NOT ok) AS errors,
      sum(input) AS input, sum(output) AS output, sum(cached) AS cached, sum(reasoning) AS reasoning,
      sum(input + output) AS total, max(at_ms) AS last_at,
      count(DISTINCT owner) FILTER (WHERE ok IS NOT NULL) AS active,
      CASE WHEN grouping(owner) = 0 AND grouping(key_id) = 1 THEN count(key_id) FILTER (WHERE ok IS NULL)
        ELSE count(DISTINCT key_id) FILTER (WHERE ok IS NOT NULL) END AS key_count
    FROM data GROUP BY GROUPING SETS ((), (owner), (owner, key_id), (model), (channel))
  ) SELECT t.*, u.username, u.role, k.name FROM totals t
    LEFT JOIN users u ON u.id = t.owner
    LEFT JOIN api_keys k ON k.id = t.key_id AND k.owner = t.owner
    WHERE (kind <> 'keys' OR key_id IS NOT NULL) AND (kind <> 'models' OR model IS NOT NULL)
      AND (kind <> 'channels' OR channel IS NOT NULL)
    ORDER BY calls DESC, last_at DESC, t.owner, key_id, model, channel`);

  const nullable = (n: unknown) => n == null ? null : Number(n);
  function group(kind: string) {
    return rows.filter(r => r.kind === kind).map(r => {
      let label = "合计";
      if (kind === "users") label = String(r.username);
      if (kind === "keys") label = `${userId === undefined ? r.username + " / " : ""}${r.name ?? "已撤销"} #${r.key_id}`;
      if (kind === "models") label = String(r.model);
      if (kind === "channels") label = String(r.channel);
      return {
        label, ...(kind === "users" ? { role: r.role } : {}),
        calls: Number(r.calls), errors: Number(r.errors), input: nullable(r.input), output: nullable(r.output),
        cached: nullable(r.cached), reasoning: nullable(r.reasoning), total: nullable(r.total),
        active: Number(r.active), keyCount: Number(r.key_count), lastAt: nullable(r.last_at),
      };
    });
  }
  const coverage=await store.db.execute(sql`SELECT started FROM usage_coverage`);
  return { since, coverage:Number(coverage.rows[0]!.started), summary: group("summary")[0], users: group("users"), keys: group("keys"),
    models: group("models"), channels: group("channels") };
}

export function registerUsage(api: FastifyInstance, store: Store, accounts: Pick<ReturnType<typeof createAccounts>, "user">) {
  for (const scope of ["me", "admin"]) {
    api.get(`/usage/${scope}`, async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      const actor = await accounts.user(req);
      if (!actor) return reply.code(401).send({ error: "Unauthorized" });
      if (scope === "admin" && actor.role !== "admin") return reply.code(403).send({ error: "Forbidden" });
      const { period = "today" } = req.query as { period?: string };
      if (period !== "today" && period !== "week" && period !== "all")
        return reply.code(400).send({ error: "Invalid period" });
      const today = Math.floor((Date.now() + offset) / day) * day - offset;
      const since = period === "all" ? 0 : period === "week" ? today - 6 * day : today;
      return report(store, since, scope === "me" ? actor.id : undefined);
    });
  }
}
