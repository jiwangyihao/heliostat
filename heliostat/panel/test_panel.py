# SPDX-License-Identifier: MPL-2.0
import unittest
from types import SimpleNamespace
from .__main__ import create_host, dispatch
from .plugins import Colab, Pool, Metrics
from .host import Manifest


class Fake(Colab):
    def __init__(self):
        self.live = set()
        self.deploys = 0

    def execute(self, session, source, *, timeout=None):
        compile(source, "remote", "exec")
        if "chat/completions" in source:
            return {"session": session, "usage": {"completion_tokens": 7}}
        if "health" in source:
            return session in self.live
        self.deploys += 1
        self.live.add(session)
        return True


class PanelTests(unittest.TestCase):
    def setUp(self):
        self.auth = Fake()
        self.host = create_host(["a", "b"], "print(42)", self.auth)

    def test_drain(self):
        with self.host.lease("telemetry") as (old,):
            self.host.install(Metrics())
            self.assertIn(id(old), self.host.refs)
        self.assertNotIn(id(old), self.host.refs)
        self.host.remove("telemetry")
        self.assertNotIn("telemetry", self.host.active)

    def test_invalid_plugin(self):
        with self.assertRaises(ValueError):
            self.host.install(SimpleNamespace(manifest=Manifest("bad", "auth", "1")))
        self.assertIs(self.host.active["auth"], self.auth)

    def test_deploy(self):
        for _ in range(2):
            self.assertTrue(dispatch(self.host, "/deploy", {"session": "a"})["healthy"])
        self.assertEqual(self.auth.deploys, 1)
        with self.assertRaises(ValueError):
            dispatch(self.host, "/deploy", {"session": "elsewhere"})

    def test_health_failover(self):
        self.auth.live.add("b")
        result = self.host.chat({"messages": [{"content": "hello"}]})
        self.assertEqual(result["session"], "b")
        event = dispatch(self.host, "/status", {})["events"][0]
        self.assertEqual(event["tokens"], 7)
        self.assertNotIn("hello", str(event))

    def test_chat_timeouts(self):
        from .plugins import Runtime
        def run(args, **kw):
            self.assertEqual(args[-2:], ["--timeout", "14400"])
            self.assertEqual(kw["timeout"], 14400)
            self.assertIn("timeout=14400", kw["input"])
            return SimpleNamespace(stdout="PANEL_RESULT:true")
        self.assertTrue(Runtime(None).chat(Colab(run), "a", {}))

    def test_cli(self):
        calls = []
        def run(args, **kw):
            calls.append(args)
            return SimpleNamespace(stdout="PANEL_RESULT:true")
        auth = Colab(run)
        self.assertTrue(auth.execute("a", "pass"))
        self.assertEqual(calls, [["colab", "exec", "-s", "a"]])
        with self.assertRaises(ValueError):
            auth.execute("--session", "pass")

    def test_rotation(self):
        pool = Pool(["a", "b"])
        self.assertEqual([pool.choose(bool) for _ in range(3)], ["a", "b", "a"])
