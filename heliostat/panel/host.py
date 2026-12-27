# SPDX-License-Identifier: MPL-2.0
from contextlib import contextmanager
from dataclasses import dataclass
from threading import RLock
from time import monotonic

API = {"auth": ("usage", "execute"), "scheduler": ("choose",),
       "deploy": ("deploy", "healthy", "chat"), "telemetry": ("record", "snapshot")}


@dataclass(frozen=True)
class Manifest:
    name: str
    kind: str
    version: str
    api: int = 1


class Plugin:
    def start(self):
        pass

    def close(self):
        pass


class Host:
    """Swap plugins atomically; drain existing calls before closing old instances."""
    def __init__(self):
        self.lock = RLock()
        self.active = {}
        self.refs = {}

    def install(self, plugin):
        m = plugin.manifest
        if not isinstance(m, Manifest) or m.api != 1 or not m.name or not m.version or m.kind not in API:
            raise ValueError("unsupported manifest")
        if not all(callable(getattr(plugin, k, None)) for k in (*API[m.kind], "start", "close")):
            raise ValueError("missing methods")
        with self.lock:
            if id(plugin) in self.refs:
                raise ValueError("use a fresh instance")
            try:
                plugin.start()
            except Exception:
                plugin.close()
                raise
            old = self.active.get(m.kind)
            self.active[m.kind] = plugin
            self.refs[id(plugin)] = 1
            if old is not None:
                self._release(old)

    def _release(self, plugin):
        self.refs[id(plugin)] -= 1
        if not self.refs[id(plugin)]:
            del self.refs[id(plugin)]
            plugin.close()

    def remove(self, kind):
        with self.lock:
            self._release(self.active.pop(kind))

    @contextmanager
    def lease(self, *kinds):
        with self.lock:
            plugins = [self.active[k] for k in kinds]
            for p in plugins:
                self.refs[id(p)] += 1
        try:
            yield plugins
        finally:
            with self.lock:
                for p in plugins:
                    self._release(p)

    def chat(self, payload):
        if not isinstance(payload, dict) or payload.get("stream") or not isinstance(payload.get("messages"), list) or not payload["messages"]:
            raise ValueError("non-streaming messages required")
        with self.lease(*API) as (auth, scheduler, runtime, telemetry):
            started = monotonic()
            tokens = None
            ok = False
            try:
                session = scheduler.choose(lambda s: runtime.healthy(auth, s))
                result = runtime.chat(auth, session, payload)
                tokens = result.get("usage", {}).get("completion_tokens")
                ok = True
                return result
            finally:
                telemetry.record({"ok": ok, "seconds": monotonic()-started, "tokens": tokens})
