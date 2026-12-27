"""Replay a mail patch stack in a dedicated Basalt clone. Never update main."""
import argparse
import json
from pathlib import Path
import os
import re
import tempfile
import subprocess
import sys


def git(repo, *args, check=True):
    result = subprocess.run(["git", "-C", repo, *args], capture_output=True,
                            encoding="utf-8", errors="replace")
    if check and result.returncode:
        raise RuntimeError(result.stderr or result.stdout or str(args))
    return result


def layout(path):
    return bool(re.search(r"artifact|layout|format|[.]basalt|pack_manifest|weight_schema", path, re.I))


def as_mail(repo, patch, baseline, directory):
    raw = patch.read_bytes()
    if not raw.startswith((b"--- ", b"diff --git ")):
        return patch
    env = dict(os.environ, GIT_INDEX_FILE=str(Path(directory) / "index"))

    def index(*args):
        return subprocess.run(["git", "-C", repo, *args], env=env, capture_output=True)

    author = "@".join(("hooks", "heliostat.invalid"))
    header = f"From: Heliostat <{author}>\nSubject: [PATCH] {patch.stem}\n\n"
    if not index("read-tree", baseline).returncode and not index("apply", "--cached", patch).returncode:
        diff = index("diff", "--cached", "--binary", "--full-index", baseline)
        diff.check_returncode()
        raw = diff.stdout
    mail = Path(directory) / "topic.eml"
    mail.write_bytes(header.encode() + raw)
    return mail


def sync(a):
    repo = a.repo_dir
    out = a.output_dir.resolve()
    out.mkdir(parents=True, exist_ok=True)
    patches = sorted(a.patches_dir.resolve().glob("[0-9][0-9]-*.patch"))
    if not patches or len({p.name[:2] for p in patches}) != len(patches):
        raise ValueError("empty or duplicate patch sequence")

    def text(*args):
        return git(repo, *args).stdout.rstrip("\n")

    if text("status", "--porcelain") or (repo / text("rev-parse", "--git-path", "rebase-apply")).exists():
        raise ValueError("use a clean dedicated clone; finish or abort git am first")
    git(repo, "config", "rerere.enabled", "true")
    git(repo, "config", "rerere.autoupdate", "true")
    baseline = text("rev-parse", "--verify", a.baseline + "^{commit}")
    git(repo, "fetch", "--no-tags", a.remote, a.branch)
    head = text("rev-parse", "FETCH_HEAD")
    git(repo, "merge-base", "--is-ancestor", baseline, head)
    paths = text("log", "--diff-merges=first-parent", "--format=", "--name-only", "--no-renames", "-z", baseline + ".." + head).split("\0")
    changed = sorted({path for path in paths if layout(path)})
    report = dict(baseline=baseline, upstream=head, layout_migration=bool(changed),
                  layout_paths=changed, patches=[], conflict=False, auto_merge_allowed=False)

    def finish(code):
        if not report["conflict"]:
            for name in ("agent-autofix.json", "agent-autofix.md"):
                (out / name).unlink(missing_ok=True)
        data = json.dumps(report, indent=2, ensure_ascii=False)
        (out / "sync.json").write_text(data + "\n", encoding="utf-8")
        print(data)
        return code

    git(repo, "switch", "-C", "sync/upstream", head)
    for patch in patches:
        with tempfile.TemporaryDirectory() as directory:
            mail_path = as_mail(repo, patch, baseline, directory)
            result = git(repo, "am", "--3way", "--rerere-autoupdate", mail_path, check=False)
        if result.returncode:
            files = text("diff", "--name-only", "--diff-filter=U", "-z").strip("\0").split("\0")
            if files == [""]:
                files = []
                # Only continue a recorded resolution with staged changes and no unresolved paths.
                if git(repo, "diff", "--cached", "--quiet", check=False).returncode == 1:
                    result = git(repo, "am", "--continue", check=False)
            if result.returncode:
                diff = text("diff", "--cc", "--no-color", "-U6")
                mail = git(repo, "am", "--show-current-patch=diff", check=False).stdout
                error = result.stdout + result.stderr
                if not files:
                    files = re.findall(r"^error: (.+?): patch does not apply", error, re.M)
                ticket = dict(patch=patch.name, files=files, diff=diff, patch_diff=mail, error=error,
                              upstream=head, baseline=baseline)
                report.update(conflict=True, ticket=ticket)
                (out / "agent-autofix.json").write_text(json.dumps(ticket, indent=2) + "\n")
                body = ["# agent-autofix: " + patch.name, head, *files,
                        "Repair only the thin hook, refresh its mail patch and rerun regression.",
                        "```diff", diff, mail, error, "```"]
                (out / "agent-autofix.md").write_text("\n".join(body), encoding="utf-8")
                return finish(1)
        report["patches"].append({"name": patch.name, "commit": text("rev-parse", "HEAD")})
    report.update(candidate=text("rev-parse", "HEAD"), auto_merge_allowed=not changed)
    if a.export_topic:
        topic = next((p for p in report["patches"] if p["name"] == a.export_topic), None)
        if not topic:
            raise ValueError("unknown topic; use the exact patch filename")
        git(repo, "format-patch", "-1", "--no-signature", "-o", out / "pr", topic["commit"])
    return finish(2 if changed else 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-dir", type=Path, required=True)
    parser.add_argument("--patches-dir", type=Path, default=Path("patches/basalt"))
    parser.add_argument("--output-dir", type=Path, default=Path("sync-report"))
    parser.add_argument("--remote", default="upstream")
    parser.add_argument("--branch", default="main")
    parser.add_argument("--baseline", default="main", help="last accepted unpatched upstream SHA")
    parser.add_argument("--export-topic")
    return sync(parser.parse_args())


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, ValueError) as exc:
        sys.exit(str(exc))
