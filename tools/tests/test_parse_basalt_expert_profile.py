#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
import pathlib
import struct
import tempfile
import unittest

from tools.parse_basalt_expert_profile import parse_prof


class TestParseBasaltExpertProfile(unittest.TestCase):
    def test_roundtrip_v1_profile(self):
        n_layers, n_expert = 2, 4
        pairs = [(0, 2), (1, 0), (0, 0), (1, 3), (0, 1), (1, 1), (0, 3), (1, 2)]
        ranks = [-1] * (n_layers * n_expert)
        for r, (l, e) in enumerate(pairs):
            ranks[l * n_expert + e] = r
        buf = bytearray(struct.pack("<5I", 1, n_layers, n_expert, len(pairs), len(pairs)))
        for l, e in pairs:
            buf += struct.pack("<2H", l, e)
        buf += struct.pack(f"<{len(ranks)}i", *ranks)
        with tempfile.TemporaryDirectory() as td:
            p = pathlib.Path(td) / "test.prof"
            p.write_bytes(bytes(buf))
            out = parse_prof(p)
        self.assertEqual(out["n_layers"], 2)
        self.assertEqual(out["n_expert"], 4)
        self.assertEqual(out["n_ranked"], 8)
        self.assertEqual(out["top20_pairs"][:2], [(0, 2), (1, 0)])
        self.assertEqual(out["ranks"][0 * 4 + 2], 0)
        self.assertEqual(out["ranks"][1 * 4 + 0], 1)


if __name__ == "__main__":
    unittest.main()
