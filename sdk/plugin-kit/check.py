# SPDX-License-Identifier: MPL-2.0
"""Offline static checks. No plugin module is imported."""
import argparse
import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if __name__ == "__main__":
    sys.path.insert(0, str(ROOT))
from host.manifest import validate_manifest_dict, validate_config, validate_view_node


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(3, message + "\n")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def check_view(view):
    errors = validate_view_node(view)
    if errors:
        raise ValueError("; ".join(errors))
    if view["type"] == "badge" and not isinstance(view.get("tone"), str):
        raise ValueError("badge requires tone")
    if isinstance(view.get("percent"), bool) or isinstance(view.get("value"), bool):
        raise ValueError("boolean is not a number")
    for child in view.get("children", []):
        check_view(child)


def check_plugin(folder, config=None, view=None):
    folder = Path(folder)
    raw = read_json(folder / "manifest.json")
    m = validate_manifest_dict(raw, folder)
    if "config_schema" not in raw or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.+-]*", m["license"]):
        raise ValueError("config_schema and SPDX identifier required")
    entry = m["entry"]
    if not entry.endswith(".py") or chr(92) in entry or ":" in entry:
        raise ValueError("expected relative Python entry")
    tree = ast.parse((folder / entry).read_text(encoding="utf-8"))
    functions = {f.name: f for f in tree.body if isinstance(f, ast.FunctionDef)}
    for key in ("apply", "dispose"):
        if key == "dispose" and key not in functions:
            continue
        if key not in functions:
            raise ValueError("missing apply(ctx)")
        args = functions[key].args
        if len(args.posonlyargs + args.args) != 1 or any(d is None for d in args.kw_defaults):
            raise ValueError(f"expected {key}(ctx)")
    schema = m["config_schema"]
    props = schema.get("properties")
    required = schema.get("required", [])
    if not isinstance(props, dict) or not isinstance(required, list) or not all(k in props for k in required):
        raise ValueError("invalid properties or required fields")
    for spec in props.values():
        if not isinstance(spec, dict) or spec.get("type") not in ("string", "integer", "number", "boolean", "array", "object"):
            raise ValueError("unsupported config type")
        if "enum" in spec and not isinstance(spec["enum"], list):
            raise ValueError("enum must be a list")
    values = {} if config is None else read_json(Path(config))
    if not isinstance(values, dict):
        raise ValueError("config must be an object")
    validate_config(schema, values)
    if view is not None:
        check_view(read_json(Path(view)))
    warnings = ["unknown config: " + k for k in sorted(values.keys() - props.keys())]
    warnings += ["unknown contribution: " + k for k in sorted(m["contributes"].keys() - {"actions", "panels", "routes"})]
    return {"id": m["id"], "warnings": warnings}


def main(argv=None):
    p = Parser(description=__doc__)
    p.add_argument("directory", type=Path)
    p.add_argument("--config", type=Path)
    p.add_argument("--view", type=Path)
    a = p.parse_args(argv)
    try:
        report = check_plugin(a.directory, a.config, a.view)
    except (OSError, UnicodeError) as exc:
        print(exc, file=sys.stderr)
        return 3
    except (SyntaxError, ValueError, TypeError, RecursionError) as exc:
        print(exc, file=sys.stderr)
        return 2
    print(json.dumps(report, ensure_ascii=False))
    return int(bool(report["warnings"]))


if __name__ == "__main__":
    sys.exit(main())
