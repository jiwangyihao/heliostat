// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { core, monthlyPartition } from "./migrations/001-core.js";
import { accounts } from "./migrations/002-accounts.js";
import { usage } from "./migrations/003-usage.js";
import { cooccurrence } from "./migrations/004-cooccurrence.js";
import { dailyReorder } from "./migrations/005-daily-reorder.js";

type Data = Record<string, unknown>;
type Kind = "runtime" | "experts";
type Options = { databaseUrl?: string; test?: boolean; casDir: string };
export type Store = Awaited<ReturnType<typeof openStore>>;

async function connect(options: Options) {
  if (options.test) {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle: lite } = await import("drizzle-orm/pglite");
    const client = new PGlite();
    return { db: lite(client), close: () => client.close() };
  }
  if (!options.databaseUrl) throw Error("databaseUrl is required outside test mode");
  const pool = new Pool({ connectionString: options.databaseUrl });
  return { db: drizzle(pool), close: () => pool.end() };
}

const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const isSha = (key: string) => /^[a-f0-9]{64}$/i.test(key);
function checkName(key: string) {
  if (typeof key !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(key) || isSha(key)) {
    throw Error("invalid name");
  }
}

// The configured root is private to this process. Never resolve aliases as paths.
async function directory(path: string) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  if (!(await lstat(path)).isDirectory()) throw Error("unsafe CAS directory");
}

async function objectPath(root: string, sha: string) {
  if (!isSha(sha)) throw Error("invalid digest");
  if (!(await lstat(root)).isDirectory()) throw Error("unsafe CAS root");
  const first = join(root, sha.slice(0, 2));
  const second = join(first, sha.slice(2, 4));
  await directory(first);
  await directory(second);
  return join(second, sha);
}

async function verified(path: string, sha: string, size: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== size) throw Error("invalid CAS object");
    const data = await file.readFile();
    if (digest(data) !== sha) throw Error("CAS checksum mismatch");
    return data;
  } finally { await file.close(); }
}

async function publish(path: string, sha: string, bytes: Buffer) {
  const temp = path + "." + randomUUID();
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(bytes); await file.sync(); }
    finally { await file.close(); }
    // link publishes complete bytes without overwriting concurrent writers.
    try { await link(temp, path); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      await verified(path, sha, bytes.length);
    }
  } finally { await unlink(temp); }
}

