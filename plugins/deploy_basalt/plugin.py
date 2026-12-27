# SPDX-License-Identifier: MPL-2.0
"""Built-in Deploy plugin: Basalt (sm_120) + STQ-Trellis + DSpark."""

from __future__ import annotations

from typing import Any

PACK_SPECS = {
    "stq-225-200": {"hot": 2.25, "cold": 2.00},
    "stq-250-225": {"hot": 2.50, "cold": 2.25},
    # Explicit 0.50 bpw controls; never selected as defaults.
    "stq-1.75bpw": {"hot": 2.25, "cold": 1.75},
    "stq-2.00bpw": {"hot": 2.50, "cold": 2.00},
}

def apply(ctx: Any) -> None:
    ctx.state["last_plan"] = None
    ctx.state["ready_endpoint"] = None

    def plan_deploy(params: dict[str, Any]) -> dict[str, Any]:
        if params.get("source", ctx.config["source"]) != "hf_xet":
            raise ValueError("only public HF Xet is supported")
        sku = str(params.get("sku") or "G4")
        pack_key = str(params.get("pack") or ctx.config["default_pack"])
        profile = str(params.get("profile") or ctx.config["default_profile"])
        if pack_key not in PACK_SPECS:
            raise ValueError(f"unsupported pack: {pack_key}")

        if profile not in ("single-stream", "high-concurrency"):
            raise ValueError("unknown profile")
        placement = params.get("engram_mode", "tmpfs-mmap")
        if placement not in ("tmpfs-mmap", "ram"):
            raise ValueError("choose tmpfs-mmap OR ram")
        if params.get("engine", "basalt") != "basalt":
            raise ValueError("Basalt only")
        if params.get("ple_io") not in (None, "ram") or (params.get("ple_io") == "ram" and placement != "ram") or (placement == "ram" and "ple_file" in params):
            raise ValueError("--ple-file and --ple-io ram cannot overlap")
        table = params.get("ple_file", "/dev/shm/engram.iq4_nl")
        if not isinstance(table, str) or not table.startswith("/") or "\x00" in table:
            raise ValueError("absolute external table path required")
        slots = 1 if profile == "single-stream" else 10
        plan = {
            "mode": "DRY_RUN_PLAN", "engine": "basalt", "sku": sku,
            "source": "hf_xet", "public": True, "token": False,
            "env": {"HF_HUB_ENABLE_HF_TRANSFER": "0", "HF_HUB_DISABLE_XET": "0",
                    "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1", "HF_XET_CHUNK_CACHE_SIZE_BYTES": "0"},
            "pack": pack_key, "format": "STQ-Trellis v8", "bpw": PACK_SPECS[pack_key],
            "profile": profile, "max_running": slots,
            "engram": {"format": "IQ4_NL", "bytes": 110595290720, "mode": placement,
                       "source": "tmpfs-108GiB" if placement == "tmpfs-mmap" else "regular-file",
                       "requires_external_reader": True},
            "blocked_on": ["verified v8 mixed pack", "external IQ4_NL reader", "target GPU and memory preflight"],
            "cold_start_stages": [
                {"stage": "T1_probe", "cmd": "python3 tools/probe_single.py"},
                {"stage": "T2_binary", "check": "Verify Basalt GPU architecture and driver compatibility"},
                {"stage": "T3_pack", "check": "Validate external table revision, layout and digests"},
                {"stage": "T4_serve", "preview_args": ["--max-running", str(slots), "--kv", "fp8", "--prompt-cache", "16"]
                 + (["--ple-io", "ram"] if placement == "ram" else ["--ple-file", table])},
                {"stage": "T5_warmup", "check": "60s smoke and quality gate before cutover"},
            ],
            "paid_actions_executed": False,
        }
        ctx.state["last_plan"] = plan
        ctx.record_metric("deploy_basalt_pack", pack_key, labels={"sku": sku, "profile": profile})
        ctx.emit("deploy.planned", {"plugin_id": "deploy-basalt", "sku": sku, "pack": pack_key})
        return plan

    def mark_ready(params: dict[str, Any]) -> dict[str, Any]:
        ep = {
            "status": "ready",
            "sku": str(params.get("sku") or "G4"),
            "endpoint_url": str(params.get("endpoint_url") or "http://127.0.0.1:8080"),
            "model_id": "deepseek-v4.1-flash-1214-uncensored",
            "engine": "basalt",
        }
        ctx.state["ready_endpoint"] = ep
        ctx.emit("deploy.ready", ep)
        return ep

    def backend_provider() -> dict[str, Any] | None:
        return ctx.state["ready_endpoint"]

    def render_view() -> dict[str, Any]:
        return {
            "type": "stack",
            "children": [
                {"type": "text", "value": "Basalt sm_120 (Colab G4 96GB + 176GB RAM) 主力部署插件"},
                {
                    "type": "table",
                    "columns": ["STQ v8", "热 bpw", "冷 bpw"],
                    "rows": [[k, v["hot"], v["cold"]] for k, v in PACK_SPECS.items()],
                },
                {"type": "actions", "items": [{"id": "plan_deploy", "label": "生成 Basalt G4 部署计划"}]},
            ],
        }

    ctx.register_action("plan_deploy", plan_deploy)
    ctx.register_action("mark_ready", mark_ready)
    ctx.register_backend(backend_provider)
    ctx.register_view("basalt-panel", render_view)
