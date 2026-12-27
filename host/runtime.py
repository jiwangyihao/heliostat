# SPDX-License-Identifier: MPL-2.0
"""Crash-isolated hot-pluggable PluginHost, event/telemetry bus, and OpenAI gateway registry."""

from __future__ import annotations

import importlib.util
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from types import ModuleType
from typing import Any, Callable

from host.manifest import ManifestError, load_manifest, validate_config, validate_view_node


class HostContext:
    """Per-plugin capability-scoped context injected into `apply(ctx)`."""

    def __init__(self, host: PluginHost, plugin_id: str, manifest: dict[str, Any], config: dict[str, Any]) -> None:
        self._host = host
        self.plugin_id = plugin_id
        self.manifest = manifest
        self.config = config
        self.state: dict[str, Any] = {}

    def register_action(self, action_id: str, handler: Callable[[dict[str, Any]], Any]) -> None:
        self._host._register_action(self.plugin_id, action_id, handler)

    def register_view(self, panel_id: str, renderer: Callable[[], dict[str, Any]]) -> None:
        self._host._register_view(self.plugin_id, panel_id, renderer)

    def register_backend(self, provider: Callable[[], dict[str, Any] | None]) -> None:
        self._host._register_backend(self.plugin_id, provider)

    def on(self, topic: str, listener: Callable[[dict[str, Any]], Any]) -> None:
        self._host._subscribe(self.plugin_id, topic, listener)

    def emit(self, topic: str, payload: dict[str, Any]) -> None:
        self._host.emit(topic, payload, source=self.plugin_id)

    def record_metric(self, name: str, value: float | int | str, labels: dict[str, str] | None = None) -> None:
        self._host.record_metric(name, value, labels=labels, source=self.plugin_id)


@dataclass
class LoadedPlugin:
    plugin_id: str
    plugin_dir: Path
    manifest: dict[str, Any]
    config: dict[str, Any]
    module: ModuleType
    ctx: HostContext
    loaded_at_unix: float = field(default_factory=time.time)
    status: str = "active"
    last_error: str | None = None


