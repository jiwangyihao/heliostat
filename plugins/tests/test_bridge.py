# SPDX-License-Identifier: MPL-2.0
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from host.runtime import PluginHost
from host.web_server import create_server
from plugins.eval_telemetry import metrics
from plugins.eval_telemetry.bridge import Bridge


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.now = 100
        self.clock = lambda: self.now
        self.monitor = metrics.Monitor(self.clock)
        with patch.object(metrics, "MONITOR", self.monitor):
            self.host = PluginHost()
            self.host.load_plugin(Path(metrics.__file__).parent)
        server = create_server(self.host, port=0)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/"
        self.summary = {g: dict.fromkeys(names.split(), 1) for g, names in metrics.FIELDS.items()}
        self.summary["scheduler"]["lane_tps"] = [3, 2]
        self.summary["hardware"]["startup_ms"] = [1] * 5
        self.summary["kv"]["slot_peak_bytes"] = [2] * 10
        self.trace = Mock(return_value=[(1, 2, 3)] * 300)
        self.bridge = Bridge(self.url, "code", lambda: self.summary, self.trace, clock=self.clock)

    def test_http_roundtrip_and_panel_capture(self):
        b = self.bridge
        b._tick()
        expected = {g: dict(v) for g, v in self.summary.items()}
        expected["scheduler"]["slowest_tps"] = 2
        self.assertEqual(self.monitor.snapshot({})["samples"], {"code": expected})
        self.trace.assert_not_called()
        for seconds in (9, 31, True, 10, 30):
            result = self.host.invoke_action("eval-telemetry", "deep_capture", {"seconds": seconds})
            self.assertEqual(result["ok"], seconds in (10, 30))
            if not result["ok"]:
                continue
            self.now += 2
            b._tick()  # monitor discovers request before 45s regular report
            self.assertTrue(b.capturing)
            self.assertEqual(self.monitor.snapshot({})["timeline"], [[1, 2, 3]] * 256)
            self.now += seconds - 2
            self.assertFalse(b.capturing)
            b._tick()
            self.assertFalse(b.capturing)
        self.assertEqual(self.trace.call_count, 2)
        self.assertEqual(b.dropped, 0)

    def test_worker_isolated_and_stop_does_not_wait(self):
        entered, release = threading.Event(), threading.Event()
        def stalled(action, data):
            entered.set()
            release.wait(2)
            raise OSError
        b = self.bridge
        b._post = stalled
        with patch("sys.stdout"), patch("sys.stderr"), patch("builtins.open") as disk:
            b.start()
            try:
                self.assertTrue(entered.wait(1))
                b.stop()
                self.assertTrue(b.is_alive())
            finally:
                release.set()
                b.join(1)
            self.assertFalse(b.is_alive())
            disk.assert_not_called()
        self.assertEqual(b.dropped, 1)

    def test_drop_invalid_and_filter_payload(self):
        b = self.bridge
        b._post = Mock()
        self.summary.update(prompt="private", timeline=[[1, 2, 3]])
        self.summary["kv"]["extra"] = "private"
        b._tick()
        data = b._post.call_args.args[1]
        self.assertNotIn("timeline", data)
        self.assertNotIn("private", repr(data))
        self.summary["scheduler"]["total_tps"] = float("nan")
        self.now += 45
        b._tick()
        self.assertEqual(b.dropped, 1)
        b._post.assert_called_once()
