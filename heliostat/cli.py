#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Heliostat read-only CLI skeleton & Skill interface contract.

Default mode is strictly read-only:
- NEVER rents GPUs, opens paid runtimes, downloads weights, or mutates remote docs.
- Exit codes are shared 1-to-1 with skill/SKILL.md:
    0 = success / preflight passed
    1 = gate / budget / preflight check failed
    2 = invalid arguments or missing local input file
    3 = blocked action requiring explicit human authorization (fetch/warm/stop)
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from heliostat import __license__, __version__
from heliostat.ledger import (
    DEFAULT_LEDGER_PATH,
    check_pre_admission_budget,
    estimate_effective_hours,
    load_ledger,
    summarize_ledger_sanitized,
)
from heliostat.plugin_cmd import register_plugin_subcommand

REPO_ROOT = Path(__file__).resolve().parents[1]

WEIGHT_PROFILES: dict[str, dict[str, Any]] = {
    "gsq-iq1_s": {
        "name": "Huihui / ISTA-DASLab / GSQ-RCO-IQ1_S",
        "role": "primary_single_card_heterogeneous_target",
        "backbone_gib": 96.71,
        "engram_gib": 103.00,
        "engram_mode": "external_required_ple_1214_only",
        "disk_total_gib": 199.71,
        "recommended_min_free_disk_gib": 230.0,
        "all_vram_resident_on_80_96g": False,
        "provenance": "已实核-M13首稿HF元数据",
    },
    "ud-iq1_s": {
        "name": "Huihui / unsloth / UD-IQ1_S",
        "role": "secondary_iq1_comparison",
        "backbone_gib": 113.98,
        "engram_gib": 103.00,
        "engram_mode": "embedded_in_shard5_do_not_attach_extra_ple",
        "disk_total_gib": 216.98,
        "recommended_min_free_disk_gib": 250.0,
        "all_vram_resident_on_80_96g": False,
        "provenance": "已实核-M13首稿HF元数据",
    },
    "openuncensored": {
        "name": "OpenUncensored / DeepSeek-V4.1-Flash-1214-Uncensored",
        "role": "high_precision_quality_reference",
        "backbone_gib": 475.25,
        "engram_gib": 0.0,
        "engram_mode": "included_in_48_shards_edit_safetensors_not_needed",
        "disk_total_gib": 475.25,
        "recommended_min_free_disk_gib": 520.0,
        "all_vram_resident_on_80_96g": False,
        "provenance": "已实核-M13首稿HF元数据",
    },
}

CLI_SKILL_CONTRACT: dict[str, Any] = {
    "schema_version": "heliostat-cli-skill-contract-v1",
    "working_name": "Heliostat",
    "version": __version__,
    "license": __license__,
    "public_repo_published": False,
    "lifecycle_stages": ["plan", "fetch", "verify", "warm", "bench", "stop"],
    "read_only_default": True,
    "auto_rent_gpu": False,
    "auto_download_weights": False,
    "multi_account_colab_pooling": False,
    "exit_codes": {
        "0": "ok",
        "1": "preflight_or_budget_or_quality_gate_failed",
        "2": "invalid_args_or_missing_local_file",
        "3": "requires_explicit_human_authorization",
    },
    "sanitization_whitelist_policy": (
        "JSON output excludes account IDs, tokens, cookies, private host paths, "
        "raw user prompts, and raw model responses."
    ),
}


