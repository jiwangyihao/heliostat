# SPDX-License-Identifier: MPL-2.0
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


class Sm120Build(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        (self.base / "tools").mkdir()
        self.script = self.base / "tools/build_sm120.sh"
        shutil.copy(ROOT / "tools/build_sm120.sh", self.script)
        for name in ("upstream", "src", "LICENSE"):
            (self.base / name).symlink_to(ROOT / name)
        shutil.copytree(ROOT / "patches/basalt", self.base / "patches/basalt")
        self.lock = self.base / "stable-upstream.lock"
        shutil.copy(ROOT / self.lock.name, self.lock)
        self.cmake = self.base / "cmake"
        self.cmake.write_text("#!/bin/sh\nexit 91\n")
        self.cmake.chmod(0o755)

    def invoke(self, *args, success=True):
        env = dict(os.environ, PATH=f"{self.base}:{os.environ['PATH']}", TMPDIR=str(self.base))
        p = subprocess.run(["bash", self.script, *args], cwd=self.base, env=env,
                           capture_output=True, text=True)
        self.assertEqual(p.returncode == 0, success, p.stdout + p.stderr)
        self.assertFalse(list(self.base.glob("sm120.*")))
        return p.stdout + p.stderr

    def test_replay_without_cuda(self):
        log = self.invoke("--dry-run")
        self.assertIn(json.loads(self.lock.read_text())["pinned_sha"], log)
        self.assertEqual(log.count(".patch"), 5)
        for flag in ("CMAKE_CUDA_ARCHITECTURES=120", "BASALT_MODELS=deepseek41",
                     "SHARDSPRINT_EXT=ON", "BASALT_PYTHON_ENV=OFF", "--target basalt"):
            self.assertIn(flag, log)
        self.assertFalse(list(self.base.glob("*.tar.gz*")))

    def test_wrong_pin(self):
        self.lock.write_text(json.dumps({"pinned_sha": "a" * 40}))
        self.assertIn("differs", self.invoke("--dry-run", success=False))

    def test_missing_patch(self):
        next((self.base / "patches/basalt").glob("03-*.patch")).unlink()
        self.assertIn("patch 03", self.invoke("--dry-run", success=False))

    def test_failed_configure_no_publication(self):
        self.invoke("--output-dir", "release", success=False)
        self.assertFalse((self.base / "release").exists())

    def test_archive_with_stub_only(self):
        self.cmake.write_text("#!/bin/sh\nset -eu\n"
                              '[ "$1" = --build ] || exit 0\n'
                              "mkdir -p basalt/bin\ncp /bin/true basalt/bin/basalt\n")
        digests = []
        for name in ("out one", "out two"):
            out = self.base / name
            out.mkdir()
            self.invoke("--output-dir", out)
            archive = out / "basalt.tar.gz"
            digests.append(hashlib.sha256(archive.read_bytes()).hexdigest())
            self.assertEqual((out / "basalt.tar.gz.sha256").read_text(),
                             f"{digests[-1]}  basalt.tar.gz\n")
            with tarfile.open(archive) as tar:
                self.assertTrue(tar.getmember("bin/basalt").mode & 0o111)
                self.assertIn(b"01-external-engram.patch", tar.extractfile("BUILD.txt").read())
                self.assertIn("serve", tar.getnames())
                self.assertNotIn(".git", tar.getnames())
        self.assertEqual(*digests)
        self.assertIn("refusing", self.invoke("--output-dir", out, success=False))
