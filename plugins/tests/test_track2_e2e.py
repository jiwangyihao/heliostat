# SPDX-License-Identifier: MPL-2.0
"""Synthetic only: no Basalt router, paid runtime, or model weights."""
import ctypes
import hashlib
import json
import subprocess
import tempfile
import threading
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch, Mock

from host.runtime import PluginHost
from plugins.eval_telemetry import experts as ex, metrics
from plugins.eval_telemetry.bridge import Bridge

ROOT = Path(__file__).resolve().parents[1]
N = ex.N


class Track2(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.profiles = ex.Profiles(self.root / "history", self.root)
        self.now = 0
        self.monitor = metrics.Monitor(lambda: self.now)
        self.host = PluginHost()
        with patch.object(ex, "PROFILES", self.profiles), patch.object(metrics, "MONITOR", self.monitor):
            self.host.load_plugin(ROOT / "eval_telemetry")
            self.host.load_plugin(ROOT / "autotune-experts", {"auto": True})

    def tune(self, action, **params):
        return self.host.invoke_action("autotune-experts", action, params)

    def test_native_matrix_to_startup(self):
        target = self.root / "counters.so"
        subprocess.run(["g++", "-std=c++17", "-shared", "-fPIC", "-O2",
                        str(ROOT / "eval_telemetry/counters.cpp"), "-o", str(target)], check=True)
        lib = ctypes.CDLL(str(target))
        lib.expert_hit.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_bool, ctypes.c_bool, ctypes.c_float]
        lib.expert_enable(2)
        worker = ex.Reporter(lib, "http://localhost/api/telemetry/experts", "agents10")
        self.assertEqual(worker.interval, 45)
        def accept(url, packet, mime):
            self.assertEqual(len(zlib.decompress(packet)), 61440)
            self.profiles.ingest("agents10", packet)
            return len(packet)
        worker._post = accept
        for decode in (True, False):
            lib.expert_hit(39, 383, decode, True, .5)
        self.assertGreater(worker.flush(True), 0)
        self.assertEqual(worker.flush(True), 0)
        lib.expert_hit(0, 1, False, False, .5)
        worker.flush(True)
        restored = ex.Profiles(self.root / "history")
        self.assertAlmostEqual(restored.ema["agents10"][-1], 1.6)
        profile = json.loads((self.root / "expert-profile.json").read_text())
        self.assertEqual(profile["warm_ids"], [N-1, 1])
        startup = self.tune("plan", top_k=1)["result"]["startup"]
        self.assertEqual(startup["filename"], "startup-plan.json")
        self.assertEqual(startup["warm_ids"], [N-1])

    def test_six_groups_deep_capture(self):
        data = {key: dict.fromkeys(names.split(), 1) for key, names in metrics.FIELDS.items()}
        data["scheduler"]["lane_tps"] = list(range(1, 11))
        data["kv"]["slot_peak_bytes"] = [4096]*10
        data["dspark"]["verify_ms"] = 4
        bridge = Bridge("http://localhost", "agents10", lambda: data, lambda: [(1,2,3)], clock=lambda: self.now)
        def post(action, payload):
            result = self.host.invoke_action("eval-telemetry", action, payload)["result"]
            bridge._until = self.now + result["remaining_s"]
        bridge._post = post
        bridge._tick()
        sample = self.monitor.samples["agents10"]
        self.assertEqual(len(sample), 6)
        self.assertEqual(sample["dspark"]["draft_verify_ratio"], .25)
        self.assertEqual(sample["engram"]["disk_bytes"], 1)
        self.assertFalse(self.monitor.snapshot({})["active"])
        self.assertTrue(self.monitor.arm({"seconds": 10})["simulated"])
        bridge._tick()
        self.now = 10
        bridge._tick()
        receipt = self.monitor.snapshot({})
        self.assertFalse(receipt["active"])
        self.assertEqual(receipt["samples_captured"], 1)

    def test_offline_drop(self):
        entered, release = threading.Event(), threading.Event()
        def unavailable(*args, **kw):
            entered.set()
            release.wait(2)
            raise OSError("unreachable")
        bridge = Bridge("http://localhost", "agents10", dict)
        with patch("urllib.request.urlopen", unavailable):
            bridge.start()
            try:
                self.assertTrue(entered.wait(1))
                bridge.stop()
                self.assertTrue(bridge.is_alive())
            finally:
                release.set()
                bridge.join(1)
        self.assertEqual(bridge.dropped, 1)

    def test_churn_approval_and_rollback(self):
        self.profiles.ema = {"code": [1]*N}
        def device(count, hot):
            return dict(total_bytes=count*10+hot*5+10, reserve_bytes=5, fixed_bytes=5)
        k = N//5
        params = dict(top_k=k, pool=dict(hot=2.25, cold=2., high_ids=[]),
                      sensitivity={"code": [1]*N}, change_limit=.15)
        def plan(n):
            return self.tune("plan", **params, budget=dict(hot_bytes=15, cold_bytes=10,
                             gpu=device(k, n), host=device(N-k, 0)))
        self.assertTrue(plan(int(.05*N))["ok"])
        self.assertTrue(self.tune("approve")["ok"])
        self.assertFalse(plan(int(.15*N)+1)["ok"])
        self.assertFalse(self.tune("status")["result"]["approved"])
        self.assertFalse(self.tune("approve")["ok"])
        result = plan(int(.15*N))["result"]
        self.assertEqual(len(result["promote"]), int(.15*N))
        for hours in (22, 23):
            self.host.emit("scheduler.prewarm_triggered", {"uptime_hours": hours}, source="colab-single-rollover")
            self.assertEqual(self.tune("status")["result"]["approved"], hours == 23)
        pair = dict(engine="e1", weights="w1")
        evidence = dict(seconds=60, healthy=True, defense=True, writing=True, layout_verified=True, artifacts=pair)
        self.assertFalse(self.tune("commit", **dict(evidence, layout_verified=False))["ok"])
        self.assertTrue(self.tune("commit", **evidence)["ok"])
        next_pair = dict(engine="e2", weights="w2")
        for healthy in (False, True):
            delta = plan(int(.10*N))["result"]
            self.assertEqual(len(delta["demote"]), int(.05*N))
            self.tune("approve")
            reply = self.tune("commit", **dict(evidence, healthy=healthy, artifacts=next_pair))
            self.assertEqual(reply["ok"], healthy)
            status = self.tune("status")["result"]
            self.assertEqual(status["history"][-1]["active"], next_pair if healthy else pair)
            self.assertIsNone(status["pending"])
        self.assertEqual(self.tune("rollback")["result"]["artifacts"], pair)

        startup = json.loads((self.root / "startup-plan.json").read_text())
        self.assertEqual(startup["artifacts"], pair)
        self.assertTrue(json.loads((self.root / "autotune-config.json").read_text())["auto"])

    def test_json_and_cas_contract(self):
        lib = Mock()
        def drain(buf):
            buf[-1] = 17
        lib.expert_drain_matrix.side_effect = drain
        reporter = ex.Reporter(lib, "http://localhost/api/telemetry/experts", "code", json_api=True)
        reporter._post = Mock(return_value=1)
        reporter.flush(True)
        url, packet, mime = reporter._post.call_args.args
        self.assertEqual(mime, "application/json")
        self.assertEqual(json.loads(packet), dict(domain="code", shape=[40, 384], hits=[0]*(N-1)+[17]))
        bridge = Bridge("http://localhost", "code", dict, json_api=True)
        with patch("urllib.request.urlopen") as send:
            send.return_value.__enter__.return_value.read.return_value = json.dumps(
                dict(ok=True, result=dict(remaining_s=0)))
            bridge._tick()
            self.assertEqual(send.call_args.args[0].full_url, "http://localhost/api/telemetry/runtime")
            self.assertEqual(bridge.dropped, 0)
        for result in (self.tune("status", export_cas=True)["result"],
                       self.monitor.snapshot({"export_trace": True})["trace"],
                       self.host.invoke_action("eval-telemetry", "expert_profile", {"export_cas": True})["result"]):
            raw = result["content"].encode()
            self.assertEqual(result["metadata"], dict(mime="application/json", size_bytes=len(raw),
                                                       sha256=hashlib.sha256(raw).hexdigest()))

    def test_external_guard(self):
        self.profiles.ema = {"code": [1]*N}
        for bad in ([], [True]*N, [float("nan")]*N, [0]*N):
            self.assertFalse(self.tune("plan", sensitivity={"code": bad})["ok"])
        preview = self.tune("plan", sensitivity={"code": [1]*N})["result"]
        self.assertEqual([x["cold"] for x in preview["tier_candidates"]], [2., 2.25, 1.75])