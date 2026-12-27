# SPDX-License-Identifier: MPL-2.0
import ctypes
import json
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
import urllib.request
import zlib
from unittest.mock import patch

from host.runtime import PluginHost
from host.web_server import create_server
from plugins.eval_telemetry import experts as ex

ROOT = Path(__file__).resolve().parents[1] / "eval_telemetry"


class ExpertTests(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(ex, "PROFILES", ex.Profiles()):
            target = Path(tmp) / "counter.so"
            subprocess.run(["g++", "-std=c++17", "-O2", "-shared", "-fPIC", str(ROOT / "counters.cpp"), "-o", str(target)], check=True)
            lib = ctypes.CDLL(str(target))
            lib.expert_hit.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_bool, ctypes.c_bool, ctypes.c_float]
            host = PluginHost()
            host.load_plugin(ROOT)
            server = create_server(host, port=0)
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            self.addCleanup(server.server_close)
            self.addCleanup(thread.join)
            self.addCleanup(server.shutdown)
            url = f"http://127.0.0.1:{server.server_port}/api/telemetry/experts"
            worker = ex.Reporter(lib, url, "code")
            lib.expert_hit(0, 1, True, True, 1.0)
            self.assertEqual(worker.flush(), 0)
            lib.expert_enable(1)
            lib.expert_hit(39, 383, True, True, 0.75)
            lib.expert_hit(39, 383, False, False, 0.25)
            lib.expert_hit(40, 0, True, True, 1.0)
            size = worker.flush()
            self.assertTrue(0 < size < 15360)
            self.assertEqual(worker.flush(), 0)
            host.reload_plugin("eval-telemetry")
            with urllib.request.urlopen(url + "?domain=code", timeout=3) as response:
                report = json.load(response)
            self.assertEqual(report["warm_ids"], [ex.N-1])
            self.assertEqual([report["planes"][k][-1] for k in ex.PLANES], [1,1,1,1024])
            self.assertIsNone(report["bit_plan"])
            with patch.object(urllib.request, "urlopen", side_effect=OSError):
                lib.expert_hit(0, 1, True, True, 1.0)
                self.assertEqual(worker.flush(), 0)
                self.assertEqual(worker.dropped, 1)
                self.assertEqual(worker.flush(), 0)

    def test_panel_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "counts.json"
            profiles = ex.Profiles(store)
            values = [0] * (4*ex.N)
            values[23] = 4
            profiles.ingest("agents10", zlib.compress(ex.WIRE.pack(*values)))
            self.assertEqual(ex.Profiles(store).profile()["hits"][23], 4)

    def test_reject_bad_frames(self):
        profiles = ex.Profiles()
        for raw in (b"", bytes(ex.WIRE.size+1)):
            with self.assertRaises(ValueError):
                profiles.ingest("code", zlib.compress(raw))

    def test_calibration(self):
        p = ex.Profiles()
        v = [0]*(4*ex.N)
        v[0] = 100
        v[ex.N-1] = 1
        p.ingest("writing", zlib.compress(ex.WIRE.pack(*v)))
        self.assertFalse(p.profile("code")["warm_ids"])
        weights = [1.0]*ex.N
        weights[-1] = 200.0
        for quality, cold in [(True, 2.25), (False, 2.0)]:
            plan = p.profile(sensitivity={"writing": weights}, quality=quality)["bit_plan"]
            self.assertEqual(plan["hot_ids"][0], ex.N-1)
            self.assertEqual(plan["cold_bpw"], cold)
            self.assertEqual(plan["hot_bpw"]-cold, .25)
