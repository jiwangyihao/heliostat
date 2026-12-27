import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { sql, TransactionRollbackError } from "drizzle-orm";
import type { Store } from "./store.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

type User = { id: number; role: "admin" | "user"; username: string };

const cookie = "__Host-colab_session";
const ttl = 12 * 3600;
const secret = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest();
const derive = (password: string, salt: Uint8Array) => new Promise<Buffer>((resolve, reject) => {
  scrypt(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 ** 2 },
    (err, result) => err ? reject(err) : resolve(result));
});
function session(req: FastifyRequest) {
  const token = req.headers.cookie?.split(";").map(s => s.trim()).find(s => s.startsWith(cookie + "="))?.slice(cookie.length + 1);
  return token && /^[\w-]{43}$/.test(token) ? hash(token) : null;
}
function setCookie(reply: FastifyReply, value: string) {
  reply.header("Set-Cookie", `${cookie}=${value}; Path=/; Max-Age=${value ? ttl : 0}; Secure; HttpOnly; SameSite=Strict`);
}
function body(req: FastifyRequest): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}
function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

export function validateOrigin(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw Error("Invalid HELIOSTAT_PUBLIC_ORIGIN"); }
  if (url.origin !== value || url.protocol !== "https:") throw Error("Expected canonical HTTPS HELIOSTAT_PUBLIC_ORIGIN");
  return value;
}

