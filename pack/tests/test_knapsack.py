# SPDX-License-Identifier: MPL-2.0
import json
import unittest

from pack.knapsack import GIB, plan


class KnapsackTests(unittest.TestCase):
    def setUp(self):
        self.experts = [{"id": i, "score": i, "params": 32} for i in range(4)]

    def run_plan(self, budget, **kw):
        return plan(self.experts, 1, budget, **kw)

    def test_pairs_and_exact_fit(self):
        for budget, expected in [(37, [2.5, 2.25, 2.25, 2.25]),
                                 (33, [2.25, 2, 2, 2])]:
            p = self.run_plan(budget)
            self.assertEqual([x["bpw"] for x in p["assignments"]], expected)
            self.assertEqual(p["remaining_bytes"], 0)
            self.assertEqual(json.loads(json.dumps(p)), p)

    def test_minimal_suffix_and_reserve(self):
        p = self.run_plan(38, fixed_bytes=5, reserve_bytes=2)
        self.assertEqual(p["tail_count"], 2)
        self.assertEqual([a["id"] for a in p["assignments"] if a["bpw"] == 1.75], [1, 0])
        with self.assertRaises(ValueError):
            self.run_plan(29)

    def test_cold_param_cost(self):
        self.experts[0]["params"] = 10**11 - 64
        p = plan(self.experts, 1, 64 * GIB)
        self.assertEqual(p["cold_params"], 10**11)
        self.assertAlmostEqual(p["cold_quarter_gib"], 2.91, places=2)

    def test_measured_alignment_and_ties(self):
        for e in self.experts:
            e.update(score=1, record_bytes={"1.75": 8, "2.00": 12, "2.25": 16, "2.50": 20})
        p = self.run_plan(52)
        self.assertFalse(p["estimated"])
        self.assertEqual(p["expert_bytes"], 52)
        self.assertEqual(p["assignments"][0]["id"], 0)
        self.assertEqual(p, plan(self.experts[::-1], 1, 52))

    def test_invalid(self):
        for field, value in [("score", float("nan")), ("params", -1), ("id", 1)]:
            with self.assertRaises(ValueError):
                plan([dict(self.experts[0], **{field: value}), self.experts[1]], 1, 50)
        for n in (0, True, 4):
            with self.assertRaises(ValueError):
                plan(self.experts, n, 50)