def cmd_doctor(args: argparse.Namespace) -> int:
    """Read-only local workspace & optional probe_single.py inventory check."""
    probe_script = REPO_ROOT / "tools" / "probe_single.py"
    canonical_files = [
        "examples/ledger.json",
        "tools/probe_single.py",
        "runtime/recipes.py",
        "host/runtime.py",
        "sdk/plugin-kit/check.py",
        "skill/SKILL.md",
    ]
    missing = [rel for rel in canonical_files if not (REPO_ROOT / rel).is_file()]

    probe_output: dict[str, Any] | str = "unavailable"
    if probe_script.is_file() and not args.skip_probe:
        try:
            proc = subprocess.run(
                [sys.executable, str(probe_script)],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                probe_output = json.loads(proc.stdout)
            else:
                probe_output = "probe_nonzero_exit"
        except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
            probe_output = "probe_error"

    disk_free_gib = round(shutil.disk_usage(REPO_ROOT).free / (2**30), 2)
    payload = {
        "schema_version": "heliostat-doctor-v1",
        "mode": "read_only",
        "working_name": "Heliostat",
        "version": __version__,
        "license": __license__,
        "workspace_assets_ok": len(missing) == 0,
        "missing_assets": missing,
        "local_disk_free_gib": disk_free_gib,
        "hardware_probe": probe_output,
        "paid_actions_executed": False,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if not missing else 1


def cmd_plan(args: argparse.Namespace) -> int:
    """Read-only single-card deployment & disk/RAM capacity plan."""
    profile = WEIGHT_PROFILES[args.variant]
    vram_gib = args.vram_gib
    ram_gib = args.ram_gib
    gpu_reserve_gib = 12.0
    host_reserve_gib = 20.0

    min_backbone_offload_gib: float | str = "NA"
    engram_dram_headroom_gib: float | str = "NA"
    feasibility = "unprobed_target_hardware"

    if vram_gib is not None and vram_gib > 0:
        min_backbone_offload_gib = round(
            max(0.0, profile["backbone_gib"] - max(0.0, vram_gib - gpu_reserve_gib)), 2
        )
        if ram_gib is not None and ram_gib > 0:
            engram_dram_headroom_gib = round(ram_gib - host_reserve_gib - min_backbone_offload_gib, 2)
            if engram_dram_headroom_gib >= profile["engram_gib"]:
                feasibility = "candidate_full_engram_dram_resident"
            elif engram_dram_headroom_gib > 0:
                feasibility = "candidate_mmap_partial_paging_required"
            else:
                feasibility = "insufficient_host_ram_blocked"

    payload = {
        "schema_version": "heliostat-plan-v1",
        "mode": "read_only_plan",
        "provenance": "理论估算/静态容量规划-非实机实测",
        "variant": args.variant,
        "profile": profile,
        "target_assumptions": {
            "vram_gib": vram_gib if vram_gib is not None else "NA",
            "host_ram_gib": ram_gib if ram_gib is not None else "NA",
            "gpu_reserve_gib": gpu_reserve_gib,
            "host_reserve_gib": host_reserve_gib,
        },
        "capacity_estimate": {
            "min_backbone_offload_gib": min_backbone_offload_gib,
            "engram_dram_headroom_gib": engram_dram_headroom_gib,
            "feasibility": feasibility,
        },
        "engine_order": [
            "1. llama.cpp (pinned 1214 revision trusted baseline)",
            "2. ik_llama.cpp (first challenger; verify 1214 external PLE before claiming gain)",
        ],
        "paid_actions_executed": False,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 1 if feasibility == "insufficient_host_ram_blocked" else 0


def cmd_ledger(args: argparse.Namespace) -> int:
    """Read-only sanitized CU ledger summary + optional effective-hours & budget check."""
    ledger_path: Path = args.ledger_path
    if not ledger_path.is_file():
        print(json.dumps({"error": "missing_ledger_file"}), file=sys.stderr)
        return 2

    ledger = load_ledger(ledger_path)
    out = summarize_ledger_sanitized(ledger)

    if args.rate is not None:
        bal = args.balance if args.balance is not None else ledger.get("personal_colab_account", {}).get("balance_cu_observed")
        out["effective_hours_simulation"] = estimate_effective_hours(
            balance_cu=bal,
            reserve_cu=args.reserve_cu,
            steady_rate_cu_per_h=args.rate,
            non_serving_hours_total=args.non_serving_hours,
            non_serving_cu_total=args.non_serving_cu,
        )

    exit_code = 0
    if args.hard_limit is not None:
        budget = check_pre_admission_budget(
            hard_limit=args.hard_limit,
            committed=args.committed,
            reserved=args.reserved,
            worst_case_new=args.worst_case_new,
        )
        out["budget_guard"] = budget
        if budget["decision"] == "block":
            exit_code = 1

    print(json.dumps(out, ensure_ascii=False, indent=2))
    return exit_code


def cmd_contract(_args: argparse.Namespace) -> int:
    """Print the machine-readable CLI/Skill contract."""
    print(json.dumps(CLI_SKILL_CONTRACT, ensure_ascii=False, indent=2))
    return 0


def cmd_blocked_stage(args: argparse.Namespace) -> int:
    """Safely refuse mutating/paid stages unless implemented & explicitly authorized."""
    payload = {
        "schema_version": "heliostat-guard-v1",
        "stage": args.command,
        "status": "blocked_requires_explicit_human_authorization",
        "paid_actions_executed": False,
        "note": "Read-only skeleton: never auto-rents GPUs, downloads weights, or alters remote services.",
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 3


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="heliostat",
        description="Heliostat read-only CLI for single-card heterogeneous MoE planning, probing, and CU ledger governance.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_doc = sub.add_parser("doctor", help="Read-only local workspace and hardware probe check.")
    p_doc.add_argument("--skip-probe", action="store_true", help="Skip invoking tools/probe_single.py.")
    p_doc.set_defaults(func=cmd_doctor)

    p_plan = sub.add_parser("plan", help="Read-only capacity and deployment plan for a weight variant.")
    p_plan.add_argument("--variant", choices=sorted(WEIGHT_PROFILES.keys()), default="gsq-iq1_s")
    p_plan.add_argument("--vram-gib", type=float, default=None, help="Target GPU usable VRAM in GiB.")
    p_plan.add_argument("--ram-gib", type=float, default=None, help="Target Host DRAM available in GiB.")
    p_plan.set_defaults(func=cmd_plan)

    p_led = sub.add_parser("ledger", help="Read-only CU ledger summary, effective-hours calculator, and budget guard.")
    p_led.add_argument("--ledger-path", type=Path, default=DEFAULT_LEDGER_PATH)
    p_led.add_argument("--balance", type=float, default=None, help="Override CU balance for simulation.")
    p_led.add_argument("--reserve-cu", type=float, default=0.0, help="Reserved CU buffer.")
    p_led.add_argument("--rate", type=float, default=None, help="Hypothetical or measured steady CU/h.")
    p_led.add_argument("--non-serving-hours", type=float, default=0.0, help="Non-overlapping non-serving hours.")
    p_led.add_argument(
        "--non-serving-cu",
        type=float,
        default=None,
        help="Actual non-serving stage CU (deducted first without double-counting time).",
    )
    p_led.add_argument("--hard-limit", type=float, default=None, help="Hard budget limit for pre-admission guard.")
    p_led.add_argument("--committed", type=float, default=0.0, help="Already committed spend.")
    p_led.add_argument("--reserved", type=float, default=0.0, help="In-flight reserved spend.")
    p_led.add_argument("--worst-case-new", type=float, default=None, help="Worst-case spend of proposed new job.")
    p_led.set_defaults(func=cmd_ledger)

    p_con = sub.add_parser("contract", help="Emit CLI/Skill interface and exit-code contract.")
    p_con.set_defaults(func=cmd_contract)

    register_plugin_subcommand(sub)

    for stage in ("fetch", "verify", "warm", "bench", "stop"):
        p_stage = sub.add_parser(stage, help=f"Lifecycle stage '{stage}' (guarded; requires explicit authorization).")
        p_stage.set_defaults(func=cmd_blocked_stage)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
