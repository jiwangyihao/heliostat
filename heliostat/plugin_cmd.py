# SPDX-License-Identifier: MPL-2.0
"""`heliostat plugin` CLI subcommands backed by sdk/plugin-kit and host."""

from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
SDK_DIR = REPO_ROOT / "sdk" / "plugin-kit"
DEFAULT_PLUGINS_DIR = REPO_ROOT / "plugins"


def _load_sdk_module(name: str, filename: str) -> ModuleType:
    path = SDK_DIR / filename
    spec = importlib.util.spec_from_file_location(f"heliostat_sdk_{name}", str(path))
    if spec is None or spec.loader is None:
        raise OSError(f"cannot load SDK module: {path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _discover_plugin_dirs(target: Path) -> list[Path]:
    if (target / "manifest.json").is_file():
        return [target]
    if target.is_dir():
        return [p for p in sorted(target.iterdir()) if p.is_dir() and (p / "manifest.json").is_file()]
    return []


def cmd_plugin_check(args: argparse.Namespace) -> int:
    target: Path = args.target
    if not target.exists():
        print(json.dumps({"ok": False, "error": "target_not_found"}), file=sys.stderr)
        return 3
    dirs = _discover_plugin_dirs(target)
    if not dirs:
        print(json.dumps({"ok": False, "error": "no_plugin_manifest_found"}), file=sys.stderr)
        return 3

    check_mod = _load_sdk_module("check", "check.py")
    results: list[dict[str, Any]] = []
    worst_code = 0
    for pdir in dirs:
        try:
            rep = check_mod.check_plugin(pdir, args.config, args.view)
            code = 1 if rep.get("warnings") else 0
            results.append({"dir": pdir.name, "ok": True, "exit_code": code, **rep})
            worst_code = max(worst_code, code)
        except (OSError, UnicodeError) as exc:
            results.append({"dir": pdir.name, "ok": False, "exit_code": 3, "error": str(exc)})
            worst_code = max(worst_code, 3)
        except (SyntaxError, ValueError, TypeError, RecursionError) as exc:
            results.append({"dir": pdir.name, "ok": False, "exit_code": 2, "error": str(exc)})
            worst_code = max(worst_code, 2)

    payload = {
        "schema_version": "heliostat-plugin-check-v1",
        "checked_count": len(results),
        "all_ok": worst_code == 0,
        "results": results,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return worst_code


def cmd_plugin_list(args: argparse.Namespace) -> int:
    plugins_dir: Path = args.plugins_dir
    if not plugins_dir.is_dir():
        print(json.dumps({"ok": False, "error": "plugins_dir_not_found"}), file=sys.stderr)
        return 3

    from host.manifest import load_manifest

    items: list[dict[str, Any]] = []
    for pdir in _discover_plugin_dirs(plugins_dir):
        try:
            m = load_manifest(pdir)
            items.append({
                "id": m["id"],
                "name": m["name"],
                "version": m["version"],
                "kind": m["kind"],
                "license": m["license"],
                "capabilities": m["capabilities"],
                "valid": True,
            })
        except Exception as exc:
            items.append({"dir": pdir.name, "valid": False, "error": str(exc)})

    print(json.dumps({"schema_version": "heliostat-plugin-list-v1", "count": len(items), "plugins": items}, ensure_ascii=False, indent=2))
    return 0 if all(x.get("valid") for x in items) else 2


def cmd_plugin_inspect(args: argparse.Namespace) -> int:
    target: Path = args.target
    if not (target / "manifest.json").is_file():
        print(json.dumps({"ok": False, "error": "manifest_not_found"}), file=sys.stderr)
        return 3

    check_mod = _load_sdk_module("check", "check.py")
    testing_mod = _load_sdk_module("testing", "testing.py")

    host = testing_mod.create_test_host()
    info = host.load_plugin(target)
    views = host.render_views()
    view_errors: list[str] = []
    for v in views:
        if not v.get("valid"):
            view_errors.extend(v.get("errors") or ["invalid_view"])
        else:
            try:
                check_mod.check_view(v["view"])
            except ValueError as exc:
                view_errors.append(str(exc))

    ok = info.get("status") == "active" and not view_errors
    payload = {
        "schema_version": "heliostat-plugin-inspect-v1",
        "ok": ok,
        "plugin": info,
        "views_checked": len(views),
        "view_errors": view_errors,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if ok else 2


def register_plugin_subcommand(subparsers: argparse._SubParsersAction[Any]) -> None:
    p_plug = subparsers.add_parser("plugin", help="Read-only plugin manifest/view check, list, and offline inspect.")
    psub = p_plug.add_subparsers(dest="plugin_command", required=True)

    p_chk = psub.add_parser("check", help="Static check one plugin directory or all plugins under a root directory.")
    p_chk.add_argument("target", type=Path, nargs="?", default=DEFAULT_PLUGINS_DIR)
    p_chk.add_argument("--config", type=Path, default=None)
    p_chk.add_argument("--view", type=Path, default=None)
    p_chk.set_defaults(func=cmd_plugin_check)

    p_lst = psub.add_parser("list", help="List discovered plugins without executing plugin code.")
    p_lst.add_argument("--plugins-dir", type=Path, default=DEFAULT_PLUGINS_DIR)
    p_lst.set_defaults(func=cmd_plugin_list)

    p_ins = psub.add_parser("inspect", help="Load a trusted plugin in offline create_test_host() and validate views.")
    p_ins.add_argument("target", type=Path)
    p_ins.set_defaults(func=cmd_plugin_inspect)
