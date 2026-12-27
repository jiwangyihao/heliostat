# SPDX-License-Identifier: MPL-2.0
import unittest
from pack.placement import allocate


class PlacementTests(unittest.TestCase):
    def setUp(self):
        pool = dict(total_bytes=4, fixed_bytes=0, reserve_bytes=1)
        self.budget = dict(cold_bytes=1, hot_bytes=2, host=pool, gpu=pool)

    def test_tie_preserves_previous(self):
        result = allocate([0, 1, 1, 1], {1, 3}, iter([0, 1]), self.budget, 0)
        self.assertEqual(result, ({1, 3}, {"gpu": 0, "host": 0}, 0))

    def test_change_limit(self):
        with self.assertRaisesRegex(ValueError, "change budget"):
            allocate([0, 1], set(), [0], self.budget, 0)
