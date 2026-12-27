# SPDX-License-Identifier: MPL-2.0
"""Synthetic Track 3 loopback acceptance. No runtime, account or GPU required."""
import json
import runpy
import shutil
import subprocess
import sys
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

from host.web_server import create_server
from plugins.eval_telemetry.experts import N, PROFILES

ROOT = Path(__file__).resolve().parents[2]
SDK = ROOT / "sdk/plugin-kit"
PLUGINS = ROOT / "plugins"


class PanelTests(unittest.TestCase):
    def setUp(self):
        self.host = runpy.run_path(str(SDK / "testing.py"))["create_test_host"]()
        loaded = self.host.load_plugins_from_dir(PLUGINS)
        self.assertEqual(len(loaded), 6)
        self.assertTrue(all(p["status"] == "active" for p in loaded), loaded)
        server = create_server(self.host, port=0)
        self.address = server.server_address
        thread = threading.Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def api(self, path, body=None, status=200):
        client = HTTPConnection(*self.address, timeout=5)
        try:
            raw = None if body is None else json.dumps(body)
            client.request("GET" if raw is None else "POST", path, raw, {"Content-Type": "application/json"})
            response = client.getresponse()
            content = response.read().decode()
            self.assertEqual(response.status, status, content[:300])
            return content if path == "/" else json.loads(content)
        finally:
            client.close()

    def test_panel_and_reload(self):
        html = self.api("/")
        self.assertIn("103 GiB IQ4_NL", html)
        if shutil.which("node"):
            script = html.split("<script>")[1].split("</script>")[0]
            subprocess.run(["node", "--check"], input=script, text=True, check=True)
        for manifest in PLUGINS.glob("*/manifest.json"):
            subprocess.run([sys.executable, "-B", str(SDK / "check.py"), str(manifest.parent)],
                           cwd=ROOT, check=True, stdout=subprocess.PIPE)
        self.assertEqual(self.api("/api/status")["plugins"], self.api("/api/plugins")["plugins"])
        self.assertTrue(self.host.unload_plugin("deploy-basalt"))
        self.api("/api/deploy", {}, 400)
        self.host.load_plugin(PLUGINS / "deploy_basalt")
        self.assertTrue(self.api("/api/plugins/deploy-basalt/reload", {})["ok"])
        views = self.api("/api/views")["views"]
        self.assertEqual(len({v["plugin_id"] for v in views if v["valid"]}), 6)

    def test_basalt(self):
        plan = self.api("/api/deploy", {})["result"]
        self.assertEqual((plan["engine"], plan["format"]), ("basalt", "STQ-Trellis v8"))
        self.assertFalse(plan["paid_actions_executed"])
        self.assertEqual(plan["source"], "hf_xet")
        self.assertFalse(plan["token"])
        self.assertEqual(plan["env"]["HF_HUB_ENABLE_HF_TRANSFER"], "0")
        self.api("/api/deploy", {"source": "other"}, 400)
        args = plan["cold_start_stages"][3]["preview_args"]
        self.assertEqual(args[args.index("--max-running") + 1], "10")
        self.assertIn("--ple-file", args)
        self.assertNotIn("--ple-io", args)
        for bad in ([], {"ple_io": "ram"}, {"engram_mode": "ram", "ple_file": "/table"}):
            self.api("/api/deploy", bad, 400)

    def test_account_and_rollover(self):
        auth = "/api/actions/colab-auth/"
        hint = "@".join(("demo", "example.invalid"))
        result = self.api(auth + "begin_oauth", {"account_hint": hint})
        self.assertFalse(result["result"]["runtime_authorized"])
        self.api(auth + "begin_oauth", {"account_hint": "other"}, 400)
        self.assertNotIn(hint, str([result, self.api("/api/status"), self.api("/api/views")]))
        self.api(auth + "revoke", {})
        self.assertFalse(self.api(auth + "refresh_cu", {})["result"]["authenticated"])
        tick = "/api/actions/colab-single-rollover/tick_rollover"
        for data, phase in [({"uptime_hours": 23}, "prewarming_green"),
                            ({"green_health_passes": 2}, "prewarming_green"),
                            ({"green_health_passes": 3, "inflight_sse": 1}, "draining_blue"),
                            ({"inflight_sse": 0}, "blue_serving")]:
            state = self.api(tick, data)["result"]
            self.assertEqual(state["phase"], phase)
        self.assertEqual(state["rollovers_completed"], 1)

    def test_telemetry_and_approval(self):
        self.assertEqual(len(self.api("/api/telemetry/experts")["hits"]), 40 * 384)
        telemetry = "/api/actions/eval-telemetry/"
        self.api(telemetry + "deep_capture", {"seconds": 9}, 400)
        self.assertIn("samples", self.api(telemetry + "monitor", {})["result"])
        base = "/api/autotune/"
        evidence = dict(seconds=60, healthy=True, defense=True, writing=True)
        with patch.object(PROFILES, "ema", {"code": [1] * N}):
            self.assertEqual(self.api(base + "plan", {})["result"]["level"], 1)
            self.api(base + "commit", evidence, 400)
            self.api(base + "approve", {})
            self.api(base + "commit", evidence)
            self.api(base + "rollback", {})
            params = dict(pool=dict(hot=2.25, cold=2.0, high_ids=[]), sensitivity={"code": [1] * N})
            self.assertEqual(self.api(base + "plan", params)["result"]["level"], 2)
            self.api(base + "approve", {})
            self.api(base + "commit", evidence, 400)
            self.assertTrue(self.api(base + "status")["result"]["approved"])

            def device(count):
                return dict(total_bytes=10 * count + 15, fixed_bytes=5, reserve_bytes=5)

            k = int(.3 * N)
            params["budget"] = dict(cold_bytes=10, hot_bytes=15, gpu=device(k), host=device(N - k))
            self.api(base + "plan", params)
            self.api(base + "approve", {})
            evidence["artifacts"] = dict(engine="synthetic-engine", weights="synthetic-weights")
            self.api(base + "commit", evidence, 400)
            evidence["layout_verified"] = True
            self.assertEqual(self.api(base + "commit", evidence)["result"]["level"], 2)
            self.assertEqual(self.api(base + "rollback", {})["result"], {})