class PluginHost:
    """Minimal hot-pluggable plugin host kernel with OpenAI gateway routing & telemetry bus."""

    def __init__(self) -> None:
        self._plugins: dict[str, LoadedPlugin] = {}
        self._actions: dict[tuple[str, str], Callable[[dict[str, Any]], Any]] = {}
        self._views: dict[tuple[str, str], Callable[[], dict[str, Any]]] = {}
        self._backends: dict[str, Callable[[], dict[str, Any] | None]] = {}
        self._listeners: dict[str, list[tuple[str, Callable[[dict[str, Any]], Any]]]] = {}
        self._events: list[dict[str, Any]] = []
        self._metrics: dict[str, dict[str, Any]] = {}

    def _register_action(self, plugin_id: str, action_id: str, handler: Callable[[dict[str, Any]], Any]) -> None:
        self._actions[(plugin_id, action_id)] = handler

    def _register_view(self, plugin_id: str, panel_id: str, renderer: Callable[[], dict[str, Any]]) -> None:
        self._views[(plugin_id, panel_id)] = renderer

    def _register_backend(self, plugin_id: str, provider: Callable[[], dict[str, Any] | None]) -> None:
        self._backends[plugin_id] = provider

    def _subscribe(self, plugin_id: str, topic: str, listener: Callable[[dict[str, Any]], Any]) -> None:
        self._listeners.setdefault(topic, []).append((plugin_id, listener))

    def _clear_plugin_registrations(self, plugin_id: str) -> None:
        for key in [k for k in self._actions if k[0] == plugin_id]:
            del self._actions[key]
        for key in [k for k in self._views if k[0] == plugin_id]:
            del self._views[key]
        self._backends.pop(plugin_id, None)
        for topic in list(self._listeners.keys()):
            self._listeners[topic] = [(pid, fn) for pid, fn in self._listeners[topic] if pid != plugin_id]

    def _import_entry(self, plugin_id: str, entry_path: Path) -> ModuleType:
        mod_name = f"heliostat_plugin_{plugin_id.replace('-', '_')}_{int(time.time() * 1e6)}"
        spec = importlib.util.spec_from_file_location(mod_name, str(entry_path))
        if spec is None or spec.loader is None:
            raise ManifestError(f"cannot load plugin entry {entry_path}")
        module = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = module
        spec.loader.exec_module(module)
        return module

    def load_plugin(self, plugin_dir: Path, config: dict[str, Any] | None = None) -> dict[str, Any]:
        """Validate manifest + config, load module, and run `apply(ctx)`."""
        plugin_dir = plugin_dir.resolve()
        manifest = load_manifest(plugin_dir)
        plugin_id = manifest["id"]
        validated_cfg = validate_config(manifest["config_schema"], config)

        if plugin_id in self._plugins:
            self.unload_plugin(plugin_id)

        entry_path = (plugin_dir / manifest["entry"]).resolve()
        module = self._import_entry(plugin_id, entry_path)
        apply_fn = getattr(module, "apply", None)
        if not callable(apply_fn):
            raise ManifestError(f"plugin {plugin_id!r} entry does not export callable apply(ctx)")

        ctx = HostContext(self, plugin_id, manifest, validated_cfg)
        record = LoadedPlugin(
            plugin_id=plugin_id,
            plugin_dir=plugin_dir,
            manifest=manifest,
            config=validated_cfg,
            module=module,
            ctx=ctx,
        )
        self._plugins[plugin_id] = record
        try:
            apply_fn(ctx)
        except Exception as exc:  # isolate plugin startup errors from host
            self._clear_plugin_registrations(plugin_id)
            record.status = "error"
            record.last_error = f"{type(exc).__name__}: {exc}"
            self.emit("plugin.error", {"plugin_id": plugin_id, "error": record.last_error}, source="host")
            return self.plugin_info(plugin_id)

        self.emit("plugin.loaded", {"plugin_id": plugin_id, "version": manifest["version"]}, source="host")
        return self.plugin_info(plugin_id)

    def unload_plugin(self, plugin_id: str) -> bool:
        """Gracefully dispose and unload a loaded plugin."""
        record = self._plugins.pop(plugin_id, None)
        if record is None:
            return False
        dispose_fn = getattr(record.module, "dispose", None)
        if callable(dispose_fn):
            try:
                dispose_fn(record.ctx)
            except Exception as exc:
                self.emit("plugin.dispose_error", {"plugin_id": plugin_id, "error": str(exc)}, source="host")
        self._clear_plugin_registrations(plugin_id)
        self.emit("plugin.unloaded", {"plugin_id": plugin_id}, source="host")
        return True

    def reload_plugin(self, plugin_id: str, config: dict[str, Any] | None = None) -> dict[str, Any]:
        """Hot-reload an existing plugin cleanly from disk."""
        record = self._plugins.get(plugin_id)
        if record is None:
            raise KeyError(f"plugin not loaded: {plugin_id}")
        plugin_dir = record.plugin_dir
        effective_cfg = record.config if config is None else config
        self.unload_plugin(plugin_id)
        return self.load_plugin(plugin_dir, config=effective_cfg)

    def load_plugins_from_dir(self, plugins_root: Path, configs: dict[str, dict[str, Any]] | None = None) -> list[dict[str, Any]]:
        """Discover and load all subdirectories containing `manifest.json` in deterministic order."""
        results: list[dict[str, Any]] = []
        if not plugins_root.is_dir():
            return results
        cfg_map = configs or {}
        for child in sorted(plugins_root.iterdir()):
            if child.is_dir() and (child / "manifest.json").is_file():
                try:
                    raw = load_manifest(child)
                    pid = raw["id"]
                    results.append(self.load_plugin(child, config=cfg_map.get(pid)))
                except Exception as exc:
                    results.append({"id": child.name, "status": "error", "last_error": f"{type(exc).__name__}: {exc}"})
        return results

    def emit(self, topic: str, payload: dict[str, Any], *, source: str = "host") -> None:
        event = {"ts": round(time.time(), 3), "topic": topic, "source": source, "payload": payload}
        self._events.append(event)
        if len(self._events) > 200:
            self._events = self._events[-200:]
        for plugin_id, listener in list(self._listeners.get(topic, [])):
            try:
                listener(event)
            except Exception as exc:
                if plugin_id in self._plugins:
                    self._plugins[plugin_id].last_error = f"listener({topic}): {exc}"

    def record_metric(
        self,
        name: str,
        value: float | int | str,
        *,
        labels: dict[str, str] | None = None,
        source: str = "host",
    ) -> None:
        self._metrics[name] = {
            "name": name,
            "value": value,
            "labels": labels or {},
            "source": source,
            "ts": round(time.time(), 3),
        }

    def invoke_action(self, plugin_id: str, action_id: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        """Invoke a plugin action with crash isolation."""
        handler = self._actions.get((plugin_id, action_id))
        if handler is None:
            return {"ok": False, "error": f"action not found: {plugin_id}/{action_id}"}
        try:
            result = handler(dict(params or {}))
            return {"ok": True, "plugin_id": plugin_id, "action_id": action_id, "result": result}
        except Exception as exc:
            if plugin_id in self._plugins:
                self._plugins[plugin_id].last_error = f"action({action_id}): {exc}"
            return {"ok": False, "plugin_id": plugin_id, "action_id": action_id, "error": f"{type(exc).__name__}: {exc}"}

    def render_views(self) -> list[dict[str, Any]]:
        """Render and validate all registered declarative plugin UI panels."""
        out: list[dict[str, Any]] = []
        for (plugin_id, panel_id), renderer in sorted(self._views.items()):
            try:
                view = renderer()
                errs = validate_view_node(view)
                out.append({
                    "plugin_id": plugin_id,
                    "panel_id": panel_id,
                    "valid": len(errs) == 0,
                    "errors": errs,
                    "view": view,
                })
            except Exception as exc:
                out.append({
                    "plugin_id": plugin_id,
                    "panel_id": panel_id,
                    "valid": False,
                    "errors": [f"{type(exc).__name__}: {exc}"],
                    "view": None,
                })
        return out

    def active_backends(self) -> list[dict[str, Any]]:
        """Collect currently registered inference endpoints from scheduler/deploy plugins."""
        endpoints: list[dict[str, Any]] = []
        for plugin_id, provider in sorted(self._backends.items()):
            try:
                info = provider()
                if isinstance(info, dict):
                    endpoints.append({"plugin_id": plugin_id, **info})
            except Exception:
                continue
        return endpoints

    def openai_models(self) -> dict[str, Any]:
        """Return OpenAI-compatible `/v1/models` list from active backends."""
        models = []
        for ep in self.active_backends():
            model_id = ep.get("model_id", "deepseek-v4.1-flash-1214-uncensored")
            models.append({
                "id": model_id,
                "object": "model",
                "owned_by": ep.get("plugin_id", "heliostat"),
                "status": ep.get("status", "standby"),
            })
        if not models:
            models.append({
                "id": "deepseek-v4.1-flash-1214-uncensored",
                "object": "model",
                "owned_by": "heliostat-host",
                "status": "no_active_runtime_deployed",
            })
        return {"object": "list", "data": models}

    def plugin_info(self, plugin_id: str) -> dict[str, Any]:
        rec = self._plugins[plugin_id]
        return {
            "id": rec.plugin_id,
            "name": rec.manifest["name"],
            "version": rec.manifest["version"],
            "kind": rec.manifest["kind"],
            "license": rec.manifest["license"],
            "capabilities": rec.manifest["capabilities"],
            "status": rec.status,
            "last_error": rec.last_error,
            "actions": [aid for pid, aid in self._actions if pid == plugin_id],
            "panels": [vid for pid, vid in self._views if pid == plugin_id],
        }

    def status_snapshot(self) -> dict[str, Any]:
        return {
            "schema_version": "heliostat-host-status-v1",
            "plugins": [self.plugin_info(pid) for pid in sorted(self._plugins)],
            "backends": self.active_backends(),
            "metrics": dict(self._metrics),
            "recent_events": self._events[-20:],
        }