export async function openStore(options: Options) {
  const { db, close } = await connect(options);
  const root = resolve(options.casDir);
  const partitions = new Set<string>();
  const lock = sql`SELECT pg_advisory_xact_lock(73417001)`;
  async function ensureMonth(date: Date) {
    const { name, ddl } = monthlyPartition(date);
    if (partitions.has(name)) return;
    await db.transaction(async tx => {
      await tx.execute(lock);
      await tx.execute(ddl);
    });
    partitions.add(name);
  }
  try {
    if (!options.test) {
      const { rows } = await db.execute(sql`SHOW server_version_num`);
      if (Math.floor(Number(rows[0]?.server_version_num) / 10000) !== 17) {
        throw Error("PostgreSQL 17 required");
      }
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    await directory(root);
    await db.transaction(async tx => {
      await tx.execute(lock);
      await tx.execute(sql`CREATE TABLE IF NOT EXISTS panel_migrations (version integer PRIMARY KEY)`);
      const applied = await tx.execute(sql`SELECT version FROM panel_migrations`);
      for (const [version, migration] of [[1, core], [2, accounts], [3, usage], [4, cooccurrence], [5, dailyReorder]] as const) {
        if (applied.rows.some(row => row.version === version)) continue;
        for (const statement of migration) await tx.execute(statement);
        await tx.execute(sql`INSERT INTO panel_migrations VALUES (${version})`);
      }
    });
    await ensureMonth(new Date());
  } catch (e) { await close(); throw e; }

  return {
    db,
    close,
    async append(kind: Kind, payload: Data) {
      const now = new Date();
      await ensureMonth(now);
      await db.execute(sql`INSERT INTO panel_samples (kind, sampled_at, payload)
        VALUES (${kind}, ${now.toISOString()}, ${JSON.stringify(payload)}::jsonb)`);
    },
    async latest(kind: Kind) {
      const result = await db.execute(sql`SELECT payload FROM panel_samples WHERE kind = ${kind}
        ORDER BY sampled_at DESC, seq DESC LIMIT 1`);
      return (result.rows[0]?.payload as Data | undefined) ?? null;
    },
    async recent(kind: Kind, limit: number) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error("invalid sample limit");
      const result = await db.execute(sql`SELECT payload FROM panel_samples WHERE kind = ${kind}
        ORDER BY sampled_at DESC, seq DESC LIMIT ${limit}`);
      return result.rows.map(row => row.payload as Data);
    },
    async getState(id: string) {
      checkName(id);
      const { rows } = await db.execute(sql`SELECT state FROM panel_plugins WHERE id = ${id}`);
      return (rows[0]?.state as Data | undefined) ?? null;
    },
    async setState(id: string, data: Data) {
      checkName(id);
      await db.execute(sql`INSERT INTO panel_plugins (id, state) VALUES (${id}, ${JSON.stringify(data)}::jsonb)
        ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state`);
    },
    async setPlugin(id: string, enabled: boolean) {
      checkName(id);
      await db.execute(sql`INSERT INTO panel_plugins (id, enabled) VALUES (${id}, ${enabled})
        ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled`);
    },
    async plugins(): Promise<Record<string, boolean>> {
      const result = await db.execute(sql`SELECT id, enabled FROM panel_plugins`);
      return Object.fromEntries(result.rows.map(row => [row.id as string, row.enabled as boolean]));
    },
    async migratePlugin(id: string, version: number, transform: (state: Data) => Data): Promise<Data> {
      checkName(id);
      if (!Number.isSafeInteger(version) || version < 1) throw Error("invalid version");
      return db.transaction(async tx => {
        await tx.execute(sql`INSERT INTO panel_plugins (id) VALUES (${id}) ON CONFLICT DO NOTHING`);
        const { rows } = await tx.execute(sql`SELECT version, state FROM panel_plugins WHERE id = ${id} FOR UPDATE`);
        const current = rows[0]!.version as number;
        const state = rows[0]!.state as Data;
        if (version <= current) return state;
        if (version !== current + 1) throw Error("plugin migration gap");
        const next = transform(state);
        await tx.execute(sql`UPDATE panel_plugins SET version = ${version}, state = ${JSON.stringify(next)}::jsonb
          WHERE id = ${id}`);
        return next;
      });
    },
    async importObject(alias: string, data: Uint8Array, mime?: string) {
      checkName(alias);
      const bytes = Buffer.from(data);
      const sha = digest(bytes);
      await publish(await objectPath(root, sha), sha, bytes);
      await db.transaction(async tx => {
        await tx.execute(sql`INSERT INTO panel_objects (sha, size) VALUES (${sha}, ${bytes.length}) ON CONFLICT DO NOTHING`);
        await tx.execute(sql`INSERT INTO panel_aliases (name, sha) VALUES (${alias}, ${sha})
          ON CONFLICT (name) DO UPDATE SET sha = EXCLUDED.sha`);
      });
      return { sha256: sha, size_bytes: bytes.length, mime: mime ?? (alias.endsWith(".json") ? "application/json" : "application/octet-stream") };
    },
    async readObject(key: string): Promise<Buffer | null> {
      if (!isSha(key)) checkName(key);
      const ref = isSha(key) ? sql`${key.toLowerCase()}` : sql`(SELECT sha FROM panel_aliases WHERE name = ${key})`;
      const { rows } = await db.execute(sql`SELECT sha, size FROM panel_objects WHERE sha = ${ref}`);
      if (!rows.length) return null;
      const sha = rows[0]!.sha as string;
      return verified(await objectPath(root, sha), sha, Number(rows[0]!.size));
    },
  };
}
