# SPDX-License-Identifier: MPL-2.0
"""Declarative plugin manifest & synchronous Config Schema validation."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

PLUGIN_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,47}$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")

ALLOWED_KINDS = frozenset({"auth", "scheduler", "deploy", "eval"})
ALLOWED_CAPABILITIES = frozenset({
    "auth.colab",
    "runtime.colab",
    "scheduler.rollover",
    "scheduler.pool",
    "deploy.recipe",
    "gateway.route",
    "eval.benchmark",
    "telemetry.cu",
    "ui.panel",
})
ALLOWED_VIEW_TYPES = frozenset({"stack", "row", "text", "metric", "progress", "table", "actions", "badge"})


class ManifestError(ValueError):
    """Raised when a plugin manifest or config fails validation."""


def validate_manifest_dict(data: Any, plugin_dir: Path | None = None) -> dict[str, Any]:
    """Validate plugin manifest object and return normalized copy."""
    if not isinstance(data, dict):
        raise ManifestError("manifest.json must be a JSON object")

    for req in ("id", "name", "version", "license", "entry", "kind", "capabilities", "contributes"):
        if req not in data:
            raise ManifestError(f"missing required field: {req}")

    plugin_id = data["id"]
    if not isinstance(plugin_id, str) or not PLUGIN_ID_RE.match(plugin_id):
        raise ManifestError(f"invalid plugin id: {plugin_id!r}")

    if not isinstance(data["name"], str) or not data["name"].strip():
        raise ManifestError("name must be a non-empty string")

    if not isinstance(data["version"], str) or not SEMVER_RE.match(data["version"]):
        raise ManifestError(f"invalid semver version: {data['version']!r}")

    if not isinstance(data["license"], str) or not data["license"].strip():
        raise ManifestError("license must be a non-empty SPDX string")

    entry = data["entry"]
    if not isinstance(entry, str) or not entry.strip() or Path(entry).is_absolute() or ".." in Path(entry).parts:
        raise ManifestError(f"entry must be a safe relative path inside plugin directory: {entry!r}")

    if plugin_dir is not None:
        resolved_root = plugin_dir.resolve()
        resolved_entry = (plugin_dir / entry).resolve()
        try:
            resolved_entry.relative_to(resolved_root)
        except ValueError as exc:
            raise ManifestError(f"entry escapes plugin directory: {entry!r}") from exc
        if not resolved_entry.is_file():
            raise ManifestError(f"entry file not found: {entry!r}")

    kind = data["kind"]
    if kind not in ALLOWED_KINDS:
        raise ManifestError(f"unsupported kind {kind!r}; expected one of {sorted(ALLOWED_KINDS)}")

    caps = data["capabilities"]
    if not isinstance(caps, list) or not all(isinstance(c, str) and c in ALLOWED_CAPABILITIES for c in caps):
        raise ManifestError(f"invalid capabilities: {caps!r}")

    contributes = data["contributes"]
    if not isinstance(contributes, dict):
        raise ManifestError("contributes must be an object")

    for section in ("actions", "panels", "routes"):
        items = contributes.get(section, [])
        if not isinstance(items, list):
            raise ManifestError(f"contributes.{section} must be a list")
        if section in ("actions", "panels"):
            seen: set[str] = set()
            for item in items:
                if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"].strip():
                    raise ManifestError(f"invalid item in contributes.{section}")
                if item["id"] in seen:
                    raise ManifestError(f"duplicate id {item['id']!r} in contributes.{section}")
                seen.add(item["id"])

    cfg_schema = data.get("config_schema", {"type": "object", "properties": {}, "required": []})
    if not isinstance(cfg_schema, dict) or cfg_schema.get("type") != "object":
        raise ManifestError("config_schema must be an object schema with type='object'")

    normalized = dict(data)
    normalized["config_schema"] = cfg_schema
    return normalized


def load_manifest(plugin_dir: Path) -> dict[str, Any]:
    """Load and validate `<plugin_dir>/manifest.json`."""
    manifest_path = plugin_dir / "manifest.json"
    if not manifest_path.is_file():
        raise ManifestError(f"manifest.json not found in {plugin_dir}")
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ManifestError(f"invalid JSON in {manifest_path}: {exc}") from exc
    return validate_manifest_dict(raw, plugin_dir=plugin_dir)


def _check_type(value: Any, expected: str) -> bool:
    if expected == "string":
        return isinstance(value, str)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "array":
        return isinstance(value, list)
    if expected == "object":
        return isinstance(value, dict)
    return True


def validate_config(schema: dict[str, Any], user_config: dict[str, Any] | None = None) -> dict[str, Any]:
    """Synchronously apply schema defaults and validate required/typed fields."""
    props = schema.get("properties", {})
    required = schema.get("required", [])
    cfg = dict(user_config or {})

    for key, spec in props.items():
        if key not in cfg and "default" in spec:
            cfg[key] = spec["default"]

    for req_key in required:
        if req_key not in cfg or cfg[req_key] is None:
            raise ManifestError(f"missing required config field: {req_key!r}")

    for key, value in cfg.items():
        spec = props.get(key)
        if spec is None:
            continue
        expected_type = spec.get("type")
        if expected_type and not _check_type(value, expected_type):
            raise ManifestError(f"config field {key!r} expected type {expected_type!r}, got {type(value).__name__}")
        enum_vals = spec.get("enum")
        if enum_vals is not None and value not in enum_vals:
            raise ManifestError(f"config field {key!r} value {value!r} not in {enum_vals!r}")

    return cfg


def validate_view_node(node: Any) -> list[str]:
    """Validate declarative UI view tree; returns list of diagnostic errors."""
    errors: list[str] = []
    if not isinstance(node, dict):
        return ["view node must be an object"]
    node_type = node.get("type")
    if node_type not in ALLOWED_VIEW_TYPES:
        return [f"unknown view type: {node_type!r}"]
    if node_type in ("stack", "row"):
        children = node.get("children")
        if not isinstance(children, list):
            errors.append(f"{node_type} requires list 'children'")
        else:
            for idx, child in enumerate(children):
                for err in validate_view_node(child):
                    errors.append(f"children[{idx}].{err}")
    elif node_type == "text":
        if not isinstance(node.get("value"), str):
            errors.append("text requires string 'value'")
    elif node_type == "metric":
        if not isinstance(node.get("label"), str) or not isinstance(node.get("value"), (str, int, float)):
            errors.append("metric requires string 'label' and string/number 'value'")
    elif node_type == "progress":
        pct = node.get("percent")
        if not isinstance(node.get("label"), str) or not isinstance(pct, (int, float)) or not (0 <= pct <= 100):
            errors.append("progress requires string 'label' and numeric 'percent' in 0..100")
    elif node_type == "table":
        if not isinstance(node.get("columns"), list) or not isinstance(node.get("rows"), list):
            errors.append("table requires list 'columns' and list 'rows'")
    elif node_type == "actions":
        items = node.get("items")
        if not isinstance(items, list):
            errors.append("actions requires list 'items'")
        else:
            for idx, item in enumerate(items):
                if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not isinstance(item.get("label"), str):
                    errors.append(f"actions.items[{idx}] requires string 'id' and 'label'")
    elif node_type == "badge":
        if not isinstance(node.get("label"), str):
            errors.append("badge requires string 'label'")
    return errors
