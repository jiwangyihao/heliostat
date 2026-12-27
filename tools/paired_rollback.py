"""Archive small release metadata and atomically switch engine + immutable weight pointers."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile


def digest(path):
    if not path.is_file() or not path.stat().st_size:
        raise ValueError(f"missing or empty: {path}")
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(4 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def snapshot(path, root):
    path = path.resolve(strict=True)
    sha = digest(path)
    return {"source": str(path), "path": str(root / sha / path.name), "sha256": sha}


def verify(pair, source=False):
    if not pair:
        raise ValueError("no rollback target")
    field = "source" if source else "path"
    for key in ("engine", "manifest"):
        item = pair[key]
        if digest(Path(item[field])) != item["sha256"]:
            raise ValueError(f"invalid {key} digest")
    manifest = json.loads(Path(pair["manifest"][field]).read_bytes())
    if not pair["layout"] or manifest["layout"] != pair["layout"]:
        raise ValueError("layout mismatch")
    files = manifest["files"]
    if not isinstance(files, list) or not files:
        raise ValueError("empty weight manifest")
    for entry in files:
        path = Path(entry["path"])
        if not path.is_absolute() or digest(path) != entry["sha256"]:
            raise ValueError(f"invalid weight: {path}")


def atomic_write(path, writer):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        tmp = Path(stream.name)
        try:
            writer(stream)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def archive(item):
    dest = Path(item["path"])
    if not dest.exists():
        def copy(stream):
            with open(item["source"], "rb") as src:
                shutil.copyfileobj(src, stream)
                shutil.copymode(src.name, stream.name)
        atomic_write(dest, copy)


def run(a):
    db = a.state.resolve()
    if not a.dry_run:
        db.parent.mkdir(parents=True, exist_ok=True)
    # Lock the stable parent inode, not the file replaced by rename.
    fd = os.open(db.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        state = json.loads(db.read_bytes()) if db.exists() else {"active": None, "prev": None}
        current = state["active"]
        if a.command == "rollback":
            target = state["prev"]
            verify(target)
        else:
            root = db.parent / "release-archive"
            target = dict(engine=snapshot(a.engine, root), manifest=snapshot(a.manifest, root),
                          layout=a.layout)
            verify(target, source=True)
            if current:
                verify(current)
                if current == target:
                    return state
                if current["layout"] != target["layout"] and not a.layout_accepted:
                    raise ValueError("layout migration requires --layout-accepted")
            if not a.dry_run:
                archive(target["engine"])
                archive(target["manifest"])
                verify(target)
        updated = {"active": target, "prev": current}
        if not a.dry_run:
            data = (json.dumps(updated, indent=2) + "\n").encode()
            atomic_write(db, lambda stream: stream.write(data))
            os.fsync(fd)
        return updated
    finally:
        os.close(fd)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", type=Path, default=Path("stable-upstream-releases.json"))
    commands = parser.add_subparsers(dest="command", required=True)
    register = commands.add_parser("archive")
    register.add_argument("--engine", type=Path, required=True)
    register.add_argument("--layout", required=True)
    register.add_argument("--manifest", type=Path, required=True)
    register.add_argument("--layout-accepted", action="store_true")
    for command in (register, commands.add_parser("rollback")):
        command.add_argument("--dry-run", action="store_true")
    print(json.dumps(run(parser.parse_args()), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.exit(str(exc))
