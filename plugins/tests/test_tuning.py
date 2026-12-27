# SPDX-License-Identifier: MPL-2.0
import importlib
import unittest
from pathlib import Path
from unittest.mock import patch
from host.runtime import PluginHost
from plugins.eval_telemetry.metrics import Monitor
from plugins.eval_telemetry.experts import N, PROFILES


class Tune(unittest.TestCase):
    def test_capacity(self):
        from pack.placement import allocate
        device = dict(total_bytes=35, fixed_bytes=5, reserve_bytes=5)
        budget = dict(cold_bytes=10, hot_bytes=15, gpu=device, host=device.copy())
        chosen, remaining, delta = allocate([1, 3, 4, 2], set(), [0, 1], budget, 2)
        self.assertEqual((chosen, remaining, delta), ({1, 2}, {"host":0, "gpu":0}, 10))
        with self.assertRaisesRegex(ValueError, "change budget"):
            allocate([1, 3, 4, 2], set(), [0, 1], budget, 1)
        budget["host"]["total_bytes"] = 29
        with self.assertRaisesRegex(ValueError, "host"):
            allocate([1, 3, 4, 2], set(), [0, 1], budget, 2)

    def test_artifact_pair(self):
        host = PluginHost()
        host.load_plugins_from_dir(Path(__file__).resolve().parents[1])
        def invoke(name, **kw):
            return host.invoke_action("autotune-experts", name, kw)
        k = int(.3*N)
        def device(n):
            return dict(total_bytes=10*n+15, fixed_bytes=5, reserve_bytes=5)
        params = dict(pool=dict(hot=2.25,cold=2.0,high_ids=[]), sensitivity={"code":[1]*N},
                      budget=dict(cold_bytes=10,hot_bytes=15,gpu=device(k),host=device(N-k)))
        evidence = dict(seconds=60, healthy=True, defense=True, writing=True)
        with patch.object(PROFILES, "ema", {"code":[1]*N}):
            for rev in (1,2):
                self.assertTrue(invoke("plan", **params)["ok"])
                self.assertTrue(invoke("approve")["ok"])
                pair = dict(engine=f"engine-{rev}",weights=f"weights-{rev}")
                self.assertFalse(invoke("commit", **evidence, artifacts=pair)["ok"])
                self.assertTrue(invoke("commit", **evidence, artifacts=pair, layout_verified=True)["ok"])
            self.assertEqual(invoke("rollback")["result"]["artifacts"],
                             dict(engine="engine-1", weights="weights-1"))

    def test_window(self):
        clock = [0]
        m = Monitor(lambda: clock[0])
        m.arm({"seconds": 10})
        data = {"domain":"agents10", "scheduler":{"lane_tps":[12, 9]}, "timeline":[[1,2,3]]}
        m.receive(data)
        clock[0] = 11
        m.receive(data)
        self.assertEqual(m.snapshot({})["timeline"], [[1,2,3]])
        self.assertEqual(m.samples["agents10"]["scheduler"]["slowest_tps"], 9)

    def test_plan(self):
        mod = importlib.import_module("plugins.autotune-experts.plugin")
        params = {"sensitivity":{"code":[1]*N}, "pool":{"hot":2.25,"cold":1.75,"high_ids":list(range(N//2))}}
        p = mod.propose({"code":list(range(N))}, 3, {}, params)
        self.assertEqual(len(p["promote"])+len(p["demote"]), N//10)
        self.assertEqual(p["max_running"], 10)

    def test_approval(self):
        host = PluginHost()
        host.load_plugins_from_dir(Path(__file__).resolve().parents[1])
        def invoke(action, **p):
            return host.invoke_action("autotune-experts", action, p)
        with patch.object(PROFILES, "ema", {"writing":[1]*N}):
            plan = host.invoke_action("deploy-basalt", "plan_deploy", {})["result"]
            self.assertEqual(plan["max_running"], 10)
            self.assertNotIn("--ple-io", plan["cold_start_stages"][3]["preview_args"])
            self.assertTrue(invoke("approve")["ok"])
            self.assertFalse(invoke("commit", seconds=59)["ok"])
            self.assertTrue(invoke("commit", seconds=60, healthy=True, defense=True, writing=True)["ok"])
            self.assertTrue(invoke("rollback")["ok"])
