# SPDX-License-Identifier: MPL-2.0
"""End-to-end offline integration tests across host/, plugins/, sdk/plugin-kit/, and heliostat CLI.

PROVENANCE: SYNTHETIC_CI_NOT_GPU_MEASURED.
Verifies zero-CU plugin static validation, create_test_host() view rendering,
CLI `heliostat plugin` commands, and full loopback Web panel + OpenAI gateway endpoints.
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import threading
import unittest
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from host.web_server import create_server  # noqa: E402

SDK_DIR = REPO_ROOT / "sdk" / "plugin-kit"
PLUGINS_DIR = REPO_ROOT / "plugins"


def _load_sdk(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(f"test_sdk_{name}", str(SDK_DIR / filename))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class TestPluginEndToEndIntegration(unittest.TestCase):
    def test_sdk_check_cli_passes_all_six_builtin_plugins(self) -> None:
        plugin_dirs = sorted(p for p in PLUGINS_DIR.iterdir() if p.is_dir() and (p / "manifest.json").is_file())
        self.assertEqual(len(plugin_dirs), 6)
        for pdir in plugin_dirs:
            proc = subprocess.run(
                [sys.executable, str(SDK_DIR / "check.py"), str(pdir)],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f"{pdir.name}: {proc.stderr} {proc.stdout}")
            rep = json.loads(proc.stdout)
            self.assertEqual(rep["warnings"], [], rep)

    def test_cli_plugin_check_list_and_inspect(self) -> None:
        def _cli(*args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, "-m", "heliostat", *args],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                check=False,
            )

        r_chk = _cli("plugin", "check", "plugins")
        self.assertEqual(r_chk.returncode, 0, r_chk.stderr + r_chk.stdout)
        chk = json.loads(r_chk.stdout)
        self.assertTrue(chk["all_ok"])
        self.assertEqual(chk["checked_count"], 6)

        r_lst = _cli("plugin", "list")
        self.assertEqual(r_lst.returncode, 0, r_lst.stderr)
        lst = json.loads(r_lst.stdout)
        self.assertEqual(lst["count"], 6)

        for name in ("colab_auth", "colab_single_rollover", "deploy_basalt", "deploy_llamacpp", "eval_telemetry", "autotune-experts"):
            r_ins = _cli("plugin", "inspect", f"plugins/{name}")
            self.assertEqual(r_ins.returncode, 0, f"{name}: {r_ins.stderr} {r_ins.stdout}")
            ins = json.loads(r_ins.stdout)
            self.assertTrue(ins["ok"], ins)
            self.assertEqual(ins["view_errors"], [])

    def test_create_test_host_and_full_web_panel_loopback(self) -> None:
        check_mod = _load_sdk("check", "check.py")
        testing_mod = _load_sdk("testing", "testing.py")

        host = testing_mod.create_test_host()
        loaded = host.load_plugins_from_dir(PLUGINS_DIR)
        self.assertEqual(len(loaded), 6)
        self.assertTrue(all(p["status"] == "active" for p in loaded))

        # Every rendered view must satisfy strict SDK view checks
        for entry in host.render_views():
            self.assertTrue(entry["valid"], entry)
            check_mod.check_view(entry["view"])

        server = create_server(host, "127.0.0.1", 0)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{port}"

            def _get(path: str):
                with urllib.request.urlopen(base + path) as resp:
                    return resp.status, resp.read().decode("utf-8")

            def _post(path: str, payload: dict):
                req = urllib.request.Request(
                    base + path,
                    data=json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))

            st, html = _get("/")
            self.assertEqual(st, 200)
            self.assertIn("Heliostat", html)

            st, health_raw = _get("/health")
            self.assertEqual(st, 200)
            self.assertEqual(json.loads(health_raw)["plugins"], 6)

            st, auth = _post("/api/actions/colab-auth/begin_oauth", {"account_hint": "owner-ultra-20x"})
            self.assertEqual(st, 200)
            self.assertEqual(auth["result"]["balance_cu_observed"], "NA")

            st, plan = _post("/api/actions/deploy-basalt/plan_deploy", {"sku": "G4", "pack": "stq-1.75bpw"})
            self.assertEqual(st, 200)
            self.assertFalse(plan["result"]["paid_actions_executed"])

            st, ready = _post("/api/actions/deploy-basalt/mark_ready", {"sku": "G4"})
            self.assertEqual(st, 200)
            self.assertEqual(ready["result"]["status"], "ready")

            st, chat = _post("/v1/chat/completions", {"model": "deepseek-v4.1-flash-1214-uncensored", "messages": []})
            self.assertEqual(st, 200)
            self.assertEqual(chat["object"], "chat.completion")

            st, rel = _post("/api/plugins/deploy-basalt/reload", {})
            self.assertEqual(st, 200)
            self.assertTrue(rel["ok"])
            self.assertEqual(rel["plugin"]["status"], "active")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
