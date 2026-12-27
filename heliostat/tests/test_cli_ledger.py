# SPDX-License-Identifier: MPL-2.0
"""Offline unit tests for heliostat.ledger and heliostat.cli.

PROVENANCE: SYNTHETIC_CI_NOT_GPU_MEASURED.
Verifies arithmetic edge cases (zero, missing, negative, staged CU deduction,
unbounded worst-case cost rejection), provenance isolation, and CLI/Skill contract.
"""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from heliostat import ledger as lg  # noqa: E402
from heliostat.cli import CLI_SKILL_CONTRACT  # noqa: E402


class TestLedgerAndCLI(unittest.TestCase):
    def test_measured_rate_empty_zero_and_valid(self) -> None:
        empty = lg.compute_measured_rate([])
        self.assertEqual(empty["aggregate_cu_per_h"], "NA")
        self.assertEqual(empty["window_count"], 0)

        # Invalid/zero-hour windows must be excluded -> NA
        invalid = lg.compute_measured_rate([
            {"billed_hours": 0, "net_cu_burned": 5.0},
            {"billed_hours": None, "net_cu_burned": 5.0},
            {"billed_hours": 2.0, "net_cu_burned": None},
        ])
        self.assertEqual(invalid["aggregate_cu_per_h"], "NA")

        # Valid settled windows
        valid = lg.compute_measured_rate([
            {"billed_hours": 2.0, "net_cu_burned": 20.0},
            {"billed_hours": 3.0, "net_cu_burned": 36.0},
        ])
        self.assertEqual(valid["window_count"], 2)
        self.assertAlmostEqual(valid["aggregate_cu_per_h"], 56.0 / 5.0, places=5)
        self.assertEqual(valid["min_window_cu_per_h"], 10.0)
        self.assertEqual(valid["max_window_cu_per_h"], 12.0)

    def test_effective_hours_zero_missing_and_staged_no_double_count(self) -> None:
        # Missing or zero rate -> NA
        self.assertEqual(
            lg.estimate_effective_hours(balance_cu=2500, steady_rate_cu_per_h=0)["effective_hours"],
            "NA",
        )
        self.assertEqual(
            lg.estimate_effective_hours(balance_cu=None, steady_rate_cu_per_h=10.0)["effective_hours"],
            "NA",
        )

        # Uniform rate deduction
        uni = lg.estimate_effective_hours(
            balance_cu=2500,
            reserve_cu=100,
            steady_rate_cu_per_h=10.0,
            non_serving_hours_total=15.0,
        )
        self.assertEqual(uni["gross_hours"], 240.0)
        self.assertEqual(uni["effective_hours"], 225.0)
        self.assertEqual(uni["deduction_mode"], "uniform_rate_non_serving_hours_deduction")

        # Staged CU deduction: deduct non_serving_cu FIRST, do NOT also subtract non_serving_hours!
        staged = lg.estimate_effective_hours(
            balance_cu=2500,
            reserve_cu=100,
            steady_rate_cu_per_h=10.0,
            non_serving_hours_total=15.0,
            non_serving_cu_total=80.0,
        )
        self.assertEqual(staged["effective_hours"], 232.0)
        self.assertEqual(staged["deduction_mode"], "staged_cu_deduction_no_time_double_count")

    def test_pre_admission_budget_guard(self) -> None:
        # Unbounded worst_case_new must be refused
        unbounded = lg.check_pre_admission_budget(
            hard_limit=100.0, committed=10.0, reserved=5.0, worst_case_new=None
        )
        self.assertEqual(unbounded["decision"], "block")
        self.assertEqual(unbounded["reason"], "unbounded_worst_case_cost_refused")

        # Exceeds hard limit -> block BEFORE billing hits 100%
        over = lg.check_pre_admission_budget(
            hard_limit=100.0, committed=60.0, reserved=25.0, worst_case_new=20.0
        )
        self.assertEqual(over["decision"], "block")
        self.assertEqual(over["reason"], "projected_exceeds_hard_limit")

        # Soft warn at 85%
        warn = lg.check_pre_admission_budget(
            hard_limit=100.0, committed=50.0, reserved=20.0, worst_case_new=18.0
        )
        self.assertEqual(warn["decision"], "warn")
        self.assertIn(0.85, warn["triggered_thresholds"])

        # Clean allow
        ok = lg.check_pre_admission_budget(
            hard_limit=100.0, committed=10.0, reserved=5.0, worst_case_new=20.0
        )
        self.assertEqual(ok["decision"], "allow")

    def test_cli_readonly_commands_and_guard_codes(self) -> None:
        def _run(*args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, "-m", "heliostat", *args],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                check=False,
            )

        # doctor
        r_doc = _run("doctor", "--skip-probe")
        self.assertEqual(r_doc.returncode, 0, r_doc.stderr)
        doc_json = json.loads(r_doc.stdout)
        self.assertTrue(doc_json["workspace_assets_ok"])
        self.assertFalse(doc_json["paid_actions_executed"])

        # plan on G4-like external envelope (95 GiB VRAM, 176.9 GiB RAM) vs A100-40G (39.5, 83.5)
        r_g4 = _run("plan", "--variant", "gsq-iq1_s", "--vram-gib", "95", "--ram-gib", "176.9")
        self.assertEqual(r_g4.returncode, 0, r_g4.stderr)
        self.assertEqual(
            json.loads(r_g4.stdout)["capacity_estimate"]["feasibility"],
            "candidate_full_engram_dram_resident",
        )

        r_a40 = _run("plan", "--variant", "gsq-iq1_s", "--vram-gib", "39.5", "--ram-gib", "83.5")
        self.assertEqual(r_a40.returncode, 1)
        self.assertEqual(
            json.loads(r_a40.stdout)["capacity_estimate"]["feasibility"],
            "insufficient_host_ram_blocked",
        )

        # ledger isolates external samples from measured runs (which remain NA)
        r_led = _run("ledger", "--hard-limit", "100", "--committed", "80", "--reserved", "15", "--worst-case-new", "10")
        self.assertEqual(r_led.returncode, 1)
        led_json = json.loads(r_led.stdout)
        self.assertEqual(led_json["measured_colab_summary"]["aggregate_cu_per_h"], "NA")
        self.assertEqual(led_json["budget_guard"]["decision"], "block")

        # contract matches SKILL.md expectations
        r_con = _run("contract")
        self.assertEqual(r_con.returncode, 0)
        contract = json.loads(r_con.stdout)
        self.assertEqual(contract, CLI_SKILL_CONTRACT)
        skill = (REPO_ROOT / "skill/SKILL.md").read_text(encoding="utf-8")
        self.assertIn("name: heliostat\n", skill)
        self.assertIn(f"v{contract['version']}", skill)

        # mutating/paid stages must exit 3 (explicit authorization required)
        for stage in ("fetch", "verify", "warm", "bench", "stop"):
            r_st = _run(stage)
            self.assertEqual(r_st.returncode, 3, stage)
            self.assertFalse(json.loads(r_st.stdout)["paid_actions_executed"])


if __name__ == "__main__":
    unittest.main()
