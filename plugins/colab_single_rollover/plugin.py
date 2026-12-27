# SPDX-License-Identifier: MPL-2.0
"""Built-in Scheduler plugin: single-account 23h blue-green pre-warmed rollover state machine."""

from __future__ import annotations

import math
from typing import Any


def apply(ctx: Any) -> None:
    ctx.state.update({
        "phase": "idle",
        "active_slot": None,
        "sku": "G4",
        "uptime_hours": 0.0,
        "green_health_passes": 0,
        "inflight_sse": 0,
        "rollovers_completed": 0,
        "endpoint_url": None,
    })

    def start_session(params: dict[str, Any]) -> dict[str, Any]:
        sku = str(params.get("sku") or "G4")
        endpoint = str(params.get("endpoint_url") or "http://127.0.0.1:8080")
        ctx.state.update({
            "phase": "blue_serving",
            "active_slot": "blue",
            "sku": sku,
            "uptime_hours": float(params.get("uptime_hours", 0.0)),
            "green_health_passes": 0,
            "inflight_sse": 0,
            "endpoint_url": endpoint,
        })
        ctx.record_metric("rollover_phase", ctx.state["phase"])
        ctx.emit("scheduler.session_started", {"slot": "blue", "sku": sku})
        return dict(ctx.state)

    def tick_rollover(params: dict[str, Any]) -> dict[str, Any]:
        uptime = float(params.get("uptime_hours", ctx.state["uptime_hours"]))
        green_passes = int(params.get("green_health_passes", ctx.state["green_health_passes"]))
        inflight = int(params.get("inflight_sse", ctx.state["inflight_sse"]))
        drain_elapsed = float(params.get("drain_elapsed_sec", 0.0))

        if not all(math.isfinite(v) and v >= 0 for v in (uptime, drain_elapsed, inflight, green_passes)):
            raise ValueError("invalid rollover counters")
        ctx.state["uptime_hours"] = uptime
        ctx.state["green_health_passes"] = green_passes
        ctx.state["inflight_sse"] = inflight

        prewarm_h = float(ctx.config["prewarm_at_hours"])
        need_passes = max(3, int(ctx.config["required_health_passes"]))
        drain_limit = int(ctx.config["drain_timeout_sec"])

        next_commands: list[str] = []
        if ctx.state["phase"] == "idle":
            ctx.state["phase"] = "blue_serving"
            ctx.state["active_slot"] = "blue"
            ctx.state["endpoint_url"] = "http://127.0.0.1:8080"

        if ctx.state["phase"] == "blue_serving" and uptime >= prewarm_h:
            ctx.state["phase"] = "prewarming_green"
            next_commands.append(f"colab new -s green-{ctx.state['sku'].lower()} --gpu {ctx.state['sku']}")
            ctx.emit("scheduler.prewarm_triggered", {"uptime_hours": uptime, "sku": ctx.state["sku"]})

        elif ctx.state["phase"] == "prewarming_green" and green_passes >= need_passes:
            ctx.state["phase"] = "draining_blue"
            ctx.state["active_slot"] = "green"
            ctx.state["endpoint_url"] = "http://127.0.0.1:8081"
            ctx.emit("scheduler.traffic_cutover", {"new_active": "green", "health_passes": green_passes})

        elif ctx.state["phase"] == "draining_blue" and (inflight == 0 or drain_elapsed >= drain_limit):
            ctx.state["phase"] = "blue_serving"
            ctx.state["active_slot"] = "blue"
            ctx.state["uptime_hours"] = 0.0
            ctx.state["green_health_passes"] = 0
            ctx.state["inflight_sse"] = 0
            ctx.state["rollovers_completed"] += 1
            next_commands.append(f"colab stop -s blue-retired-{ctx.state['rollovers_completed']}")
            ctx.emit("scheduler.rollover_completed", {"count": ctx.state["rollovers_completed"]})

        ctx.record_metric("rollover_phase", ctx.state["phase"])
        return {
            "phase": ctx.state["phase"],
            "active_slot": ctx.state["active_slot"],
            "uptime_hours": ctx.state["uptime_hours"],
            "rollovers_completed": ctx.state["rollovers_completed"],
            "green_health_passes": ctx.state["green_health_passes"],
            "suggested_commands_dry_run": next_commands,
        }

    def reset(_params: dict[str, Any]) -> dict[str, Any]:
        ctx.state.update({
            "phase": "idle",
            "active_slot": None,
            "uptime_hours": 0.0,
            "green_health_passes": 0,
            "inflight_sse": 0,
            "endpoint_url": None,
        })
        return {"phase": "idle"}

    def backend_provider() -> dict[str, Any] | None:
        if not ctx.state["active_slot"]:
            return None
        return {
            "status": "ready",
            "sku": ctx.state["sku"],
            "active_slot": ctx.state["active_slot"],
            "endpoint_url": ctx.state["endpoint_url"],
            "model_id": "deepseek-v4.1-flash-1214-uncensored",
        }

    def render_view() -> dict[str, Any]:
        pct = min(100, int(round((ctx.state["uptime_hours"] / 24.0) * 100)))
        return {
            "type": "stack",
            "children": [
                {"type": "badge", "label": f"状态: {ctx.state['phase']}", "tone": "ok" if ctx.state["active_slot"] else "muted"},
                {"type": "progress", "label": "24h 会话窗口进度（23h 自动预热）", "percent": pct, "detail": f"{ctx.state['uptime_hours']:.1f}h / 24.0h"},
                {"type": "text", "value": f"健康检查 {ctx.state['green_health_passes']} · 旧节点在途 {ctx.state['inflight_sse']}"},
                {"type": "metric", "label": "已完成离线换代", "value": ctx.state["rollovers_completed"], "unit": "次"},
            ],
        }

    ctx.register_action("start_session", start_session)
    ctx.register_action("tick_rollover", tick_rollover)
    ctx.register_action("reset", reset)
    ctx.register_backend(backend_provider)
    ctx.register_view("rollover-panel", render_view)
