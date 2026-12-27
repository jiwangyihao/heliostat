// SPDX-License-Identifier: MPL-2.0
export type ColabOperation = "account" | "status" | "begin" | "finish" | "cancel" | "disconnect";
export interface ColabRequest {
  readonly adminId: number;
  /** Opaque session binding; never the session cookie. */
  readonly owner: string;
  readonly op: ColabOperation;
  readonly code?: unknown;
}
export interface ColabAccount {
  balance: number; rate: number; assignments: number; sessions: number; at: string;
  instances: {reference: string; hardware?: string | null; shape: string; variant: string}[];
}
export type ColabResponse =
  | {connected: false} | {connected: true; account: ColabAccount}
  | {ok: true; result?: {url: string} | {connected: true; account: ColabAccount}}
  | {error: string};
export interface ColabService {
  handle(request: ColabRequest): Promise<ColabResponse>;
  close(): Promise<void>;
}
export interface ColabAuthPlugin {
  readonly id: "colab-auth";
  readonly capability: "compute.colab";
  readonly apiVersion: 1;
  create(context: {dataDir: string}): ColabService;
}
export function isColabAuthPlugin(value: unknown): value is ColabAuthPlugin;
