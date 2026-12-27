# SPDX-License-Identifier: MPL-2.0
"""Built-in Auth plugin: single-account Google login & official Colab runtime connector."""

from __future__ import annotations

import hashlib
from threading import RLock
from pathlib import Path
from typing import Any

from heliostat.ledger import DEFAULT_LEDGER_PATH, load_ledger


def apply(ctx: Any) -> None:
    ctx.state["authenticated"] = False
    ctx.state["account_alias"] = None
    ctx.state["account_key"] = None
    ctx.state["cu_balance_observed"] = "NA"
    ctx.state["ultra_monthly_grant"] = "NA"
    ctx.state["visible_gpus"] = ["G4", "H100", "A100", "L4", "T4"]

    def _load_snapshot() -> dict[str, Any]:
        if Path(DEFAULT_LEDGER_PATH).is_file():
            ledger = load_ledger(DEFAULT_LEDGER_PATH)
            acct = ledger.get("personal_colab_account", {})
            ctx.state["cu_balance_observed"] = acct.get("balance_cu_observed", "NA")
            ctx.state["ultra_monthly_grant"] = acct.get("public_us_plan_monthly_cu_reference", {}).get("value", "NA")
            ctx.state["visible_gpus"] = acct.get("visible_runtime_menu", {}).get("gpu", ["G4", "H100", "A100", "L4", "T4"])
        return {
            "balance_cu_observed": ctx.state["cu_balance_observed"],
            "ultra_monthly_grant_cu": ctx.state["ultra_monthly_grant"],
            "visible_gpus": ctx.state["visible_gpus"],
            "single_account_only": True, "offline_simulation": True,
            "runtime_authorized": False, "source": "ledger_snapshot",
        }

    lock = RLock()

    def serialized(handler):
        def invoke(params):
            with lock:
                return handler(params)
        return invoke

    @serialized
    def begin_oauth(params: dict[str, Any]) -> dict[str, Any]:
        if not ctx.config.get("single_account_only", True):
            raise ValueError("colab-auth enforces single-account mode")
        key = hashlib.sha256(str(params.get("account_hint") or "personal").encode()).digest()
        if ctx.state["account_key"] not in (None, key):
            raise ValueError("disconnect before changing account")
        snap = _load_snapshot()
        alias = "personal-•••"
        ctx.state.update(authenticated=True, account_key=key, account_alias=alias)
        ctx.record_metric("colab_cu_balance", snap["balance_cu_observed"], labels={"account": alias})
        ctx.emit("auth.connected", {"account_alias": alias, "balance_cu": snap["balance_cu_observed"]})
        return {
            "status": "simulated_single_account",
            "account_alias": alias,
            "oauth_flow": "google_oidc_pkce_plus_official_colab_cli",
            "cli_check_cmd": f"{ctx.config['cli_binary']} usage",
            **snap,
        }

    def refresh_cu(_params: dict[str, Any]) -> dict[str, Any]:
        snap = _load_snapshot()
        ctx.record_metric("colab_cu_balance", snap["balance_cu_observed"])
        ctx.emit("auth.cu_refreshed", snap)
        return {"authenticated": ctx.state["authenticated"], **snap}

    @serialized
    def revoke(_params: dict[str, Any]) -> dict[str, Any]:
        prev = ctx.state["account_alias"]
        ctx.state["authenticated"] = False
        ctx.state["account_alias"] = None
        ctx.state["account_key"] = None
        ctx.emit("auth.revoked", {"previous_account": prev})
        return {"status": "disconnected", "authenticated": False}

    def render_view() -> dict[str, Any]:
        auth_ok = ctx.state["authenticated"]
        return {
            "type": "stack",
            "children": [
                {
                    "type": "badge",
                    "label": f"离线模拟登录: {ctx.state['account_alias']}" if auth_ok else "未登录（单账号模式）",
                    "tone": "ok" if auth_ok else "muted",
                },
                {
                    "type": "row",
                    "children": [
                        {"type": "metric", "label": "账本快照余额", "value": ctx.state["cu_balance_observed"], "unit": "CU"},
                        {"type": "metric", "label": "Ultra 20X 官方月赠", "value": ctx.state["ultra_monthly_grant"], "unit": "CU/月"},
                    ],
                },
                {
                    "type": "actions",
                    "items": [
                        {"id": "begin_oauth", "label": "Google 单账号登录"},
                        {"id": "refresh_cu", "label": "刷新 CU"},
                    ],
                },
            ],
        }

    _load_snapshot()
    ctx.register_action("begin_oauth", begin_oauth)
    ctx.register_action("refresh_cu", refresh_cu)
    ctx.register_action("revoke", revoke)
    ctx.register_view("auth-panel", render_view)


def dispose(ctx: Any) -> None:
    ctx.state["authenticated"] = False
