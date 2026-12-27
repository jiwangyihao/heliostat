# SPDX-License-Identifier: MPL-2.0
import argparse
import json
import os
import secrets
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

from .host import Host
from .plugins import Colab, Pool, Runtime, Metrics


def create_host(sessions, script, provider=None):
    host = Host()
    for plugin in (provider or Colab(), Pool(sessions), Runtime(script), Metrics()):
        host.install(plugin)
    return host


def dispatch(host, path, data):
    if path == "/v1/chat/completions":
        return host.chat(data)
    with host.lease("auth", "scheduler", "deploy", "telemetry") as (auth, pool, runtime, metrics):
        if path == "/usage":
            return {"colab_usage": auth.usage()}
        if path == "/health":
            return {"sessions": {s: runtime.healthy(auth, s) for s in list(pool.sessions)}}
        if path == "/status":
            return {"sessions": list(pool.sessions), "events": metrics.snapshot(),
                    "plugins": [p.manifest.name for p in (auth, pool, runtime, metrics)]}
        if path == "/deploy" and data.get("session") in pool.sessions:
            session = data["session"]
            if not runtime.healthy(auth, session):
                runtime.deploy(auth, session)
            if not runtime.healthy(auth, session):
                raise RuntimeError("not ready")
            return {"session": session, "healthy": True}
    raise ValueError("unknown action or session")


def handler(host, key):
    deployment = Lock()

    class Handler(BaseHTTPRequestHandler):
        def reply(self, code, obj):
            body = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path != "/":
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("X-Frame-Options", "DENY")
            self.end_headers()
            self.wfile.write(Path(__file__).with_name("index.html").read_bytes())

        def do_POST(self):
            if not secrets.compare_digest(self.headers.get("Authorization", "").encode(), b"Bearer " + key.encode()):
                return self.reply(401, {"error": "panel key required"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 1048576:
                    raise ValueError()
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError()
                if self.path == "/deploy":
                    if not deployment.acquire(False):
                        return self.reply(409, {"error": "deployment in progress"})
                    try:
                        result = dispatch(host, self.path, data)
                    finally:
                        deployment.release()
                else:
                    result = dispatch(host, self.path, data)
                self.reply(200, result)
            except ValueError:
                self.reply(400, {"error": "invalid request or session"})
            except (KeyError, RuntimeError, OSError, subprocess.SubprocessError):
                self.reply(503, {"error": "Check Colab CLI authorization, session and engine log"})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--session", action="append", required=True)
    parser.add_argument("--script", type=Path, default=Path(__file__).with_name("launch.py"))
    args = parser.parse_args()
    key = os.environ.get("HELIOSTAT_PANEL_KEY")
    if not key or len(key) < 24:
        parser.error("set HELIOSTAT_PANEL_KEY to a random local key (24+ characters)")
    host = create_host(args.session, args.script.read_text())
    with ThreadingHTTPServer(("127.0.0.1", 8190), handler(host, key)) as server:
        print("http://127.0.0.1:8190")
        server.serve_forever()


if __name__ == "__main__":
    main()
