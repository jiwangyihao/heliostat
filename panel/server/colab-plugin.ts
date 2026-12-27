// SPDX-License-Identifier: MPL-2.0
import {createHash} from "node:crypto";
import {readFile, realpath, stat} from "node:fs/promises";
import {isAbsolute, join, relative, sep} from "node:path";
import {pathToFileURL} from "node:url";
import {z} from "zod";
import {isColabAuthPlugin, type ColabAuthPlugin} from "@heliostat/plugin-sdk";
import type {FastifyInstance} from "fastify";
import type {createAccounts} from "./accounts.js";

const disconnected: ColabAuthPlugin = {
  id: "colab-auth", capability: "compute.colab", apiVersion: 1,
  create: () => ({
    async handle({op}) {
      if (op === "account" || op === "status") return {connected:false};
      if (op === "disconnect" || op === "cancel") return {ok:true};
      return {error:"未配置 Colab 授权插件"};
    },
    async close() {},
  }),
};

const config = z.strictObject({
  "compute.colab": z.strictObject({
    id: z.literal("colab-auth"), trusted: z.literal(true),
    entry: z.string().regex(/^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*[/])*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*[.]m?js$/),
  }).optional(),
});

async function localFile(root: string, name: string) {
  const file = await realpath(join(root, name));
  const path = relative(root, file);
  if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep) || !(await stat(file)).isFile())
    throw Error("Invalid plugin path");
  return file;
}

// Trusted operator code executes in-process. No scanning, request paths or remote URLs.
export async function loadColabPlugin(dir?: string): Promise<ColabAuthPlugin> {
  if (dir === undefined) return disconnected;
  try {
    if (!isAbsolute(dir)) throw Error();
    const root = await realpath(dir);
    const text = await readFile(await localFile(root, "plugins.config.json"), "utf8");
    const data = JSON.parse(text);
    // This single-slot schema has globally unique keys. JSON.parse alone accepts duplicates.
    const keys = new Set<string>();
    for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:/g)) {
      const key = JSON.parse(match[1]);
      if (keys.has(key)) throw Error();
      keys.add(key);
    }
    const slot = config.parse(data)["compute.colab"];
    if (!slot) return disconnected;
    const entry = await localFile(root, slot.entry);
    const plugin: unknown = (await import(pathToFileURL(entry).href)).default;
    if (!isColabAuthPlugin(plugin)) throw Error();
    return plugin;
  } catch {
    throw Error("Invalid compute.colab plugin configuration or entry");
  }
}

export async function registerColab(api: FastifyInstance, accounts: ReturnType<typeof createAccounts>, dataDir: string, dir?: string) {
  const plugin = await loadColabPlugin(dir);
  const service = plugin.create({dataDir});
  if (typeof service?.handle !== "function" || typeof service.close !== "function")
    throw Error("Invalid compute.colab service");
  api.addHook("onClose", async () => service.close());
  for (const op of ["account","status","begin","finish","cancel","disconnect"] as const) {
    api.route({
      method: op === "account" || op === "status" ? "GET" : "POST",
      url: op === "account" ? "/colab" : "/colab/oauth/" + op,
      bodyLimit: 8192,
      async handler(req, reply) {
        const actor = await accounts.user(req);
        if (actor?.role !== "admin" || !req.headers.cookie) return reply.code(403).send({error:"仅限管理员"});
        if (req.method !== "GET" && req.headers.origin !== accounts.origin)
          return reply.code(403).send({error:"来源无效"});
        const owner = createHash("sha256").update(req.headers.cookie).digest("hex");
        const code = op === "finish" ? (req.body as {code?:unknown})?.code : undefined;
        const result = await service.handle({adminId:actor.id, owner, op, code});
        return "error" in result ? reply.code(409).send({error:result.error}) : result;
      },
    });
  }
}
