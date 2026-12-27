// SPDX-License-Identifier: MPL-2.0
// taskset -c 2-5 panel/server/node_modules/.bin/tsx --test panel/issue_key.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { issue } from "./issue_key.mjs";
import { accounts } from "./server/migrations/002-accounts.ts";
import { createAccounts } from "./server/accounts.ts";

const require = createRequire(new URL("./server/package.json", import.meta.url));
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const url = "postgresql://test.invalid/test";
const args = ["--username", "ALICE", "--name", " test "];

test("CLI rejects bad configuration without echoing arguments or URL", () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./issue_key.mjs", import.meta.url)), ...args, "--out", "private-path"],
    { env: { HELIOSTAT_DATABASE_URL: "file:///sensitive" }, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim(), "Key issuance failed");
});

test("local administrator only", async t => {
  t.mock.method(process, "geteuid", () => 1000);
  let called = false;
  await assert.rejects(issue([...args, "--fd", "3"], url, () => { called = true; }));
  assert.equal(called, false);
});

test("isolated account migration, issue, authenticate and revoke", async t => {
  const dir = mkdtempSync(join(tmpdir(), "panel-issue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pg = new PGlite();
  t.after(() => pg.close());
  const db = drizzle(pg);
  for (const statement of accounts) await db.execute(statement);
  await pg.query(`INSERT INTO users(username,role,salt,verifier) VALUES ('Alice','user','','')`);
  const auth = createAccounts({ db }, "", "https://panel.example");
  const file = join(dir, "key");
  const client = { connect() {}, end() {}, query: (sql, params) => pg.query(sql, params) };
  const run = (...options) => issue([...args, ...options], url, () => client);
  const out = ["--out", file];
  await assert.rejects(issue([...args, ...out], url, () => ({ ...client, query: async () => ({ rows: [{ server_version_num: "160010" }] }) })));
  await assert.rejects(issue(["--username", "Bob", "--name", "test", ...out], url, () => client));
  for (const options of [[], ["--fd", "1"], ["--fd", "2"], [...out, "--fd", "3"], [...out, ...out]]) await assert.rejects(run(...options));
  assert.equal(existsSync(file), false);
  const result = await run(...out);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const value = readFileSync(file, "utf8").trim();
  assert.ok(/^sk-[A-Za-z0-9_-]{43}$/.test(value));
  assert.deepEqual(result, { id: result.id, prefix: value.slice(0, 11) });
  const request = { headers: { authorization: "Bearer " + value } };
  assert.deepEqual(await auth.key(request), { id: result.id });
  await assert.rejects(run(...out));
  symlinkSync(file, file + ".link");
  await assert.rejects(run("--out", file + ".link"));
  assert.ok(readFileSync(file, "utf8").trim() === value);
  assert.deepEqual((await pg.query("SELECT owner,name FROM api_keys")).rows, [{ owner: 1, name: "test" }]);
  await pg.query("DELETE FROM api_keys WHERE id=$1 AND owner=$2", [result.id, 1]);
  assert.equal(await auth.key(request), null);
  const fd = openSync(file + ".fd", "wx", 0o600);
  try {
    const second = await run("--fd", String(fd));
    await assert.rejects(run("--fd", String(fd)));
    const key = readFileSync(file + ".fd", "utf8").trim();
    assert.deepEqual(await auth.key({ headers: { authorization: "Bearer " + key } }), { id: second.id });
  } finally { closeSync(fd); }
  assert.equal((await pg.query("SELECT id FROM api_keys")).rows.length, 1);
});
