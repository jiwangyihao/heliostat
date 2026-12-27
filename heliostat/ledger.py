# SPDX-License-Identifier: MPL-2.0
"""Immutable CU & cost ledger calculations for Heliostat.

Strict provenance separation:
- External public SKU samples NEVER enter measured rates or measured hours.
- Zero, missing, or non-positive rates/hours yield "NA" rather than fabricated figures.
- Staged CU deduction deducts actual non-serving stage CU first before dividing by
  steady-state burn rate, avoiding double-counting non-serving time.
- Pre-admission budget guard checks (committed + reserved + worst_case_new) against
  hard_limit and refuses unbounded (None/negative) worst-case estimates.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

DEFAULT_LEDGER_PATH = Path(__file__).resolve().parents[1] / "examples" / "ledger.json"


def load_ledger(path: Path = DEFAULT_LEDGER_PATH) -> dict[str, Any]:
    """Load machine-readable CU ledger JSON without mutating it."""
    return json.loads(path.read_text(encoding="utf-8"))


def compute_measured_rate(runs: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute aggregate empirical CU/h and window min/max from settled runs only.

    Ignores runs missing valid positive billed_hours or numeric net_cu_burned.
    Returns "NA" if no valid settled windows exist.
    """
    valid_windows: list[tuple[float, float, float]] = []
    for run in runs:
        hours = run.get("billed_hours")
        net_cu = run.get("net_cu_burned")
        if (
            isinstance(hours, (int, float))
            and not isinstance(hours, bool)
            and hours > 0
            and isinstance(net_cu, (int, float))
            and not isinstance(net_cu, bool)
            and net_cu >= 0
        ):
            valid_windows.append((float(net_cu), float(hours), float(net_cu) / float(hours)))

    if not valid_windows:
        return {
            "window_count": 0,
            "aggregate_cu_per_h": "NA",
            "min_window_cu_per_h": "NA",
            "max_window_cu_per_h": "NA",
            "total_net_cu": 0.0,
            "total_billed_hours": 0.0,
        }

    total_cu = sum(w[0] for w in valid_windows)
    total_h = sum(w[1] for w in valid_windows)
    rates = [w[2] for w in valid_windows]
    return {
        "window_count": len(valid_windows),
        "aggregate_cu_per_h": round(total_cu / total_h, 6),
        "min_window_cu_per_h": round(min(rates), 6),
        "max_window_cu_per_h": round(max(rates), 6),
        "total_net_cu": round(total_cu, 6),
        "total_billed_hours": round(total_h, 6),
    }


def estimate_effective_hours(
    *,
    balance_cu: float | None,
    reserve_cu: float = 0.0,
    steady_rate_cu_per_h: float | None,
    non_serving_hours_total: float = 0.0,
    non_serving_cu_total: float | None = None,
) -> dict[str, Any]:
    """Compute gross and net effective serving hours under explicit rate assumptions.

    Rules:
    - If balance_cu is None or < 0, or reserve_cu < 0, or steady_rate_cu_per_h is None / <= 0:
      returns "NA" for gross and effective hours.
    - If `non_serving_cu_total` is provided (staged rates differ across startup/idle/steady):
      deducts actual non-serving CU from usable CU FIRST, then divides by steady rate
      (does NOT additionally subtract `non_serving_hours_total` to avoid double-counting!).
    - Otherwise (uniform rate across session): computes gross H = usable_cu / r,
      then effective = max(0, H - non_serving_hours_total).
    """
    if (
        balance_cu is None
        or steady_rate_cu_per_h is None
        or balance_cu < 0
        or reserve_cu < 0
        or steady_rate_cu_per_h <= 0
        or non_serving_hours_total < 0
        or (non_serving_cu_total is not None and non_serving_cu_total < 0)
    ):
        return {
            "provenance": "理论估算/算术换算-非SLA",
            "usable_cu": "NA",
            "gross_hours": "NA",
            "effective_hours": "NA",
            "deduction_mode": "invalid_or_missing_input",
        }

    usable_cu = max(0.0, float(balance_cu) - float(reserve_cu))
    gross_h = usable_cu / float(steady_rate_cu_per_h)

    if non_serving_cu_total is not None:
        serving_cu = max(0.0, usable_cu - float(non_serving_cu_total))
        effective_h = serving_cu / float(steady_rate_cu_per_h)
        mode = "staged_cu_deduction_no_time_double_count"
    else:
        effective_h = max(0.0, gross_h - float(non_serving_hours_total))
        mode = "uniform_rate_non_serving_hours_deduction"

    return {
        "provenance": "理论估算/算术换算-非SLA",
        "usable_cu": round(usable_cu, 6),
        "gross_hours": round(gross_h, 6),
        "effective_hours": round(effective_h, 6),
        "deduction_mode": mode,
    }


