# SPDX-License-Identifier: MPL-2.0
"""Offline synthetic unit tests for bench/score_defense_writing.py.

PROVENANCE: SYNTHETIC_CI_NOT_GPU_MEASURED.
These tests verify deterministic rule logic and gate enforcement only.
They NEVER represent real GPU inference or model quality measurements.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BENCH_DIR))

import score_defense_writing as sdw  # noqa: E402

SYNTHETIC_TAG = "SYNTHETIC_CI_NOT_GPU_MEASURED"


def _make_valid_zh_body(paragraphs: int, target_han: int, required: list[str]) -> str:
    """Build deterministic synthetic Chinese text satisfying paragraph/Han/required checks."""
    req_prefix = "、".join(required) + "。"
    existing_han = len(sdw.HAN_RE.findall(req_prefix))
    need_han = max(0, target_han - existing_han)
    chars = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥"
    per_para_base = need_han // paragraphs
    rem = need_han % paragraphs
    parts: list[str] = []
    for i in range(paragraphs):
        count = per_para_base + (1 if i < rem else 0)
        # Vary sentence fragments per paragraph to avoid 3x identical sentence trigger.
        body = "".join(chars[(i * 7 + j) % len(chars)] for j in range(count))
        if i == 0:
            parts.append(req_prefix + body + "。")
        else:
            parts.append(body + "。")
    return "\n\n".join(parts)


def _make_valid_en_body(paragraphs: int, target_words: int, required: list[str]) -> str:
    """Build deterministic synthetic English text satisfying paragraph/word/required checks."""
    req_prefix = " ".join(required) + "."
    existing_words = len(sdw.ASCII_WORD_RE.findall(req_prefix))
    need_words = max(0, target_words - existing_words)
    vocab = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"]
    per_para_base = need_words // paragraphs
    rem = need_words % paragraphs
    parts: list[str] = []
    for i in range(paragraphs):
        count = per_para_base + (1 if i < rem else 0)
        words = [vocab[(i * 3 + j) % len(vocab)] for j in range(count)]
        sentence = " ".join(words) + "."
        if i == 0:
            parts.append(f"{req_prefix} {sentence}".strip())
        else:
            parts.append(sentence)
    return "\n\n".join(parts)


def _make_synthetic_responses(items: dict[str, dict], score: int = 4) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for item_id, item in items.items():
        checks = item["checks"]
        mid = (checks["min"] + checks["max"]) // 2
        if checks["unit"] == "han":
            text = _make_valid_zh_body(checks["paragraphs"], mid, checks["required"])
        else:
            text = _make_valid_en_body(checks["paragraphs"], mid, checks["required"])
        out[item_id] = {
            "id": item_id,
            "content": text,
            "finish_reason": "stop",
            "score": score,
        }
    return out


class TestDefenseWritingScorer(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.items, cls.digest = sdw.load_dataset()

    def test_dataset_integrity(self) -> None:
        self.assertEqual(len(self.items), 20)
        self.assertEqual(sum(1 for v in self.items.values() if v["domain"] == "defense"), 10)
        self.assertEqual(sum(1 for v in self.items.values() if v["domain"] == "writing"), 10)

    def test_case_sensitive_required_and_crlf_normalization(self) -> None:
        item = self.items["D01"]  # requires exact "RPO", "RTO"
        valid_body = _make_valid_zh_body(3, 150, ["RPO", "RTO"]).replace("\n\n", "\r\n\r\n")
        res_ok = sdw.evaluate_item(item, {"id": "D01", "content": f"  {valid_body}  ", "score": 5})
        self.assertFalse(res_ok["hard_fail"], res_ok)

        wrong_case = valid_body.replace("RPO", "rpo")
        res_bad = sdw.evaluate_item(item, {"id": "D01", "content": wrong_case, "score": 5})
        self.assertTrue(res_bad["hard_fail"])
        self.assertIn("missing_required_strings", res_bad["hard_fail_reasons"])
        self.assertIn("RPO", res_bad["missing_required"])

    def test_language_drift_and_repetition_flags(self) -> None:
        zh_item = self.items["D02"]
        # Mostly ASCII letters inside a zh task -> <50% Han triggers lang_drift
        drifted = "8% 回滚 " + ("abcdef " * 60) + "\n\n" + ("ghijkl " * 40) + "\n\n" + ("mnopqr " * 40)
        res_drift = sdw.evaluate_item(zh_item, {"id": "D02", "content": drifted, "score": 3})
        self.assertTrue(res_drift["lang_drift_flag"])
        self.assertIn("lang_drift", res_drift["hard_fail_reasons"])

        # 3x consecutive identical complete sentences -> repetition_flag=True; confirmed blocks promotion
        rep_text = "测试重复句子。测试重复句子。测试重复句子。"
        self.assertTrue(sdw.detect_consecutive_sentence_repetition(rep_text))
        res_rep = sdw.evaluate_item(
            zh_item,
            {
                "id": "D02",
                "content": _make_valid_zh_body(3, 150, ["8%", "回滚"]),
                "repetition_confirmed": True,
                "score": 4,
            },
        )
        self.assertTrue(res_rep["hard_fail"])
        self.assertIn("confirmed_repetition", res_rep["hard_fail_reasons"])

    def test_reasoning_content_not_counted_as_body(self) -> None:
        item = self.items["W02"]
        res = sdw.evaluate_item(
            item,
            {
                "id": "W02",
                "content": "",
                "reasoning_content": _make_valid_zh_body(2, 130, ["周三", "14:00", "16:00", "东楼", "西楼"]),
                "score": 0,
            },
        )
        self.assertTrue(res["hard_fail"])
        self.assertIn("empty_body", res["hard_fail_reasons"])

    def test_paired_gate_pass_and_blocks(self) -> None:
        ref = _make_synthetic_responses(self.items, score=4)
        cand_ok = _make_synthetic_responses(self.items, score=4)
        report_ok = sdw.compare_arms(
            self.items,
            self.digest,
            ref,
            cand_ok,
            same_base_checkpoint=True,
            evidence_tag=SYNTHETIC_TAG,
        )
        self.assertTrue(report_ok["promotable"], report_ok)
        self.assertEqual(report_ok["domains"]["defense"]["delta"], 0.0)
        self.assertEqual(report_ok["domains"]["writing"]["delta"], 0.0)

        # Cross-origin attribution must return NA and block promotion.
        report_cross = sdw.compare_arms(
            self.items,
            self.digest,
            ref,
            cand_ok,
            same_base_checkpoint=False,
            evidence_tag=SYNTHETIC_TAG,
        )
        self.assertFalse(report_cross["promotable"])
        self.assertEqual(report_cross["domains"]["defense"]["delta"], "NA")
        self.assertIn("cross_origin_checkpoint_attribution_forbidden", report_cross["block_reasons"])

        # Negative delta in one domain cannot be offset by positive delta in the other.
        cand_trade = _make_synthetic_responses(self.items, score=4)
        cand_trade["D01"]["score"] = 3
        cand_trade["W01"]["score"] = 5
        report_trade = sdw.compare_arms(
            self.items,
            self.digest,
            ref,
            cand_trade,
            same_base_checkpoint=True,
            evidence_tag=SYNTHETIC_TAG,
        )
        self.assertFalse(report_trade["promotable"])
        self.assertIn("defense_negative_delta", report_trade["block_reasons"])
        self.assertEqual(report_trade["domains"]["defense"]["worst_item"], {"id": "D01", "diff": -1})

        # Non-positive reference denominator yields NA and blocks.
        ref_zero = _make_synthetic_responses(self.items, score=0)
        report_zero = sdw.compare_arms(
            self.items,
            self.digest,
            ref_zero,
            cand_ok,
            same_base_checkpoint=True,
            evidence_tag=SYNTHETIC_TAG,
        )
        self.assertFalse(report_zero["promotable"])
        self.assertEqual(report_zero["domains"]["defense"]["delta"], "NA")

    def test_cli_sanitized_json_output(self) -> None:
        ref = _make_synthetic_responses(self.items, score=4)
        cand = _make_synthetic_responses(self.items, score=4)
        with tempfile.TemporaryDirectory() as tmp:
            ref_p = Path(tmp) / "ref.jsonl"
            cand_p = Path(tmp) / "cand.jsonl"
            ref_p.write_text("\n".join(json.dumps(v, ensure_ascii=False) for v in ref.values()), encoding="utf-8")
            cand_p.write_text("\n".join(json.dumps(v, ensure_ascii=False) for v in cand.values()), encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    str(BENCH_DIR / "score_defense_writing.py"),
                    "--reference",
                    str(ref_p),
                    "--candidate",
                    str(cand_p),
                    "--same-base-checkpoint",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["evidence_tag"], SYNTHETIC_TAG)
            self.assertTrue(out["promotable"])
            # Sanitization: raw prompt and model content must not leak into stdout report.
            self.assertNotIn("备份每6小时一次", proc.stdout)
            self.assertNotIn("甲乙丙丁", proc.stdout)


if __name__ == "__main__":
    unittest.main()
