# SPDX-License-Identifier: MPL-2.0
import unittest
from unittest.mock import patch
from colab import resources


class ResourceTests(unittest.TestCase):
    @patch.object(resources.subprocess, "check_output")
    def test_snapshots(self, output):
        output.side_effect = ["GPU sample\n", "header\nMem: sample\n"]
        self.assertEqual(resources.gpu_mem(), "GPU sample")
        self.assertEqual(resources.host_mem(), "Mem: sample")
