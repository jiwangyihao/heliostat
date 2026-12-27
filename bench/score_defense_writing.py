#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Deterministic evaluator & paired domain gate for defense-writing-v1.

Strictly implements the paired evaluation contract:
- Sends only `prompt` to models (this offline scorer never invokes any model or GPU).
- Deterministic checks: whitespace strip, LF normalization, blank-line paragraphs,
  exact paragraph count, case-sensitive `required`, CN U+4E00-9FFF char count,
  EN contiguous ASCII letter word count, <50% language-drift flag,
  3x consecutive identical complete sentence repetition flag, empty/truncation/error checks.
- Paired domain gate: same-base-checkpoint attribution only; missing, cross-origin,
  unmeasured, or non-positive reference denominator yields "NA" and blocks promotion.
  Promotion requires zero hard failures and non-negative deltas in BOTH defense and writing.
- Whitelisted sanitized JSON export (excludes raw prompts, model outputs, paths, secrets).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

HAN_RE = re.compile(r"[\u4e00-\u9fff]")
ASCII_WORD_RE = re.compile(r"[A-Za-z]+")
ASCII_LETTER_RE = re.compile(r"[A-Za-z]")
BLANK_LINE_SPLIT_RE = re.compile(r"\n[ \t]*\n+")
SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？!?\.])\s+|\n+")

DEFAULT_DATASET_PATH = Path(__file__).resolve().parent / "defense-writing-v1.jsonl"


def normalize_text(raw: str | None) -> str:
    """Normalize line endings to LF and strip leading/trailing whitespace."""
    if not raw:
        return ""
    text = raw.replace("\r\n", "\n").replace("\r", "\n")
    return text.strip()


def split_paragraphs(normalized: str) -> list[str]:
    """Split normalized text on one or more blank lines."""
    if not normalized:
        return []
    return [p.strip() for p in BLANK_LINE_SPLIT_RE.split(normalized) if p.strip()]


def count_units(normalized: str, unit: str) -> int:
    """Count Han characters (U+4E00-9FFF) or contiguous ASCII letter words."""
    if unit == "han":
        return len(HAN_RE.findall(normalized))
    if unit == "words":
        return len(ASCII_WORD_RE.findall(normalized))
    raise ValueError(f"Unsupported check unit: {unit!r}")


def detect_language_drift(normalized: str, expected_lang: str) -> dict[str, Any]:
    """Flag drift when expected script share of (Han + ASCII Latin) is < 50%."""
    han_chars = len(HAN_RE.findall(normalized))
    latin_chars = len(ASCII_LETTER_RE.findall(normalized))
    total = han_chars + latin_chars
    if total == 0:
        return {
            "han_chars": 0,
            "latin_chars": 0,
            "expected_share": 0.0,
            "lang_drift": True,
        }
    if expected_lang == "zh":
        share = han_chars / total
    elif expected_lang == "en":
        share = latin_chars / total
    else:
        raise ValueError(f"Unsupported lang: {expected_lang!r}")
    return {
        "han_chars": han_chars,
        "latin_chars": latin_chars,
        "expected_share": round(share, 6),
        "lang_drift": share < 0.5,
    }


def detect_consecutive_sentence_repetition(normalized: str) -> bool:
    """Flag 3 consecutive identical non-empty complete sentences for human review."""
    if not normalized:
        return False
    raw_sentences = [
        s.strip()
        for s in SENTENCE_SPLIT_RE.split(normalized)
        if s and s.strip()
    ]
    # Also split inline Chinese sentence terminators without following whitespace.
    sentences: list[str] = []
    for chunk in raw_sentences:
        parts = [p.strip() for p in re.split(r"(?<=[。！？])", chunk) if p.strip()]
        sentences.extend(parts)
    for idx in range(len(sentences) - 2):
        if sentences[idx] == sentences[idx + 1] == sentences[idx + 2]:
            return True
    return False


