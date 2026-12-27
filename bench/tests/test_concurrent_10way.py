# SPDX-License-Identifier: MPL-2.0
import io
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from bench import concurrent_10way as bench


class StreamTests(unittest.TestCase):
    stream = (b'data: {"choices":[{"delta":{"content":"a"}}]}\n'
              b'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}],'
              b'"usage":{"completion_tokens":2,"prompt_tokens":3}}\n'
              b"data: [DONE]\n")

    def test_metrics(self):
        args = SimpleNamespace(token_events=True, long_tokens=3)
        with patch.object(bench, "request", return_value=io.BytesIO(self.stream)), \
                patch.object(bench.time, "monotonic", side_effect=[0, 1, 3, 4]):
            row = bench.lane(args, Mock(), 1, "sample")
        self.assertEqual(row["ttft_ms"], 1000)
        self.assertEqual(row["itl_ms"], [2000])
        self.assertEqual(row["tps"], 0.5)

    def test_incomplete(self):
        with patch.object(bench, "request", return_value=io.BytesIO()):
            row = bench.lane(None, Mock(), 1, None)
        self.assertEqual(row["error"], "EOFError")

    def test_parallel(self):
        args = SimpleNamespace(scenario="10", cache="cold", feature_label=None,
                               cu_hour=None, trace=None, token_events=False)
        with patch.object(bench, "request", side_effect=lambda *a: io.BytesIO(self.stream)):
            report = bench.run(args)
        self.assertEqual(report["output_tokens"], 20)
        self.assertEqual(report["failures"], 0)
        self.assertEqual(report["decode_status"], "unverified")
        self.assertIn("TTFT", bench.markdown(report))
