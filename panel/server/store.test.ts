// SPDX-License-Identifier: MPL-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openStore } from "./store.js";

test("production never silently falls back to an ephemeral store", async () => {
  await assert.rejects(openStore({ casDir: "unused" }), /databaseUrl/);
});

test("PG panel store (PGlite)", async t => {
  const root = await mkdtemp(join(tmpdir(), "heliostat-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const casDir = join(root, "blobs", "sha256");
  const store = await openStore({ test: true, casDir });
  t.after(() => store.close());

  await t.test("time partitions accept separate streams with stable newest-first order", async () => {
    assert.equal(await store.latest("runtime"), null);
    await store.append("runtime", { seq: 1 });
    await store.append("experts", { values: [4, 2] });
    await store.append("runtime", { seq: 2 });
    assert.deepEqual(await store.latest("experts"), { values: [4, 2] });
    assert.deepEqual(await store.latest("runtime"), { seq: 2 });
    assert.deepEqual(await store.recent("runtime", 2), [{ seq: 2 }, { seq: 1 }]);
    await assert.rejects(store.recent("runtime", -1));
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2099, 11, 31, 23, 59, 59) });
    try {
      await store.append("runtime", { seq: 3 });
      t.mock.timers.tick(1000);
      await store.append("runtime", { seq: 4 });
      assert.deepEqual(await store.recent("runtime", 2), [{ seq: 4 }, { seq: 3 }]);
    } finally { t.mock.timers.reset(); }
  });

  await t.test("plugin versions isolate state and roll back failed upgrades", async () => {
    assert.equal(await store.getState("a"), null);
    await store.setPlugin("a", true);
    await store.setState("a", { key: "kept" });
    await store.migratePlugin("a", 1, state => ({ ...state, upgraded: true }));
    await store.migratePlugin("a", 1, () => assert.fail("migration repeated"));
    await assert.rejects(store.migratePlugin("a", 3, state => state), /gap/);
    await assert.rejects(store.migratePlugin("a", 2, () => { throw Error("stop"); }), /stop/);
    await store.migratePlugin("b", 1, () => ({ separate: true }));
    assert.deepEqual(await store.getState("a"), { key: "kept", upgraded: true });
    assert.deepEqual(await store.getState("b"), { separate: true });
    assert.deepEqual(await store.plugins(), { a: true, b: false });
  });

  await t.test("CAS deduplicates, resolves aliases and detects corruption", async () => {
    const bytes = Buffer.from("abc");
    const alias = "trace-123.json";
    const [meta, copy] = await Promise.all([store.importObject(alias, bytes), store.importObject("other", bytes)]);
    assert.equal(meta.sha256, copy.sha256);
    assert.equal(meta.size_bytes, 3);
    assert.equal(meta.mime, "application/json");
    assert.deepEqual(await store.readObject(alias), bytes);
    await store.importObject(alias, Buffer.from("updated"));
    assert.deepEqual(await store.readObject(meta.sha256), bytes);
    assert.equal((await store.readObject(alias))?.toString(), "updated");
    assert.equal(await store.readObject("missing"), null);
    const path = join(casDir, meta.sha256.slice(0, 2), meta.sha256.slice(2, 4), meta.sha256);
    await writeFile(path, "bad");
    await assert.rejects(store.readObject("other"), /checksum/);
    await assert.rejects(store.importObject("bad", bytes), /checksum/);
    await unlink(path);
    await symlink(join(root, "nonexistent"), path);
    await assert.rejects(store.readObject("other"), /ELOOP/);
    // The empty buffer has SHA-256 prefix e3; reject a redirected shard.
    await symlink(root, join(casDir, "e3"));
    await assert.rejects(store.importObject("empty", Buffer.alloc(0)), /unsafe CAS/);
    for (const name of ["../file", "/tmp", "a/b", meta.sha256]) {
      await assert.rejects(store.importObject(name, bytes), /invalid name/);
    }
  });
});