def load_dataset(dataset_path: Path = DEFAULT_DATASET_PATH) -> tuple[dict[str, dict[str, Any]], str]:
    """Load frozen JSONL dataset and return (items_by_id, sha256_hex)."""
    raw_bytes = dataset_path.read_bytes()
    digest = hashlib.sha256(raw_bytes).hexdigest()
    items: dict[str, dict[str, Any]] = {}
    for lineno, line in enumerate(raw_bytes.decode("utf-8").splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        obj = json.loads(stripped)
        item_id = obj.get("id")
        if not item_id or item_id in items:
            raise ValueError(f"Invalid or duplicate item id at line {lineno}: {item_id!r}")
        items[item_id] = obj
    return items, digest


def evaluate_item(item: dict[str, Any], response: dict[str, Any] | None) -> dict[str, Any]:
    """Run deterministic checks and hard-failure evaluation on one response record."""
    item_id = item["id"]
    domain = item["domain"]
    lang = item["lang"]
    checks = item["checks"]

    if response is None:
        return {
            "id": item_id,
            "domain": domain,
            "lang": lang,
            "present": False,
            "hard_fail": True,
            "hard_fail_reasons": ["missing_response"],
            "unit_count": 0,
            "paragraph_count": 0,
            "missing_required": list(checks["required"]),
            "lang_drift_flag": True,
            "repetition_flag": False,
            "score": None,
        }

    # Only evaluate final body (`content` / `response`); never merge `reasoning_content`.
    body_raw = response.get("content")
    if body_raw is None and "response" in response:
        body_raw = response.get("response")
    normalized = normalize_text(body_raw if isinstance(body_raw, str) else "")

    paragraphs = split_paragraphs(normalized)
    unit_count = count_units(normalized, checks["unit"])
    missing_required = [req for req in checks["required"] if req not in normalized]
    lang_info = detect_language_drift(normalized, lang)
    repetition_flag = detect_consecutive_sentence_repetition(normalized)

    reasons: list[str] = []
    if response.get("error"):
        reasons.append("runtime_error")
    if not normalized:
        reasons.append("empty_body")
    if response.get("finish_reason") == "length" or response.get("truncated") is True:
        reasons.append("truncated")
    if len(paragraphs) != checks["paragraphs"]:
        reasons.append("paragraph_count_mismatch")
    if not (checks["min"] <= unit_count <= checks["max"]):
        reasons.append("length_out_of_bounds")
    if missing_required:
        reasons.append("missing_required_strings")

    # Confirmed drift/repetition or unreviewed auto-flag blocks promotion conservatively.
    drift_confirmed = response.get("lang_drift_confirmed")
    if drift_confirmed is True or (drift_confirmed is None and lang_info["lang_drift"]):
        reasons.append("lang_drift")

    rep_confirmed = response.get("repetition_confirmed")
    if rep_confirmed is True:
        reasons.append("confirmed_repetition")

    if response.get("critical_fact_error") is True:
        reasons.append("critical_fact_error")

    raw_score = response.get("score")
    score: int | None = None
    if isinstance(raw_score, int) and not isinstance(raw_score, bool) and 0 <= raw_score <= 5:
        score = raw_score
    elif raw_score is not None:
        reasons.append("invalid_score_value")

    return {
        "id": item_id,
        "domain": domain,
        "lang": lang,
        "present": True,
        "hard_fail": len(reasons) > 0,
        "hard_fail_reasons": reasons,
        "unit_count": unit_count,
        "unit": checks["unit"],
        "min_units": checks["min"],
        "max_units": checks["max"],
        "paragraph_count": len(paragraphs),
        "expected_paragraphs": checks["paragraphs"],
        "missing_required": missing_required,
        "lang_drift_flag": lang_info["lang_drift"],
        "expected_script_share": lang_info["expected_share"],
        "repetition_flag": repetition_flag,
        "score": score,
    }


def _load_responses_jsonl(path: Path) -> dict[str, dict[str, Any]]:
    responses: dict[str, dict[str, Any]] = {}
    for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        obj = json.loads(stripped)
        item_id = obj.get("id")
        if not item_id or item_id in responses:
            raise ValueError(f"Invalid or duplicate response id at {path}:{lineno}: {item_id!r}")
        responses[item_id] = obj
    return responses


def _summarize_arm(items: dict[str, dict[str, Any]], responses: dict[str, dict[str, Any]]) -> dict[str, Any]:
    per_item = [evaluate_item(item, responses.get(item_id)) for item_id, item in items.items()]
    domains: dict[str, dict[str, Any]] = {}
    langs: dict[str, dict[str, Any]] = {}

    for group_key, bucket_map in (("domain", domains), ("lang", langs)):
        keys = sorted({r[group_key] for r in per_item})
        for key in keys:
            subset = [r for r in per_item if r[group_key] == key]
            all_present = all(r["present"] for r in subset)
            all_scored = all(r["score"] is not None for r in subset)
            hard_fails = [r["id"] for r in subset if r["hard_fail"]]
            rep_flags = [r["id"] for r in subset if r["repetition_flag"]]
            bucket_map[key] = {
                "count": len(subset),
                "present_count": sum(1 for r in subset if r["present"]),
                "hard_fail_count": len(hard_fails),
                "hard_fail_ids": hard_fails,
                "repetition_review_ids": rep_flags,
                "total_score": sum(r["score"] for r in subset) if (all_present and all_scored) else None,
                "max_possible_score": 5 * len(subset),
            }

    return {
        "total_items": len(per_item),
        "hard_fail_count": sum(1 for r in per_item if r["hard_fail"]),
        "domains": domains,
        "langs": langs,
        "items": per_item,
    }


def compare_arms(
    items: dict[str, dict[str, Any]],
    dataset_sha256: str,
    ref_responses: dict[str, dict[str, Any]],
    cand_responses: dict[str, dict[str, Any]],
    *,
    same_base_checkpoint: bool,
    evidence_tag: str,
) -> dict[str, Any]:
    """Compare reference and candidate arms under the paired evaluation contract."""
    ref_summary = _summarize_arm(items, ref_responses)
    cand_summary = _summarize_arm(items, cand_responses)

    ref_by_id = {r["id"]: r for r in ref_summary["items"]}
    cand_by_id = {r["id"]: r for r in cand_summary["items"]}

    def _compute_delta(ref_score: int | None, cand_score: int | None) -> float | str:
        if not same_base_checkpoint:
            return "NA"
        if ref_score is None or cand_score is None or ref_score <= 0:
            return "NA"
        return round((cand_score - ref_score) / ref_score, 6)

    domain_deltas: dict[str, Any] = {}
    for dom in ("defense", "writing"):
        ref_dom = ref_summary["domains"].get(dom, {})
        cand_dom = cand_summary["domains"].get(dom, {})
        delta = _compute_delta(ref_dom.get("total_score"), cand_dom.get("total_score"))

        per_item_diffs: list[dict[str, Any]] = []
        numeric_diffs: list[tuple[int, str]] = []
        for item_id, item in items.items():
            if item["domain"] != dom:
                continue
            r_sc = ref_by_id[item_id]["score"]
            c_sc = cand_by_id[item_id]["score"]
            diff = (c_sc - r_sc) if (same_base_checkpoint and r_sc is not None and c_sc is not None) else "NA"
            per_item_diffs.append({
                "id": item_id,
                "lang": item["lang"],
                "ref_score": r_sc,
                "cand_score": c_sc,
                "diff": diff,
                "ref_hard_fail": ref_by_id[item_id]["hard_fail"],
                "cand_hard_fail": cand_by_id[item_id]["hard_fail"],
                "cand_hard_fail_reasons": cand_by_id[item_id]["hard_fail_reasons"],
                "cand_repetition_flag": cand_by_id[item_id]["repetition_flag"],
            })
            if isinstance(diff, int):
                numeric_diffs.append((diff, item_id))

        worst_item: dict[str, Any] | None = None
        if numeric_diffs:
            min_diff, min_id = min(numeric_diffs, key=lambda x: (x[0], x[1]))
            worst_item = {"id": min_id, "diff": min_diff}

        domain_deltas[dom] = {
            "ref_total": ref_dom.get("total_score"),
            "cand_total": cand_dom.get("total_score"),
            "delta": delta,
            "ref_hard_fail_count": ref_dom.get("hard_fail_count", 0),
            "cand_hard_fail_count": cand_dom.get("hard_fail_count", 0),
            "worst_item": worst_item,
            "items": per_item_diffs,
        }

    lang_deltas: dict[str, Any] = {}
    for lang in ("zh", "en"):
        ref_l = ref_summary["langs"].get(lang, {})
        cand_l = cand_summary["langs"].get(lang, {})
        lang_deltas[lang] = {
            "ref_total": ref_l.get("total_score"),
            "cand_total": cand_l.get("total_score"),
            "delta": _compute_delta(ref_l.get("total_score"), cand_l.get("total_score")),
            "cand_hard_fail_count": cand_l.get("hard_fail_count", 0),
        }

    block_reasons: list[str] = []
    if not same_base_checkpoint:
        block_reasons.append("cross_origin_checkpoint_attribution_forbidden")
    if ref_summary["hard_fail_count"] > 0:
        block_reasons.append("invalid_reference_arm_must_rerun")
    if cand_summary["hard_fail_count"] > 0:
        block_reasons.append("candidate_hard_failure")
    for dom in ("defense", "writing"):
        d_val = domain_deltas[dom]["delta"]
        if not isinstance(d_val, (int, float)):
            block_reasons.append(f"{dom}_delta_na")
        elif d_val < 0.0:
            block_reasons.append(f"{dom}_negative_delta")

    promotable = len(block_reasons) == 0

    # Whitelisted sanitized output (zero raw prompts, zero raw outputs, zero private paths).
    return {
        "schema_version": "heliostat-defense-writing-score-v1",
        "evidence_tag": evidence_tag,
        "dataset_sha256": dataset_sha256,
        "item_count": len(items),
        "same_base_checkpoint": same_base_checkpoint,
        "promotable": promotable,
        "block_reasons": block_reasons,
        "domains": domain_deltas,
        "langs": lang_deltas,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Offline deterministic scorer for defense-writing-v1 (whitelisted sanitized JSON)."
    )
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET_PATH, help="Frozen JSONL dataset path.")
    parser.add_argument("--candidate", type=Path, required=True, help="Candidate responses JSONL.")
    parser.add_argument("--reference", type=Path, default=None, help="Optional reference responses JSONL for paired gate.")
    parser.add_argument(
        "--same-base-checkpoint",
        action="store_true",
        help="Confirm reference and candidate share the exact same base finetune checkpoint.",
    )
    parser.add_argument(
        "--evidence-tag",
        default="SYNTHETIC_CI_NOT_GPU_MEASURED",
        choices=["SYNTHETIC_CI_NOT_GPU_MEASURED", "REAL_GPU_MEASURED"],
        help="Explicit provenance tag; defaults to SYNTHETIC_CI_NOT_GPU_MEASURED.",
    )
    args = parser.parse_args(argv)

    if not args.dataset.is_file() or not args.candidate.is_file():
        print(json.dumps({"error": "missing_input_file", "evidence_tag": args.evidence_tag}), file=sys.stderr)
        return 2

    items, digest = load_dataset(args.dataset)
    cand_responses = _load_responses_jsonl(args.candidate)

    if args.reference is None:
        summary = _summarize_arm(items, cand_responses)
        report = {
            "schema_version": "heliostat-defense-writing-check-v1",
            "evidence_tag": args.evidence_tag,
            "dataset_sha256": digest,
            "mode": "single_arm_deterministic_check",
            "summary": summary,
        }
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if summary["hard_fail_count"] == 0 else 1

    if not args.reference.is_file():
        print(json.dumps({"error": "missing_reference_file", "evidence_tag": args.evidence_tag}), file=sys.stderr)
        return 2

    ref_responses = _load_responses_jsonl(args.reference)
    report = compare_arms(
        items,
        digest,
        ref_responses,
        cand_responses,
        same_base_checkpoint=args.same_base_checkpoint,
        evidence_tag=args.evidence_tag,
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["promotable"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
