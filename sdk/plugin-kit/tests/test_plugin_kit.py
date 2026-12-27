# SPDX-License-Identifier: MPL-2.0
import importlib
import json
import tempfile
import unittest
from pathlib import Path
from contextlib import redirect_stdout, redirect_stderr
from io import StringIO

kit = importlib.import_module("sdk.plugin-kit.check")
views = importlib.import_module("sdk.plugin-kit.views")
factory = importlib.import_module("sdk.plugin-kit.testing")


class KitTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.m = dict(id="test-demo", name="Demo", version="1.0.0", license="MPL-2.0",
                      entry="plugin.py", kind="eval", capabilities=["ui.panel"],
                      contributes={"panels": [{"id": "demo"}]},
                      config_schema={"type": "object", "properties": {"n": {"type": "integer", "default": 7}}})
        self.entry = self.root / "plugin.py"
        self.entry.write_text("def apply(ctx): ctx.register_view('demo', lambda: dict(type='metric', label='n', value=ctx.config['n']))")

    def run_check(self, *args):
        (self.root / "manifest.json").write_text(json.dumps(self.m))
        with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            return kit.main([str(self.root), *map(str, args)])

    def test_static_only(self):
        self.entry.write_text("raise RuntimeError()" + chr(10) + "def apply(ctx): pass")
        self.assertEqual(self.run_check(), 0)
        self.entry.write_text("pass")
        self.assertEqual(self.run_check(), 2)

    def test_config(self):
        cfg = self.root / "cfg"
        self.assertEqual(self.run_check("--config", cfg), 3)
        cfg.write_text(json.dumps({"unknown": True}))
        self.assertEqual(self.run_check("--config", cfg), 1)
        cfg.write_text(json.dumps({"n": True}))
        self.assertEqual(self.run_check("--config", cfg), 2)

    def test_entry(self):
        self.m["entry"] = "../plugin.py"
        self.assertEqual(self.run_check(), 2)

    def test_views(self):
        kit.check_view(views.stack([views.row([views.text("ok"), views.badge("ok", "green")]),
                                   views.table([], []), views.actions([]), views.metric("n", 7)]))
        with self.assertRaises(ValueError):
            kit.check_view(views.stack([views.progress("n", 101)]))

    def test_lifecycle(self):
        self.assertEqual(self.run_check(), 0)
        host = factory.createTestHost()
        host.load_plugin(self.root)
        host.reload_plugin("test-demo")
        self.assertEqual(host.render_views()[0]["view"]["value"], 7)
        self.assertTrue(host.unload_plugin("test-demo"))
        self.assertEqual(host.render_views(), [])
