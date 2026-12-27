#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Run as root: node issue_key.mjs --username USER --name NAME (--out NEW_FILE | --fd N)
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const requireServer = createRequire(new URL("./server/package.json", import.meta.url));
const string = { type: "string" };
function check(ok) {
  if (!ok) throw Error("Issuance rejected");
}

function deliver({ out, fd }, value) {
  const owned = out !== undefined;
  const dest = owned ? openSync(out, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600) : Number(fd);
  try {
    // A passed descriptor must refer to a private, empty regular file, not a
    // terminal, a logging pipe, or a duplicate of redirected standard I/O.
    const file = fstatSync(dest);
    check(file.isFile() && file.uid === 0 && (file.mode & 0o7777) === 0o600 && file.size === 0 && file.nlink === 1);
    for (const std of [0, 1, 2]) {
      const other = fstatSync(std);
      check(other.dev !== file.dev || other.ino !== file.ino);
    }
    writeFileSync(dest, value + "\n");
    fsyncSync(dest);
  } finally {
    if (owned) closeSync(dest);
  }
}

function client(connectionString) {
  const { Client } = requireServer("pg");
  return new Client({ connectionString, connectionTimeoutMillis: 10000 });
}

export async function issue(argv, url, makeClient = client) {
  check(process.getuid?.() === 0 && process.geteuid?.() === 0);
  const { values, tokens } = parseArgs({ args: argv, options: { username: string, name: string, out: string, fd: string }, tokens: true, strict: true, allowPositionals: false });
  check(tokens.length === 3);
  const { username, name, out, fd } = values;
  check(/^[a-zA-Z0-9_.-]{3,32}$/.test(username ?? "") && name?.trim() && name.length <= 64 && !name.includes("\0"));
  check((out !== undefined) !== (fd !== undefined));
  check(out !== undefined ? out.length > 0 : /^[1-9][0-9]*$/.test(fd) && Number(fd) >= 3 && Number(fd) <= 2147483647);
  check(url && ["postgres:", "postgresql:"].includes(new URL(url).protocol));
  const db = makeClient(url);
  try {
    await db.connect();
    const version = await db.query("SHOW server_version_num");
    check(/^17[0-9]{4}$/.test(version.rows[0]?.server_version_num));
    await db.query("BEGIN");
    try {
      const value = "sk-" + randomBytes(32).toString("base64url");
      const prefix = value.slice(0, 11);
      const digest = createHash("sha256").update(value).digest();
      const { rows } = await db.query(`INSERT INTO api_keys(owner,name,prefix,digest)
        SELECT id,$2,$3,$4 FROM users WHERE lower(username COLLATE "C")=$1 RETURNING id`,
        [username.toLowerCase(), name.trim(), prefix, digest]);
      check(rows.length === 1 && Number.isSafeInteger(rows[0].id) && rows[0].id > 0);
      deliver(values, value);
      await db.query("COMMIT");
      return { id: rows[0].id, prefix };
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  } finally {
    await db.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  try {
    const result = await issue(process.argv.slice(2), process.env.HELIOSTAT_DATABASE_URL);
    console.log(JSON.stringify(result));
  } catch {
    // Driver and argument errors may contain credentials. Never echo them.
    console.error("Key issuance failed");
    process.exitCode = 1;
  }
}
