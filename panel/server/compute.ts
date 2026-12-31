// SPDX-License-Identifier: MPL-2.0
import { randomUUID, timingSafeEqual } from "node:crypto";

export interface Hardware { sku: string; probe: string; match: string; mismatch: string }
export interface Launch { argv: readonly string[]; env: Readonly<Record<string,string>> }
export interface ComputeHost {
  readonly enabled: boolean;
  readonly live: boolean;
  idle(): Promise<boolean>;
  allocate(session: string, sku: string): Promise<void>;
  probe(session: string, code: string): Promise<string>;
  launch(session: string, command: Launch): Promise<void>;
  release(session: string): Promise<void>; // resolves only after confirmed teardown
}
export interface ComputeConfig {
  tunnel?: {attach(session:string):Promise<void>;detach(session:string):Promise<void>};
  enabled: boolean; token: string; control: string; artifact?: string;
  acquire?: () => Promise<() => Promise<void>>;
}
export interface ComputePlugin {
  hardware: Hardware;
  parseStart(body: unknown): {attempts: number; command: Launch};
}
type Phase = "idle" | "starting" | "running" | "stopping" | "failed" | "release_pending";
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), {statusCode});
}

export function createComputeRuntime(host: ComputeHost | undefined, config: ComputeConfig | undefined, plugin: ComputePlugin) {
  const cfg = config && {...config};
  const hardware = {...plugin.hardware};
  const enabled = !!(cfg?.enabled && host?.enabled && cfg.control && cfg.token.trim() &&
    cfg.token !== cfg.control && cfg.token !== cfg.artifact);
  let phase: Phase = "idle", attempt = 0, session: string | null = null, error: string | null = null;
  let starting: Promise<void> | undefined, cancelled = false;
  let unlock:(()=>Promise<void>)|undefined;
  async function relinquish(){ const fn=unlock; unlock=undefined; await fn?.(); }
  const status = () => ({enabled, phase, attempt, session, error}); // Local state, not a remote heartbeat.
  function authorize(header?: string) {
    if (!enabled) fail(503, "runtime_disabled");
    const expected = Buffer.from(`Bearer ${cfg!.token}`);
    const actual = Buffer.from(typeof header === "string" ? header : "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail(403, "runtime_denied");
  }
  async function release() {
    if (!session) return;
    try {
      await cfg?.tunnel?.detach(session);
      await host!.release(session);
      session = null;
    } catch {
      phase = "release_pending";
      error = "release_unconfirmed";
      fail(502, error);
    }
  }
  async function allocate(limit: number, command: Launch) {
    for (attempt = 1; attempt <= limit; attempt++) {
      let reason = "session_check_failed";
      try {
        if (!await host!.idle()) {
          phase = "failed"; error = "account_busy";
          return;
        }
        if (cancelled) return;
        session = `compute-${randomUUID()}`;
        reason = "allocation_failed";
        await host!.allocate(session, hardware.sku);
        if (!cancelled) {
          reason = "probe_failed";
          const result = await host!.probe(session, hardware.probe);
          if (result === hardware.match && !cancelled) {
            reason = "script_failed";
            try { await host!.launch(session, command); }
            catch { phase="failed"; error=reason; return; } // retain confirmed session for repair
            if (!cancelled) {
              try { await cfg?.tunnel?.attach(session); }
              catch { phase="failed"; error="tunnel_failed"; return; }
              if(!cancelled){phase="running";return;}
            }
          } else if (result === hardware.mismatch) reason = "wrong_gpu";
        }
      } catch { /* Never expose raw CLI diagnostics. */ }
      await release();
      if (cancelled) return;
      // Only a confirmed mismatch with confirmed teardown is eligible for another allocation.
      if (reason !== "wrong_gpu" || attempt === limit) {
        phase = "failed"; error = reason; return;
      }
    }
  }
  async function start(body: unknown, header?: string) {
    authorize(header);
    const {attempts, command} = plugin.parseStart(body);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) fail(400, "invalid_attempts");
    if (host!.live && attempts !== 1) fail(400, "single_attempt_only");
    if (starting || session || phase === "stopping") fail(409, "runtime_busy");
    phase = "starting"; cancelled = false; error = null;
    starting = Promise.resolve().then(async()=>{
      try {
        unlock=await cfg?.acquire?.();
        if(!cancelled) await allocate(attempts, command);
      } catch(e) {if(!session){phase="failed"; error="owner_busy"} throw e}
      finally { if(!session) await relinquish(); }
    });
    try { await starting; } finally { starting = undefined; }
    if (cancelled || error === "account_busy") fail(409, error ?? "cancelled");
    if (error) fail(502, error);
    return status();
  }
  async function stop(header?: string) {
    authorize(header);
    if (phase === "stopping") fail(409, "runtime_busy");
    phase = "stopping"; cancelled = true;
    if (starting) await starting;
    await release();
    await relinquish();
    phase = "idle"; error = null;
    return status();
  }
  return {start, stop, status};
}
