// SPDX-License-Identifier: MPL-2.0
import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import type { Store } from "./store.js";

// CR11: seven little-endian u32s, then cold row IDs with bit 31 marking group starts.
export function scan(data: Buffer) {
  if (data.length > 1024 * 1024) return 413;
  let frames = 0, positions = 0, coldRows = 0;
  for (let off = 0; off < data.length;) {
    if (++frames > 1024) return 413;
    if (off + 28 > data.length || data.readUInt32LE(off) !== 0x43523131) return 400;
    const domain = data.readUInt32LE(off + 12);
    const n = data.readUInt32LE(off + 20), words = data.readUInt32LE(off + 24);
    off += 28;
    if (domain > 1 || !n || n > 256 || words > n * 48 || off + 4 * words > data.length) return 400;
    let groups = 0, width = 0;
    for (let i = 0; i < words; i++, off += 4) {
      const word = data.readUInt32LE(off);
      if (word >>> 31) { groups++; width = 0; }
      if (!groups || groups > n * 6 || ++width > 8 || (word & 0x7fffffff) >= 768022850) return 400;
    }
    positions += n; coldRows += words;
  }
  return frames ? { frames, positions, coldRows } : 400;
}

export function registerCooccurrence(api: FastifyInstance, store: Store) {
  // Encapsulate the binary parser; existing JSON routes retain their own parsers.
  api.register(async route => {
    // Bound uploads and pending writes together, independently of inference slots.
    const inflight = new Set<object>();
    let windowStart = performance.now(), count = 0;
    route.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_, body, done) => done(null, body));
    route.post("/telemetry/engram_cooccur", {
      bodyLimit: 1024 * 1024,
      onRequest: async (req, reply) => {
        if (req.headers["content-type"] !== "application/octet-stream" || req.headers["content-encoding"])
          return reply.code(415).send({ ok: false });
        const now = performance.now();
        if (now - windowStart >= 1000) { windowStart = now; count = 0; }
        if (++count > 32 || inflight.size >= 4)
          return reply.header("Retry-After", "1").code(429).send({ ok: false });
        inflight.add(req);
        req.raw.once("aborted", () => inflight.delete(req));
      },
      onResponse: async req => {
        inflight.delete(req);
      }
    }, async (req, reply) => {
      const stream = req.headers["x-cr11-stream"], seq = req.headers["x-cr11-seq"];
      if (typeof stream !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(stream) ||
          typeof seq !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(seq) || !Number.isSafeInteger(Number(seq)) || !Buffer.isBuffer(req.body))
        return reply.code(400).send({ ok: false });
      try {
        const body = req.body, stats = scan(body);
        if (typeof stats === "number") return reply.code(stats).send({ ok: false });
        // A single insert commits the entire batch. A retry never contributes twice.
        const inserted = await store.db.execute(sql`INSERT INTO engram_cooccur_batches
          (stream_id, batch_seq, frames, positions, cold_rows, payload)
          VALUES (${stream}, ${seq}, ${stats.frames}, ${stats.positions}, ${stats.coldRows}, ${body})
          ON CONFLICT DO NOTHING RETURNING batch_seq`);
        const duplicate = !inserted.rows.length;
        if (duplicate) {
          const same = await store.db.execute(sql`SELECT 1 FROM engram_cooccur_batches
            WHERE stream_id=${stream} AND batch_seq=${seq} AND payload=${body}`);
          if (!same.rows.length) {
            await store.db.execute(sql`INSERT INTO reorder_conflicts VALUES (${stream},${seq}) ON CONFLICT DO NOTHING`);
            return reply.code(409).send({ ok: false });
          }
        }
        return { ok: true, result: { ...stats, duplicate } };
      } catch {
        return reply.header("Retry-After", "1").code(503).send({ ok: false });
      } finally { inflight.delete(req); }
    });
  });
}
