# SPDX-License-Identifier: MPL-2.0
import base64
import json
import re
import subprocess
from collections import deque
from threading import Lock
from .host import Plugin, Manifest

GENERATION_SECONDS = 4 * 60 * 60


class Colab(Plugin):
    manifest = Manifest("plugin-colab-auth", "auth", "1")

    def __init__(self, run=subprocess.run):
        self.run = run

    def call(self, args, source="", *, timeout=600):
        return self.run(["colab", *args], input=source, capture_output=True, text=True,
                        check=True, timeout=timeout).stdout

    def usage(self):
        return self.call(["usage"])

    def execute(self, session, source, *, timeout=None):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", session) or session.startswith("-"):
            raise ValueError("invalid session")
        args = ["exec", "-s", session]
        if timeout is not None:
            args.extend(["--timeout", str(timeout)])
        text = self.call(args, source, timeout=timeout or 600)
        for line in reversed(text.splitlines()):
            if line.startswith("PANEL_RESULT:"):
                return json.loads(line.partition(":")[2])
        raise RuntimeError("no runtime response")


class Pool(Plugin):
    manifest = Manifest("healthy-rotation", "scheduler", "1")

    def __init__(self, sessions):
        self.sessions = deque(sessions)
        self.lock = Lock()

    def choose(self, healthy):
        with self.lock:
            order = list(self.sessions)
            self.sessions.rotate(-1)
        for session in order:
            if healthy(session):
                return session
        raise RuntimeError("no healthy runtime")


class Metrics(Plugin):
    manifest = Manifest("request-events", "telemetry", "1")

    def __init__(self):
        self.events = deque(maxlen=100)
        self.lock = Lock()

    def record(self, event):
        with self.lock:
            self.events.append(event)

    def snapshot(self):
        with self.lock:
            return list(self.events)


class Runtime(Plugin):
    manifest = Manifest("loopback-openai", "deploy", "1")

    def __init__(self, script):
        self.script = script

    def deploy(self, auth, session):
        if not self.script:
            raise RuntimeError("no deployment script configured")
        return auth.execute(session, self.script + "\nprint('PANEL_RESULT:true')\n")

    def healthy(self, auth, session):
        try:
            return auth.execute(session, "import urllib.request as u\nwith u.urlopen('http://127.0.0.1:8189/health',timeout=3) as r: print('PANEL_RESULT:true')") is True
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            return False

    def chat(self, auth, session, payload):
        data = base64.b64encode(json.dumps(payload).encode()).decode()
        source = ("import base64, json, urllib.request as u\n"
                  f"_request=u.Request('http://127.0.0.1:8189/v1/chat/completions',base64.b64decode({data!r}),"
                  "{'Content-Type':'application/json'})\n"
                  f"with u.urlopen(_request,timeout={GENERATION_SECONDS}) as r: print('PANEL_RESULT:'+json.dumps(json.load(r)))")
        return auth.execute(session, source, timeout=GENERATION_SECONDS)
