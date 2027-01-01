import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

TOOLS = Path(__file__).resolve().parents[1]


class Offline(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                        GIT_AUTHOR_NAME="Test", GIT_COMMITTER_NAME="Test",
                        GIT_AUTHOR_EMAIL="@".join(("test", "example.invalid")), GIT_COMMITTER_EMAIL="@".join(("test", "example.invalid")))

    def cmd(self, *args, code=0):
        p = subprocess.run(args, cwd=self.root, env=self.env, capture_output=True, text=True)
        self.assertEqual(p.returncode, code, p.stderr + p.stdout)
        return p.stdout


class Sync(Offline):
    def git(self, *args):
        return self.cmd("git", "-C", "work", *args)

    def commit(self, path, value):
        f = self.root / "work" / path
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(value + "\n")
        self.git("add", path)
        self.git("commit", "-m", value)

    def setUp(self):
        super().setUp()
        self.cmd("git", "init", "--bare", "-b", "main", "origin.git")
        self.cmd("git", "clone", "-o", "upstream", "origin.git", "work")
        self.commit("hook.cpp", "base")
        self.git("push", "upstream", "main")
        self.git("switch", "-c", "topic")
        self.commit("hook.cpp", "local hook")
        (self.root / "01-hook.patch").write_text(self.git("format-patch", "-1", "--stdout"))
        self.git("switch", "-c", "remote", "main")

    def sync(self, code=0, *args):
        self.git("push", "upstream", "remote:main")
        return json.loads(self.cmd(sys.executable, TOOLS / "upstream_sync.py",
                                   "--repo-dir", "work", "--patches-dir", ".", *args, code=code))

    def test_clean_and_export(self):
        self.commit("other", "new")
        result = self.sync(0, "--export-topic", "01-hook.patch")
        self.assertTrue(result["auto_merge_allowed"])
        self.assertEqual(self.git("branch", "--show-current").strip(), "sync/upstream")
        self.assertEqual(self.git("show", "HEAD:hook.cpp").strip(), "local hook")
        self.assertEqual(self.git("show", "main:hook.cpp").strip(), "base")
        self.assertEqual(len(list((self.root / "sync-report/pr").glob("*.patch"))), 1)

    def test_merge_only_layout(self):
        self.git("switch", "-c", "side")
        self.commit("side", "side")
        self.git("switch", "remote")
        self.commit("other", "other")
        self.git("merge", "--no-commit", "side")
        self.commit("experts.layout", "merge-only")
        self.assertEqual(self.sync(2)["layout_paths"], ["experts.layout"])

    def test_layout(self):
        for name in ("src/artifact/a", "experts.layout", "format.hpp"):
            self.commit(name, "v9")
        result = self.sync(2)
        self.assertTrue(result["layout_migration"])
        self.assertFalse(result["auto_merge_allowed"])
        self.assertEqual(len(result["layout_paths"]), 3)

    def test_conflict_then_rerere(self):
        self.commit("hook.cpp", "upstream hook")
        result = self.sync(1)
        self.assertTrue(result["conflict"])
        ticket = json.loads((self.root / "sync-report/agent-autofix.json").read_text())
        self.assertEqual(ticket["files"], ["hook.cpp"])
        self.assertIn("upstream hook", ticket["diff"])
        self.assertIn("local hook", (self.root / "sync-report/agent-autofix.md").read_text())
        (self.root / "work/hook.cpp").write_text("resolved\n")
        self.git("rerere")
        self.git("add", "hook.cpp")
        self.git("am", "--continue")
        self.assertFalse(self.sync()["conflict"])
        self.assertFalse((self.root / "sync-report/agent-autofix.json").exists())
        self.assertEqual(self.git("show", "HEAD:hook.cpp").strip(), "resolved")


class Rollback(Offline):
    def cli(self, *args, code=0):
        return self.cmd(sys.executable, TOOLS / "paired_rollback.py", *args, code=code)

    def setUp(self):
        super().setUp()
        self.db = self.root / "stable-upstream-releases.json"
        for version in ("v8", "v9"):
            weights = self.root / version
            weights.write_text(version)
            (self.root / "engine").write_text("engine-" + version)
            manifest = {"layout": version, "files": [{"path": str(weights)}]}
            (self.root / "manifest").write_text(json.dumps(manifest))
            args = ["archive", "--engine", "engine", "--manifest", "manifest", "--layout", version]
            self.cli(*args)

    def archive_current(self, *extra, code=0):
        return self.cli("archive", "--engine", "engine", "--manifest", "manifest",
                        "--layout", "v9", *extra, code=code)

    def test_repeat_preserves_previous(self):
        before = self.db.read_bytes()
        inode = self.db.stat().st_ino
        archives = self.root / "release-archive"
        entries = set(archives.iterdir())
        self.assertEqual(json.loads(self.archive_current("--dry-run")), json.loads(before))
        self.assertEqual(json.loads(self.archive_current()), json.loads(before))
        self.assertEqual(self.db.read_bytes(), before)
        self.assertEqual(self.db.stat().st_ino, inode)
        self.assertEqual(set(archives.iterdir()), entries)
        self.assertEqual(json.loads(self.cli("rollback"))["active"]["layout"], "v8")

    def test_declared_id_survives_restaging(self):
        state = json.loads(self.archive_current("--release-id", "build-10"))
        manifest = self.root / "manifest"
        manifest.write_text(json.dumps(dict(json.loads(manifest.read_text()), release_id="build-10")))
        (self.root / "engine").touch()
        self.assertEqual(json.loads(self.archive_current()), state)
        self.archive_current("--release-id", "other", code=1)
        self.assertEqual(json.loads(self.db.read_bytes()), state)

    def test_replaced_engine_same_layout(self):
        before = json.loads(self.db.read_bytes())
        (self.root / "engine").write_text("engine-v9-new")
        after = json.loads(self.archive_current())
        self.assertNotEqual(after["active"]["release_id"], before["active"]["release_id"])
        self.assertEqual(after["prev"], before["active"])

    def test_dry_and_swap(self):
        before = self.db.read_bytes()
        self.cli("rollback", "--dry-run")
        self.assertEqual(self.db.read_bytes(), before)
        self.cli("rollback")
        state = json.loads(self.db.read_bytes())
        self.assertEqual(state["active"], json.loads(before)["prev"])
        self.assertEqual(state["prev"], json.loads(before)["active"])
        self.assertEqual(Path(state["active"]["engine"]["path"]).read_text(), "engine-v8")
        self.assertEqual((self.root / "v8").read_text(), "v8")

    def test_missing_weights(self):
        before = self.db.read_bytes()
        (self.root / "v8").unlink()
        self.cli("rollback", code=1)
        self.assertEqual(self.db.read_bytes(), before)

    def test_empty_engine(self):
        before = self.db.read_bytes()
        Path(json.loads(before)["prev"]["engine"]["path"]).write_bytes(b"")
        self.cli("rollback", code=1)
        self.assertEqual(self.db.read_bytes(), before)
