# SPDX-License-Identifier: MPL-2.0
import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from runtime import recipes as r


class RecipeTests(unittest.TestCase):
    def test_tiers(self):
        for level, name in enumerate(r.TIERS):
            tier, flags = r.cpu_options("llama", name)
            self.assertEqual(tier, name)
            self.assertIn("-DGGML_NATIVE=OFF", flags)
            for opt, threshold in [("AVX2", 1), ("AVX512", 2), ("AMX_TILE", 3)]:
                self.assertIn("-DGGML_" + opt + ("=ON" if level >= threshold else "=OFF"), flags)
        tier, flags = r.cpu_options("ik", "amx")
        self.assertEqual(tier, "avx512")
        self.assertFalse(any("AMX" in f for f in flags))

    def test_partial_and_corrupt(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(r.shutil, "disk_usage") as usage:
            root = Path(tmp)
            entries = [(name, 3, hashlib.sha256(b"abc").hexdigest()) for name in ("a", "b", "c")]
            (root / "a").write_bytes(b"abc")
            (root / "b").write_bytes(b"xyz")
            (root / "c").write_bytes(b"x")
            usage.return_value.free = 8
            d = r.inspect_pack(root, entries, 3, True)
            self.assertEqual(d["missing_bytes"], 6)
            self.assertFalse(d["space_ok"])
            self.assertEqual((root / "b").read_bytes(), b"xyz")
            self.assertEqual((root / "c").read_bytes(), b"x")
            usage.return_value.free = 9
            self.assertTrue(r.inspect_pack(root, entries, 3, True)["space_ok"])
