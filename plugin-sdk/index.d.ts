// SPDX-License-Identifier: MPL-2.0
export type ColabOperation = "account" | "status" | "begin" | "finish" | "cancel" | "disconnect";
export type ColabRole = "admin" | "user";
export interface ColabRequest {
  readonly adminId: number;
  /** Acting user id. Hosts send this alongside adminId; adminId stays for v1 plugins. */
  readonly userId?: number;
  readonly role?: ColabRole;
  /** Opaque session binding; never the session cookie. */
  readonly owner: string;
  readonly op: ColabOperation;
  readonly code?: unknown;
  readonly accountId?: string;
  readonly label?: string;
}
export interface ColabAccount {
  balance: number; rate: number; assignments: number; sessions: number; at: string;
  instances: {reference: string; hardware?: string | null; shape: string; variant: string}[];
}
export type ColabResponse =
  | {connected: false} | {connected: true; account: ColabAccount}
  | {ok: true; result?: {url: string} | {connected: true; account: ColabAccount}}
  | {error: string};
export type ColabAccountStatus = "connected" | "leased" | "cooldown" | "disabled";
export interface ColabAccountSummary extends ColabAccount {
  readonly id: string;
  readonly ownerId: number;
  readonly ownerRole: ColabRole;
  readonly label?: string;
  readonly enabled: boolean;
  readonly status: ColabAccountStatus;
  readonly createdAt: string;
  readonly connectedAt: string;
  readonly lastVerifiedAt?: string;
  readonly lastUsedAt?: string;
  readonly useCount: number;
  readonly failureCount: number;
  readonly cooldownUntil?: string;
  readonly leased: boolean;
  readonly activeLeases: number;
}
export interface ColabLease {
  readonly leaseId: string;
  readonly accountId: string;
  readonly actorUserId: number;
  readonly actorRole: ColabRole;
  readonly purpose?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}
export interface ColabRotationConfig {
  readonly maxConcurrentPerAccount: number;
  readonly leaseTtlMs: number;
  readonly cooldownBaseMs: number;
  readonly cooldownMaxMs: number;
}
export interface ColabMultiRequest {
  readonly userId: number;
  readonly role: ColabRole;
}
export interface ColabMultiAccountRequest extends ColabMultiRequest {
  readonly accountId: string;
  readonly refresh?: boolean;
}
export interface ColabMultiAcquireRequest extends ColabMultiRequest {
  readonly purpose?: string;
  readonly ttlMs?: number;
}
export interface ColabMultiReleaseRequest extends ColabMultiRequest {
  readonly leaseId: string;
  readonly success?: boolean;
  readonly errorCode?: string;
  readonly cooldownMs?: number;
}
export interface ColabMultiSetEnabledRequest extends ColabMultiRequest {
  readonly accountId: string;
  readonly enabled: boolean;
}
/** Optional multi-account extension implemented by opt-in plugins. */
export interface ColabMultiService {
  listAccounts(request: ColabMultiRequest): Promise<{accounts: ColabAccountSummary[]} | {error: string}>;
  account(request: ColabMultiAccountRequest): Promise<{account: ColabAccountSummary} | {error: string}>;
  disconnectAccount(request: ColabMultiAccountRequest): Promise<{ok: true; result: null} | {error: string}>;
  setEnabled(request: ColabMultiSetEnabledRequest): Promise<{ok: true; result: {account: ColabAccountSummary}} | {error: string}>;
  acquire(request: ColabMultiAcquireRequest): Promise<{ok: true; result: {lease: ColabLease; account: ColabAccountSummary}} | {error: string}>;
  release(request: ColabMultiReleaseRequest): Promise<{ok: true; result: {account: ColabAccountSummary}} | {error: string}>;
  rotationStatus(request: ColabMultiRequest): Promise<{rotation: {cursor: string | null; config: ColabRotationConfig; accounts: ColabAccountSummary[]; leases: ColabLease[]}} | {error: string}>;
}
export interface ColabService {
  handle(request: ColabRequest): Promise<ColabResponse>;
  close(): Promise<void>;
  readonly multi?: ColabMultiService;
}
export interface ColabAuthPlugin {
  readonly id: "colab-auth";
  readonly capability: "compute.colab";
  readonly apiVersion: 1;
  /** Opt-in: host routes authenticated non-admin sessions to legacy and multi routes. */
  readonly supportsUsers?: boolean;
  create(context: {dataDir: string}): ColabService;
}
export function isColabAuthPlugin(value: unknown): value is ColabAuthPlugin;
/** Immutable handoff. Allocate a new generation and local port for replacement. */
export type Binding = {instanceId:string; generation:number; remotePort:number; localPort:number; probe:"/health"};
export interface Executor {
  run(binding:Binding, operation:"start"|"stop", command?:{argv:string[];env:Record<string,string>}):Promise<void>;
}
export interface InferencePlugin {
  readonly engineId:string;
  preview(body:unknown,t?:Binding):unknown;
  start(t:Binding, executor:Executor):Promise<void>;
  stop(t:Binding, executor:Executor):Promise<void>;
  healthy(t:Binding, request:typeof fetch):Promise<boolean>;
}
export interface ComputePluginV2 extends Executor {
  initial?:Binding;
  accepts(t:Binding):boolean;
  reconcile(t:Binding, probe:InferencePlugin["healthy"]):Promise<boolean>;
  disconnect(t:Binding):Promise<void>;
}
