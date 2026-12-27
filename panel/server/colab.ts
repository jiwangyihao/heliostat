// SPDX-License-Identifier: MPL-2.0
import { posix } from "node:path";
import type { ComputeHost } from "./compute.js";

type Config = { enabled: boolean; platform: string; home: string; live?: boolean };
type CLI = (request: {home: string; argv: string[]; stdin?: string}) => Promise<string>;
const empty = "[colab] No active sessions found on server.";

function fixed(path: string) {
  return posix.isAbsolute(path) && posix.normalize(path) === path && !/[\x00-\x1f]/.test(path);
}

// Transport only. No environment discovery or built-in CLI executor.
export function createColabHost(config?: Config, run?: CLI): ComputeHost {
  const cfg = config && {...config};
  const enabled = !!(cfg?.enabled && run && cfg.platform === "linux" && fixed(cfg.home) && cfg.home !== "/");
  const live = !!cfg?.live;
  async function cli(argv: string[], stdin?: string) {
    if (!enabled) throw Error("host_disabled");
    return (await run!({home: cfg!.home, argv: ["--auth", live ? "oauth2" : "adc", ...argv], stdin})).trim();
  }
  const idle = async () => await cli(["sessions"]) === empty;
  return {
    enabled, live, idle,
    async allocate(session, sku) { await cli(["new", "-s", session, "--gpu", sku]); },
    probe: (session, code) => cli(["exec", "-s", session], code),
    async launch(session, {argv, env}) {
      // Pass data as JSON, never splice user strings into a shell command.
      const payload = JSON.stringify(JSON.stringify({argv, env}));
      await cli(["exec", "-s", session], [
        "import json, os, subprocess",
        `command = json.loads(${payload})`,
        "proc = subprocess.Popen(command['argv'], env={**os.environ, **command['env']}, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)",
        "if proc.poll() is not None: raise RuntimeError('launch failed')",
      ].join("\n"));
    },
    async release(session) {
      await cli(["stop", "-s", session]);
      if (!await idle() || (live && !(await cli(["usage"])).endsWith("Usage rate: 0.00/hr\nActive assignments: 0")))
        throw Error("release_unconfirmed");
    },
  };
}
