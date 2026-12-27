# SPDX-License-Identifier: MPL-2.0
"""Offline unit tests loading all Phase-1 built-in hot-pluggable plugins through PluginHost."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from host.runtime import PluginHost  # noqa: E402

PLUGINS_DIR = REPO_ROOT / "plugins"


class TestBuiltInPlugins(unittest.TestCase):
    def setUp(self) -> None:
        self.host = PluginHost()
        self.loaded = self.host.load_plugins_from_dir(PLUGINS_DIR)

    def test_all_six_plugins_load_active_with_valid_views(self) -> None:
        ids = {p["id"] for p in self.loaded}
        self.assertEqual(
            ids,
            {"colab-auth", "colab-single-rollover", "deploy-basalt", "deploy-llamacpp", "eval-telemetry", "autotune-experts"},
        )
        for p in self.loaded:
            self.assertEqual(p["status"], "active", p)

        views = self.host.render_views()
        self.assertEqual(len(views), 6)
        for v in views:
            self.assertTrue(v["valid"], f"{v['plugin_id']}/{v['panel_id']}: {v['errors']}")

    def test_single_account_auth_and_cu_refresh(self) -> None:
        r_auth = self.host.invoke_action("colab-auth", "begin_oauth", {"account_hint": "owner-ultra-20x"})
        self.assertTrue(r_auth["ok"], r_auth)
        self.assertEqual(r_auth["result"]["balance_cu_observed"], "NA")
        self.assertEqual(r_auth["result"]["ultra_monthly_grant_cu"], "NA")
        self.assertTrue(r_auth["result"]["single_account_only"])

        r_ref = self.host.invoke_action("colab-auth", "refresh_cu")
        self.assertTrue(r_ref["ok"])
        self.assertTrue(r_ref["result"]["authenticated"])

    def test_rollover_23h_blue_green_state_machine(self) -> None:
        r0 = self.host.invoke_action("colab-single-rollover", "start_session", {"sku": "G4"})
        self.assertTrue(r0["ok"])
        self.assertEqual(r0["result"]["phase"], "blue_serving")

        # Reach 23.1h -> prewarming_green
        r1 = self.host.invoke_action("colab-single-rollover", "tick_rollover", {"uptime_hours": 23.1})
        self.assertEqual(r1["result"]["phase"], "prewarming_green")
        self.assertTrue(any("colab new" in c for c in r1["result"]["suggested_commands_dry_run"]))

        # 3 consecutive health passes + 1 in-flight SSE -> cutover to green, draining blue
        r2 = self.host.invoke_action(
            "colab-single-rollover",
            "tick_rollover",
            {"uptime_hours": 23.2, "green_health_passes": 3, "inflight_sse": 1},
        )
        self.assertEqual(r2["result"]["phase"], "draining_blue")
        self.assertEqual(r2["result"]["active_slot"], "green")

        # SSE drained to 0 -> rollover completed & stop old blue
        r3 = self.host.invoke_action(
            "colab-single-rollover",
            "tick_rollover",
            {"uptime_hours": 23.25, "green_health_passes": 3, "inflight_sse": 0},
        )
        self.assertEqual(r3["result"]["rollovers_completed"], 1)
        self.assertTrue(any("colab stop" in c for c in r3["result"]["suggested_commands_dry_run"]))

    def test_deploy_basalt_and_llamacpp_dry_run_plans(self) -> None:
        r_b = self.host.invoke_action("deploy-basalt", "plan_deploy", {"sku": "G4", "pack": "stq-1.75bpw", "profile": "single-stream"})
        self.assertTrue(r_b["ok"], r_b)
        self.assertFalse(r_b["result"]["paid_actions_executed"])
        self.assertEqual(len(r_b["result"]["cold_start_stages"]), 5)

        r_l = self.host.invoke_action("deploy-llamacpp", "plan_deploy", {"sku": "A100", "engine": "llama"})
        self.assertTrue(r_l["ok"], r_l)
        self.assertEqual(r_l["result"]["mode"], "OFFLINE_PREVIEW_ONLY")
        self.assertFalse(r_l["result"]["paid_actions_executed"])

    def test_eval_telemetry_and_hot_reload(self) -> None:
        r_cu = self.host.invoke_action(
            "eval-telemetry",
            "cu_summary",
            {"hard_limit": 100.0, "committed": 50.0, "reserved": 20.0, "worst_case_new": 40.0},
        )
        self.assertTrue(r_cu["ok"], r_cu)
        self.assertEqual(r_cu["result"]["measured_colab_summary"]["aggregate_cu_per_h"], "NA")
        self.assertEqual(r_cu["result"]["budget_guard"]["decision"], "block")

        r_ev = self.host.invoke_action("eval-telemetry", "eval_gate_status")
        self.assertTrue(r_ev["ok"], r_ev)
        self.assertEqual(r_ev["result"]["total_items"], 20)
        self.assertEqual(r_ev["result"]["measured_defense_delta"], "NA")

        # Hot reload every built-in plugin cleanly
        for pid in ("colab-auth", "colab-single-rollover", "deploy-basalt", "deploy-llamacpp", "eval-telemetry", "autotune-experts"):
            reloaded = self.host.reload_plugin(pid)
            self.assertEqual(reloaded["status"], "active", pid)


if __name__ == "__main__":
    unittest.main()
