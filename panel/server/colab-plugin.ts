// SPDX-License-Identifier: MPL-2.0
import {createHash} from "node:crypto";
import {readFile, realpath, stat} from "node:fs/promises";
import {isAbsolute, join, relative, sep} from "node:path";
import {pathToFileURL} from "node:url";
import {z} from "zod";
import {isColabAuthPlugin, type ColabAuthPlugin, type ColabMultiService, type ColabRole} from "@heliostat/plugin-sdk";
import type {FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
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

export async function registerColab(api: FastifyInstance, accounts: ReturnType<typeof createAccounts>, dataDir: string, dir?: string): Promise<(path?: string) => boolean> {
  const plugin = await loadColabPlugin(dir);
  const service = plugin.create({dataDir});
  if (typeof service?.handle !== "function" || typeof service.close !== "function")
    throw Error("Invalid compute.colab service");
  if (plugin.supportsUsers !== undefined && typeof plugin.supportsUsers !== "boolean")
    throw Error("Invalid compute.colab service");
  const supportsUsers = plugin.supportsUsers === true;
  const multi: ColabMultiService | undefined = supportsUsers ? service.multi : undefined;
  if (supportsUsers && (!multi || ["listAccounts", "account", "disconnectAccount", "setEnabled", "acquire", "release", "rotationStatus"]
      .some(name => typeof (multi as unknown as Record<string, unknown>)[name] !== "function")))
    throw Error("Invalid compute.colab service");
  api.addHook("onClose", async () => service.close());
  for (const op of ["account","status","begin","finish","cancel","disconnect"] as const) {
    api.route({
      method: op === "account" || op === "status" ? "GET" : "POST",
      url: op === "account" ? "/colab" : "/colab/oauth/" + op,
      bodyLimit: 8192,
      async handler(req, reply) {
        const actor = await accounts.user(req);
        if (!actor || !req.headers.cookie) return reply.code(403).send({error:"未授权"});
        if (actor.role !== "admin" && !supportsUsers) return reply.code(403).send({error:"仅限管理员"});
        if (req.method !== "GET" && req.headers.origin !== accounts.origin)
          return reply.code(403).send({error:"来源无效"});
        const owner = createHash("sha256").update(req.headers.cookie).digest("hex");
        const body = req.method === "GET" ? {} : (req.body ?? {}) as Record<string, unknown>;
        const code = op === "finish" ? body.code : undefined;
        const accountId = typeof body.accountId === "string" ? body.accountId : undefined;
        const label = typeof body.label === "string" ? body.label : undefined;
        const result = await service.handle({adminId:actor.id, userId:actor.id, role:actor.role as ColabRole, owner, op, code, accountId, label});
        return "error" in result ? reply.code(409).send({error:result.error}) : result;
      },
    });
  }
  if (supportsUsers && multi) {
    async function actorOf(req: FastifyRequest, reply: FastifyReply) {
      const actor = await accounts.user(req);
      if (!actor || !req.headers.cookie) { reply.code(403).send({error:"未授权"}); return null; }
      if (req.method !== "GET" && req.headers.origin !== accounts.origin) {
        reply.code(403).send({error:"来源无效"}); return null;
      }
      return {userId: actor.id, role: actor.role as ColabRole};
    }
    const replyError = (reply: FastifyReply, result: {error: string}) => reply.code(409).send({error: result.error});
    api.get("/colab/accounts", async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const result = await multi.listAccounts(actor);
      return "error" in result ? replyError(reply, result) : result;
    });
    api.get<{Params:{accountId:string}; Querystring:{refresh?:string}}>("/colab/accounts/:accountId", async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const refresh = req.query?.refresh === "1";
      const result = await multi.account({...actor, accountId: req.params.accountId, refresh});
      return "error" in result ? replyError(reply, result) : result;
    });
    api.post<{Params:{accountId:string}}>("/colab/accounts/:accountId/disconnect", {bodyLimit:8192}, async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const result = await multi.disconnectAccount({...actor, accountId: req.params.accountId});
      return "error" in result ? replyError(reply, result) : result;
    });
    api.post<{Params:{accountId:string}}>("/colab/accounts/:accountId/enabled", {bodyLimit:8192}, async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const body = (req.body ?? {}) as {enabled?:unknown};
      if (typeof body.enabled !== "boolean") return reply.code(400).send({error:"请求参数无效"});
      const result = await multi.setEnabled({...actor, accountId: req.params.accountId, enabled: body.enabled});
      return "error" in result ? replyError(reply, result) : result;
    });
    api.get("/colab/rotation/status", async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const result = await multi.rotationStatus(actor);
      return "error" in result ? replyError(reply, result) : result;
    });
    api.post("/colab/rotation/acquire", {bodyLimit:8192}, async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const body = (req.body ?? {}) as {purpose?:unknown; ttlMs?:unknown};
      if (body.purpose !== undefined && typeof body.purpose !== "string") return reply.code(400).send({error:"请求参数无效"});
      if (body.ttlMs !== undefined && typeof body.ttlMs !== "number") return reply.code(400).send({error:"请求参数无效"});
      const result = await multi.acquire({...actor, purpose: body.purpose, ttlMs: body.ttlMs});
      return "error" in result ? replyError(reply, result) : result;
    });
    api.post("/colab/rotation/release", {bodyLimit:8192}, async (req, reply) => {
      const actor = await actorOf(req, reply); if (!actor) return reply;
      const body = (req.body ?? {}) as {leaseId?:unknown; success?:unknown; errorCode?:unknown; cooldownMs?:unknown};
      if (typeof body.leaseId !== "string") return reply.code(400).send({error:"请求参数无效"});
      if (body.success !== undefined && typeof body.success !== "boolean") return reply.code(400).send({error:"请求参数无效"});
      if (body.errorCode !== undefined && typeof body.errorCode !== "string") return reply.code(400).send({error:"请求参数无效"});
      if (body.cooldownMs !== undefined && typeof body.cooldownMs !== "number") return reply.code(400).send({error:"请求参数无效"});
      const result = await multi.release({...actor, leaseId: body.leaseId, success: body.success as boolean | undefined, errorCode: body.errorCode as string | undefined, cooldownMs: body.cooldownMs as number | undefined});
      return "error" in result ? replyError(reply, result) : result;
    });
  }
  return path => supportsUsers && !!path && (
    path === "/api/colab" || path.startsWith("/api/colab/oauth/") ||
    path.startsWith("/api/colab/accounts") || path.startsWith("/api/colab/rotation/")
  );
}
