// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { posix } from "node:path";
import { createComputeRuntime, type ComputeHost, type ComputeConfig, type Hardware } from "../compute.js";

const probe = [
  "import subprocess",
  "rows = subprocess.check_output(['nvidia-smi', '--query-gpu=name,compute_cap', '--format=csv,noheader'], text=True).strip().splitlines()",
  "print('G4_OK' if len(rows) == 1 and 'RTX PRO 6000 BLACKWELL' in rows[0].upper() and rows[0].rpartition(',')[2].strip() == '12.0' else 'WRONG_GPU')",
].join("\n");
export const hardware: Hardware = {sku:"G4", probe, match:"G4_OK", mismatch:"WRONG_GPU"};
const model = "DeepSeek-V4.1-Flash-1214-STQ-3Tier-ZeroSpill";
const options = z.strictObject({
  max_context: z.literal([65536,1048576]).default(1048576),
  source: z.literal("hf_xet").optional(), sku: z.literal(hardware.sku).optional(),
  pack: z.literal("stq-3tier-zerospill").default("stq-3tier-zerospill"),
});
const preview = options.extend({dry_run:z.literal(true).optional()});
const start = options.extend({confirm:z.literal("START_G4"), attempts:z.number().int().min(1).max(3).default(1)});

// The v6 engine snapshot identifies the model, slots, context and edit, not staged paths.
const path = z.string().refine(p => posix.isAbsolute(p) && posix.normalize(p) === p && !/[\x00-\x1f]/.test(p));
const files = z.strictObject({binary:path, model:path.endsWith(".basalt"), ple:path, expertProfile:path, deploymentRoot:path, projEdit:path.regex(/\.(npz|safetensors)$/)});
export type LaunchFiles = z.infer<typeof files>;

export function buildLaunch(body: unknown, staged?: LaunchFiles) {
  const {pack, max_context} = preview.parse(body);
  const paths = staged ? files.parse(staged) : {binary:"<binary>", model:"<model>", ple:"<ple>", projEdit:"<projEdit>",expertProfile:"<expertProfile>",deploymentRoot:"<deploymentRoot>"};
  const max_running = 16;
  const argv = [paths.binary, "serve", paths.model, "--max-running", String(max_running),
    "--max-context", String(max_context), ...(max_context === 1048576 ? ["--kv-pool", "4194304"] : []),
    "--vram-reserve-mib","1792","--vision","dynamic","--ple-io","direct","--ple-row-cache","1048576","--pool-workers","24","--spec","8","--draft-experts","32",
    "--ple-file", paths.ple, "--proj-edit", paths.projEdit,"--expert-profile",paths.expertProfile];
  return {engine:"basalt", format:"STQ-Trellis v8", pack, model, tiers_bpw:[3.25,2.75],layout:{"base_gpu_gib":60,"promoted_experts":1021,"promoted_bytes":12298151424,"engram":"Hot50","hot_rows":349376260,"hot_storage":"unified"},
    sku:hardware.sku, max_running, max_context, proj_edit:true, argv,
    unresolved:staged ? [] : Object.keys(paths), source:"hf_xet", public:true, token:false,
    env:{BASALT_NATIVE_HOT50:"1",BASALT_SHARED_POOL_MIB:"6144",BASALT_WAVE_CACHE_MIB:"6144",
      PROMOTE_TABLE:posix.join(paths.deploymentRoot,"data/experts.tsv"),HF_HUB_ENABLE_HF_TRANSFER:"0", HF_HUB_DISABLE_XET:"0",
      HF_HUB_DISABLE_IMPLICIT_TOKEN:"1", HF_XET_CHUNK_CACHE_SIZE_BYTES:"0"},
    engram:{format:"IQ4_NL",bytes:110595290720,mode:"Hot50"}};
}

export function plan(body: unknown, staged?: LaunchFiles) {
  const {argv, ...metadata} = buildLaunch(body, staged);
  return {...metadata, preview_args:argv, paid_actions_executed:false, mode:"DRY_RUN_PLAN"};
}

export function createLaunchRuntime(host?: ComputeHost, config?: ComputeConfig & {files: LaunchFiles}) {
  const staged = config && files.parse(config.files);
  return createComputeRuntime(host, config, {
    hardware,
    parseStart(body) {
      const {confirm, attempts, ...options} = start.parse(body);
      const {argv, env} = buildLaunch(options, staged);
      return {attempts, command:{argv, env}};
    },
  });
}
export const runtime = createLaunchRuntime();
