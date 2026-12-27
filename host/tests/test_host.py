# SPDX-License-Identifier: MPL-2.0
"""Offline unit tests for Heliostat minimal plugin host & local HTTP panel."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT))

from host.manifest import ManifestError, load_manifest, validate_config, validate_view_node  # noqa: E402
from host.runtime import PluginHost  # noqa: E402
from host.web_server import create_server  # noqa: E402


def _write_demo_plugin(root: Path, plugin_id: str = "demo-auth", body: str | None = None) -> Path:
    pdir = root / plugin_id
    pdir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "id": plugin_id,
        "name": "Demo Auth Plugin",
        "version": "0.1.0",
        "license": "MPL-2.0",
        "entry": "plugin.py",
        "kind": "auth",
        "capabilities": ["auth.colab", "ui.panel"],
        "contributes": {
            "actions": [{"id": "ping", "label": "Ping"}],
            "panels": [{"id": "main", "title": "Demo Panel"}],
        },
        "config_schema": {
            "type": "object",
            "properties": {
                "greeting": {"type": "string", "default": "hello"},
                "retries": {"type": "integer", "default": 3},
            },
            "required": ["greeting"],
        },
    }
    (pdir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (pdir / "plugin.py").write_text(
        body
        or """
def apply(ctx):
    ctx.state["disposed"] = False
    ctx.record_metric("demo_ready", 1)
    ctx.register_action("ping", lambda params: {"msg": ctx.config["greeting"], "echo": params})
    ctx.register_view("main", lambda: {
        "type": "stack",
        "children": [
            {"type": "metric", "label": "Status", "value": "ready"},
            {"type": "progress", "label": "Warmup", "percent": 100},
        ],
    })
    ctx.register_backend(lambda: {"status": "ready", "sku": "G4", "model_id": "deepseek-v4.1-flash-1214-uncensored"})

def dispose(ctx):
    ctx.state["disposed"] = True
""",
        encoding="utf-8",
    )
    return pdir


class TestPluginHost(unittest.TestCase):
    def test_manifest_and_config_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pdir = _write_demo_plugin(Path(tmp))
            mf = load_manifest(pdir)
            self.assertEqual(mf["id"], "demo-auth")
            cfg = validate_config(mf["config_schema"], {})
            self.assertEqual(cfg["greeting"], "hello")
            self.assertEqual(cfg["retries"], 3)

            with self.assertRaises(ManifestError):
                validate_config(mf["config_schema"], {"retries": "not-an-int"})

            # Path traversal entry must be rejected
            bad = dict(mf, entry="../escape.py")
            (pdir / "manifest.json").write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(ManifestError):
                load_manifest(pdir)

    def test_hot_load_reload_unload_and_crash_isolation(self) -> None:
        host = PluginHost()
        with tempfile.TemporaryDirectory() as tmp:
            pdir = _write_demo_plugin(Path(tmp))
            info = host.load_plugin(pdir)
            self.assertEqual(info["status"], "active")
            res = host.invoke_action("demo-auth", "ping", {"k": 1})
            self.assertTrue(res["ok"])
            self.assertEqual(res["result"]["msg"], "hello")

            views = host.render_views()
            self.assertEqual(len(views), 1)
            self.assertTrue(views[0]["valid"], views[0]["errors"])

            # Hot reload with new config
            reloaded = host.reload_plugin("demo-auth", config={"greeting": "v2"})
            self.assertEqual(reloaded["status"], "active")
            self.assertEqual(host.invoke_action("demo-auth", "ping")["result"]["msg"], "v2")

            # Broken plugin must be isolated without crashing host
            bad_dir = _write_demo_plugin(
                Path(tmp),
                plugin_id="broken-plug",
                body="def apply(ctx):\n    raise RuntimeError('boom')\n",
            )
            bad_info = host.load_plugin(bad_dir)
            self.assertEqual(bad_info["status"], "error")
            self.assertIn("boom", bad_info["last_error"])
            # Healthy plugin remains unaffected
            self.assertTrue(host.invoke_action("demo-auth", "ping")["ok"])

            self.assertTrue(host.unload_plugin("demo-auth"))
            self.assertFalse(host.invoke_action("demo-auth", "ping")["ok"])

    def test_view_node_validation(self) -> None:
        self.assertEqual(validate_view_node({"type": "text", "value": "ok"}), [])
        self.assertTrue(validate_view_node({"type": "gauge", "value": 1}))
        self.assertTrue(validate_view_node({"type": "progress", "label": "x", "percent": 150}))

    def test_loopback_http_panel_and_openai_gateway(self) -> None:
        host = PluginHost()
        with tempfile.TemporaryDirectory() as tmp:
            pdir = _write_demo_plugin(Path(tmp))
            host.load_plugin(pdir)
            server = create_server(host, "127.0.0.1", 0)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base = f"http://127.0.0.1:{port}"
                with urllib.request.urlopen(f"{base}/") as resp:
                    html = resp.read().decode("utf-8")
                    self.assertIn("Heliostat", html)
                with urllib.request.urlopen(f"{base}/api/status") as resp:
                    status = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(len(status["plugins"]), 1)
                with urllib.request.urlopen(f"{base}/v1/models") as resp:
                    models = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(models["object"], "list")
                    self.assertEqual(models["data"][0]["id"], "deepseek-v4.1-flash-1214-uncensored")

                req = urllib.request.Request(
                    f"{base}/v1/chat/completions",
                    data=json.dumps({"model": "deepseek-v4.1-flash-1214-uncensored", "messages": []}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req) as resp:
                    chat = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(chat["object"], "chat.completion")
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
