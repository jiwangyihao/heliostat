# SPDX-License-Identifier: MPL-2.0
"""Built-in Eval/Telemetry plugin: CU ledger governance + defense/writing quantization gate."""

from __future__ import annotations

from pathlib import Path
from typing import Any
from plugins.eval_telemetry.experts import PROFILES, cas_export
from plugins.eval_telemetry.metrics import MONITOR

from bench.score_defense_writing import DEFAULT_DATASET_PATH, load_dataset
from heliostat.ledger import DEFAULT_LEDGER_PATH, check_pre_admission_budget, load_ledger, summarize_ledger_sanitized


def apply(ctx: Any) -> None:
    ctx.state["events_seen"] = 0

    def _on_any_event(_event: dict[str, Any]) -> None:
        ctx.state["events_seen"] += 1

    ctx.on("auth.cu_refreshed", _on_any_event)
    ctx.on("deploy.planned", _on_any_event)

    def cu_summary(params: dict[str, Any]) -> dict[str, Any]:
        ledger = load_ledger(DEFAULT_LEDGER_PATH)
        out = summarize_ledger_sanitized(ledger)
        if "hard_limit" in params:
            out["budget_guard"] = check_pre_admission_budget(
                hard_limit=params.get("hard_limit"),
                committed=float(params.get("committed", 0.0)),
                reserved=float(params.get("reserved", 0.0)),
                worst_case_new=params.get("worst_case_new"),
            )
        ctx.record_metric("measured_cu_per_h", out["measured_colab_summary"]["aggregate_cu_per_h"])
        return out

    def eval_gate_status(_params: dict[str, Any]) -> dict[str, Any]:
        items, sha256 = load_dataset(DEFAULT_DATASET_PATH)
        return {
            "dataset_file": Path(DEFAULT_DATASET_PATH).name,
            "dataset_sha256": sha256,
            "total_items": len(items),
            "defense_items": sum(1 for v in items.values() if v["domain"] == "defense"),
            "writing_items": sum(1 for v in items.values() if v["domain"] == "writing"),
            "measured_defense_delta": "NA",
            "measured_writing_delta": "NA",
            "require_nonnegative_delta": bool(ctx.config["require_nonnegative_delta"]),
        }

    def render_view() -> dict[str, Any]:
        return {
            "type": "stack",
            "children": [
                {
                    "type": "row",
                    "children": [
                        {"type": "metric", "label": "实测 CU/h", "value": "NA"},
                        {"type": "metric", "label": "防御退化 Δ_sec", "value": "NA"},
                        {"type": "metric", "label": "写作退化 Δ_wrt", "value": "NA"},
                    ],
                },
                {"type": "text", "value": "双域默认均须非负且零硬崩溃；未跑付费实例前全部实测列保持 NA。"},
                {
                    "type": "actions",
                    "items": [
                        {"id": "cu_summary", "label": "刷新 CU 账本"},
                        {"id": "eval_gate_status", "label": "校验 20 题评测集"},
                    ],
                },
            ],
        }

    def expert_delta(params):
        PROFILES.ingest(params["domain"], params["packet"])
        return True

    def expert_profile(params):
        profile = PROFILES.profile(params.get("domain", "all"))
        return cas_export(profile) if params.get("export_cas") is True else profile

    ctx.register_action("sample", MONITOR.receive)
    ctx.register_action("deep_capture", MONITOR.arm)
    ctx.register_action("monitor", MONITOR.snapshot)
    ctx.register_action("expert_delta", expert_delta)
    ctx.register_action("expert_profile", expert_profile)
    ctx.register_action("cu_summary", cu_summary)
    ctx.register_action("eval_gate_status", eval_gate_status)
    ctx.register_view("eval-panel", render_view)