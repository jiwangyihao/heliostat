#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Lightweight HTTP server for Heliostat Control Panel & OpenAI-compatible gateway."""

from __future__ import annotations

import argparse
import json
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from host.runtime import PluginHost

STATIC_INDEX = Path(__file__).resolve().parent / "static" / "index.html"
DEFAULT_PLUGINS_DIR = Path(__file__).resolve().parents[1] / "plugins"


def make_handler(host: PluginHost) -> type[BaseHTTPRequestHandler]:
    class HeliostatHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # quiet in unit tests
            return

        def _send_json(self, payload: Any, status: int = HTTPStatus.OK) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or 0)
            if not 0 <= length <= 8 * 1024 * 1024:
                raise ValueError("invalid length")
            if length == 0:
                return {}
            body = self.rfile.read(length)
            data = json.loads(body)
            if not isinstance(data, dict):
                raise ValueError("expected JSON object")
            return data

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            if path in ("/", "/index.html"):
                if STATIC_INDEX.is_file():
                    html = STATIC_INDEX.read_bytes()
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(html)))
                    self.end_headers()
                    self.wfile.write(html)
                    return
                self._send_json({"error": "missing_index_html"}, HTTPStatus.NOT_FOUND)
                return

            if path == "/api/autotune/status":
                res = host.invoke_action("autotune-experts", "status", {})
                self._send_json(res, 200 if res["ok"] else 400)
                return
            if path == "/api/telemetry/experts":
                domain = parse_qs(parsed.query).get("domain", ["all"])[0]
                res = host.invoke_action("eval-telemetry", "expert_profile", {"domain": domain})
                self._send_json(res.get("result", res), 200 if res.get("ok") else 400)
                return
            if path == "/health":
                self._send_json({"ok": True, "ts": round(time.time(), 3), "plugins": len(host.status_snapshot()["plugins"])})
                return
            if path == "/api/status":
                self._send_json(host.status_snapshot())
                return
            if path == "/api/plugins":
                self._send_json({"plugins": host.status_snapshot()["plugins"]})
                return
            if path == "/api/views":
                self._send_json({"views": host.render_views()})
                return
            if path == "/v1/models":
                self._send_json(host.openai_models())
                return

            self._send_json({"error": "not_found", "path": path}, HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            if path == "/api/telemetry/experts":
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    length = 0
                if not 0 < length <= 246784 or self.headers.get_content_type() != "application/octet-stream":
                    self._send_json({"ok": False}, 400)
                    return
                res = host.invoke_action("eval-telemetry", "expert_delta", {
                    "domain": self.headers.get("X-Expert-Domain"), "packet": self.rfile.read(length)})
                self._send_json({"ok": bool(res.get("ok"))}, 200 if res.get("ok") else 400)
                return
            try:
                body = self._read_json()
            except (ValueError, RecursionError):
                self._send_json({"ok": False, "error": "invalid_json"}, HTTPStatus.BAD_REQUEST)
                return

            routes = {
                "/api/deploy": ("deploy-basalt", "plan_deploy"),
                **{f"/api/autotune/{name}": ("autotune-experts", name)
                   for name in ("plan", "approve", "commit", "rollback")},
            }
            if path in routes:
                res = host.invoke_action(*routes[path], body)
                self._send_json(res, 200 if res["ok"] else 400)
                return

            if path.startswith("/api/actions/"):
                parts = [p for p in path.split("/") if p]
                if len(parts) == 4:
                    _, _, plugin_id, action_id = parts
                    res = host.invoke_action(plugin_id, action_id, body)
                    self._send_json(res, HTTPStatus.OK if res.get("ok") else HTTPStatus.BAD_REQUEST)
                    return

            if path.startswith("/api/plugins/") and path.endswith("/reload"):
                parts = [p for p in path.split("/") if p]
                if len(parts) == 4:
                    plugin_id = parts[2]
                    try:
                        info = host.reload_plugin(plugin_id)
                        ok = info["status"] == "active"
                        self._send_json({"ok": ok, "plugin": info}, 200 if ok else 400)
                    except (ValueError, ImportError, SyntaxError, OSError) as exc:
                        self._send_json({"ok": False, "error": type(exc).__name__}, 400)
                    except KeyError:
                        self._send_json({"ok": False, "error": f"plugin_not_found:{plugin_id}"}, HTTPStatus.NOT_FOUND)
                    return

            if path == "/v1/chat/completions":
                backends = [b for b in host.active_backends() if b.get("status") == "ready"]
                if not backends:
                    self._send_json(
                        {
                            "error": {
                                "message": "No active Colab runtime deployed yet. Sign in and click Deploy in the panel first.",
                                "type": "service_unavailable",
                            }
                        },
                        HTTPStatus.SERVICE_UNAVAILABLE,
                    )
                    return
                active = backends[0]
                self._send_json({
                    "id": f"chatcmpl-local-{int(time.time())}",
                    "object": "chat.completion",
                    "model": body.get("model", active.get("model_id", "deepseek-v4.1-flash-1214-uncensored")),
                    "routed_backend": active.get("endpoint_url", "http://127.0.0.1:8080"),
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": f"[gateway-ready-stub] routed to {active.get('plugin_id')} ({active.get('sku', 'G4')})",
                            },
                            "finish_reason": "stop",
                        }
                    ],
                })
                return

            self._send_json({"error": "not_found", "path": path}, HTTPStatus.NOT_FOUND)

    return HeliostatHandler


def create_server(host: PluginHost, bind_host: str = "127.0.0.1", port: int = 8787) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((bind_host, port), make_handler(host))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Heliostat Control Panel & Plugin Host Server (local loopback default).")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--plugins-dir", type=Path, default=DEFAULT_PLUGINS_DIR)
    args = parser.parse_args(argv)

    plugin_host = PluginHost()
    plugin_host.load_plugins_from_dir(args.plugins_dir)
    server = create_server(plugin_host, args.host, args.port)
    print(f"Heliostat Control Panel listening on http://{args.host}:{args.port} (loaded {len(plugin_host.status_snapshot()['plugins'])} plugins)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