def check_pre_admission_budget(
    *,
    hard_limit: float | None,
    committed: float,
    reserved: float,
    worst_case_new: float | None,
    soft_warn_ratios: tuple[float, ...] = (0.70, 0.85),
) -> dict[str, Any]:
    """Pre-admission hard budget guard: committed + reserved + worst_case_new <= hard_limit.

    Refuses launch when hard_limit <= 0, any input is negative, or worst_case_new is unbounded (None).
    """
    if hard_limit is None or hard_limit <= 0:
        return {
            "decision": "block",
            "reason": "invalid_or_nonpositive_hard_limit",
            "projected_total": "NA",
            "utilization_ratio": "NA",
        }
    if worst_case_new is None:
        return {
            "decision": "block",
            "reason": "unbounded_worst_case_cost_refused",
            "projected_total": "NA",
            "utilization_ratio": "NA",
        }
    if committed < 0 or reserved < 0 or worst_case_new < 0:
        return {
            "decision": "block",
            "reason": "negative_cost_component",
            "projected_total": "NA",
            "utilization_ratio": "NA",
        }

    projected = float(committed) + float(reserved) + float(worst_case_new)
    ratio = projected / float(hard_limit)

    if projected > float(hard_limit):
        return {
            "decision": "block",
            "reason": "projected_exceeds_hard_limit",
            "projected_total": round(projected, 6),
            "utilization_ratio": round(ratio, 6),
        }

    triggered_warns = [r for r in sorted(soft_warn_ratios) if ratio >= r]
    if triggered_warns:
        return {
            "decision": "warn",
            "reason": f"soft_threshold_reached_{triggered_warns[-1]:.2f}",
            "projected_total": round(projected, 6),
            "utilization_ratio": round(ratio, 6),
            "triggered_thresholds": triggered_warns,
        }

    return {
        "decision": "allow",
        "reason": "within_budget",
        "projected_total": round(projected, 6),
        "utilization_ratio": round(ratio, 6),
    }


def summarize_ledger_sanitized(ledger: dict[str, Any]) -> dict[str, Any]:
    """Produce whitelisted sanitized ledger summary keeping external samples isolated from measured runs."""
    measured = compute_measured_rate(ledger.get("measured_colab_runs", []))
    acct = ledger.get("personal_colab_account", {})
    arith = ledger.get("arithmetic_breakeven_reference_not_rates", {})
    return {
        "schema_version": "heliostat-ledger-summary-v1",
        "compliance_policy": ledger.get("compliance_policy", {}),
        "personal_panel_observed": {
            "provenance": acct.get("provenance", "NA"),
            "balance_cu_observed": acct.get("balance_cu_observed", "NA"),
            "balance_is_monthly_grant": acct.get("balance_is_monthly_grant", False),
            "balance_is_measured_card_rate": acct.get("balance_is_measured_card_rate", False),
            "visible_runtime_menu": acct.get("visible_runtime_menu", {}),
        },
        "arithmetic_thresholds_not_rates": {
            "provenance": arith.get("provenance", "算术门槛-非实测卡价"),
            "single_2500_for_200h_cu_per_h": arith.get("single_balance_2500_for_200h_max_cu_per_h", "NA"),
            "single_2500_for_720h_cu_per_h": arith.get("single_balance_2500_for_720h_max_cu_per_h", "NA"),
            "ref_10000_for_720h_cu_per_h": arith.get("owner_4x2500_10000_cu_for_720h_max_cu_per_h", "NA"),
        },
        "external_sku_sample_count_not_measured": len(ledger.get("external_colab_sku_references_not_measured", [])),
        "measured_colab_summary": measured,
        "cloud_24x7_quote_count": len(ledger.get("cloud_24x7_single_card_quotes", [])),
    }