export function createAccounts(store: Store, bootstrap: string, origin: string) {
  validateOrigin(origin);
  const { db } = store;
  const initial = bootstrap?.trim() ? hash(bootstrap) : null;
  const dummy = randomBytes(32);
  async function user(req: FastifyRequest): Promise<User | null> {
    const digest = session(req);
    if (!digest) return null;
    const { rows } = await db.execute(sql`SELECT users.id, username, role FROM sessions JOIN users ON owner=users.id
      WHERE digest=${digest} AND expires>${Date.now()}`);
    return (rows[0] as User | undefined) ?? null;
  }
  async function key(req: FastifyRequest): Promise<{id: number} | null> {
    const token = /^Bearer (sk-[\w-]{43})$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return null;
    const { rows } = await db.execute(sql`SELECT id FROM api_keys WHERE digest=${hash(token)}`);
    return (rows[0] as {id: number} | undefined) ?? null;
  }
  async function record(keyId: number, tokens: number) {
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new RangeError("Invalid token count");
    await db.execute(sql`UPDATE api_keys SET calls=calls+1, tokens=tokens+${tokens} WHERE id=${keyId}`);
  }

  // Bound both the IP budget map and concurrent memory-hard operations.
  const attempts = new Map<string, { until: number; hits: number }>();
  let active = 0;
  function limited(ip: string) {
    const now = Date.now();
    let bucket = attempts.get(ip);
    if (!bucket || bucket.until <= now) {
      if (attempts.size >= 10000) {
        for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
        if (attempts.size >= 10000) return true;
      }
      bucket = { until: now + 60000, hits: 0 };
      attempts.set(ip, bucket);
    }
    return ++bucket.hits > 10 || active >= 3;
  }

  function register(app: FastifyInstance) {
    const options = {
      bodyLimit: 4096,
      async onRequest(req: FastifyRequest, reply: FastifyReply) {
        reply.header("Cache-Control", "no-store");
        if (req.headers.origin !== origin && (req.headers.origin !== undefined || !["GET", "HEAD"].includes(req.method)))
          return fail(reply, 403, "Invalid origin");
      },
    };
    for (const mode of ["bootstrap", "register", "login"] as const) {
      app.post(`/auth/${mode}`, options, async (req, reply) => {
        if (limited(req.ip)) return fail(reply, 429, "Try again later");
        const { username, password, code } = body(req);
        const denied = () => fail(reply, 401, "Invalid credentials or code");
        if (typeof username !== "string" || !/^[a-zA-Z0-9_.-]{3,32}$/.test(username) ||
            typeof password !== "string" || password.length < 12 || password.length > 128) return denied();
        active++;
        let existing: (User & {salt: Uint8Array; verifier: Uint8Array}) | undefined;
        let salt: Uint8Array, verifier: Buffer;
        try {
          if (mode === "login") {
            const { rows } = await db.execute(sql`SELECT id, username, role, salt, verifier FROM users
              WHERE lower(username COLLATE "C")=${username.toLowerCase()}`);
            existing = rows[0] as typeof existing;
          }
          salt = existing?.salt ?? randomBytes(16);
          verifier = await derive(password, salt);
        } finally { active--; }
        if (mode === "login" && (!timingSafeEqual(verifier, existing?.verifier ?? dummy) || !existing)) return denied();
        const token = secret();
        const result = await db.transaction(async (tx): Promise<User | null> => {
          let account: User;
          if (existing) {
            account = { id: existing.id, username: existing.username, role: existing.role };
          } else {
            if (typeof code !== "string" || !code) return null;
            if (mode === "bootstrap") {
              if (!initial || !timingSafeEqual(hash(code), initial)) return null;
              // Serialize the empty-table check with all user inserts.
              await tx.execute(sql`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`);
              if ((await tx.execute(sql`SELECT 1 FROM users LIMIT 1`)).rows.length) return null;
            } else {
              const used = await tx.execute(sql`UPDATE invites SET uses=uses+1
                WHERE digest=${hash(code)} AND expires>${Date.now()} AND uses<max_uses RETURNING id`);
              if (!used.rows.length) return null;
            }
            const role = mode === "bootstrap" ? "admin" : "user";
            const { rows } = await tx.execute(sql`INSERT INTO users(username, role, salt, verifier)
              VALUES (${username}, ${role}, ${salt}, ${verifier}) ON CONFLICT DO NOTHING RETURNING id, username, role`);
            if (!rows.length) tx.rollback(); // Restore the invitation on a username conflict.
            account = rows[0] as User;
          }
          const now = Date.now();
          await tx.execute(sql`DELETE FROM sessions WHERE expires<=${now} OR digest=${session(req)}`);
          await tx.execute(sql`INSERT INTO sessions (digest, owner, expires)
            VALUES (${hash(token)}, ${account.id}, ${now + ttl * 1000})`);
          return account;
        }).catch(error => {
          if (error instanceof TransactionRollbackError) return null;
          throw error;
        });
        if (!result) return denied();
        setCookie(reply, token);
        return result;
      });
    }
    app.get("/auth/me", options, async (req, reply) => (await user(req)) ?? fail(reply, 401, "Unauthorized"));
    app.get("/auth/members",options,async(req,reply)=>{
      const actor=await user(req);
      if(!actor)return fail(reply,401,"Unauthorized");
      if(actor.role!=="admin")return fail(reply,403,"Forbidden");
      const {rows}=await db.execute(sql`SELECT id,username,role FROM users ORDER BY id LIMIT 1000`);
      return {items:rows};
    });
    app.post("/auth/logout", options, async (req, reply) => {
      await db.execute(sql`DELETE FROM sessions WHERE digest=${session(req)}`);
      setCookie(reply, "");
      return { ok: true };
    });
    for (const kind of ["keys", "invites"] as const) {
      const keys = kind === "keys";
      app.route({
        ...options, method: ["GET", "POST"], url: `/auth/${kind}`,
        async handler(req, reply) {
          const actor = await user(req);
          if (!actor) return fail(reply, 401, "Unauthorized");
          if (!keys && actor.role !== "admin") return fail(reply, 403, "Forbidden");
          if (req.method !== "POST") {
            if (keys) {
              const { rows } = await db.execute(sql`SELECT id,name,prefix,calls,tokens FROM api_keys
                WHERE owner=${actor.id} ORDER BY id DESC`);
              return { items: rows.map(row => ({ ...row, calls: Number(row.calls), tokens: Number(row.tokens) })) };
            }
            const { rows } = await db.execute(sql`SELECT id,uses,max_uses AS "maxUses",expires FROM invites ORDER BY id DESC`);
            return { items: rows.map(({ expires, ...rest }) =>
              ({ ...rest, expiresAt: new Date(Number(expires)).toISOString() })) };
          }
          const { name, maxUses, expiresHours } = body(req);
          if (keys) {
            if (typeof name !== "string" || !name.trim() || name.includes("\0") || name.length > 64) return fail(reply, 400, "Invalid name");
            const value = "sk-" + secret();
            await db.execute(sql`INSERT INTO api_keys(owner,name,prefix,digest)
              VALUES (${actor.id}, ${name.trim()}, ${value.slice(0, 11)}, ${hash(value)})`);
            return { key: value };
          }
          if (typeof maxUses !== "number" || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000 ||
              typeof expiresHours !== "number" || !Number.isInteger(expiresHours) || expiresHours < 1 || expiresHours > 8760)
            return fail(reply, 400, "Invalid invitation limits");
          const code = secret();
          await db.execute(sql`INSERT INTO invites(digest,max_uses,expires)
            VALUES (${hash(code)}, ${maxUses}, ${Date.now() + expiresHours * 3600000})`);
          return { code };
        },
      });
      app.delete(`/auth/${kind}/:id`, options, async (req, reply) => {
        const actor = await user(req);
        if (!actor) return fail(reply, 401, "Unauthorized");
        if (!keys && actor.role !== "admin") return fail(reply, 403, "Forbidden");
        const id = Number((req.params as {id:string}).id);
        if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647) return fail(reply, 400, "Invalid id");
        if (keys) await db.execute(sql`DELETE FROM api_keys WHERE id=${id} AND owner=${actor.id}`);
        else await db.execute(sql`DELETE FROM invites WHERE id=${id}`);
        return { ok: true };
      });
    }
  }
  return { origin, register, user, key, record };
}
