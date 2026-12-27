# SPDX-License-Identifier: MPL-2.0
import hashlib
import json
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools/docker_build_basalt_sm120.sh"
OUTPUT = ROOT / "artifacts/builds/basalt-sm120"
REV = "4274fc8921145eb448fecae45f8649bb38ee343f"


class DockerBuild(unittest.TestCase):
    def test_shell(self):
        subprocess.run(["bash", "-n", SCRIPT], check=True)
        inner = SCRIPT.read_text().split("<<'BUILD'\n", 1)[1].split("\nBUILD\n", 1)[0]
        subprocess.run(["bash", "-n"], input=inner, text=True, check=True)

    @unittest.skipUnless((ROOT / "upstream/basalt/.git").exists(), "local upstream required")
    def test_replay(self):
        p = subprocess.run(["bash", SCRIPT, "--prepare-only"], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("patched " + REV, p.stdout)
        self.assertEqual(subprocess.check_output(["git", "status", "--porcelain"],
                                                cwd=ROOT / "upstream/basalt"), b"")

    def test_configuration(self):
        text = SCRIPT.read_text()
        for setting in ('--cpuset-cpus="1-14,17-30"', "-DCMAKE_CUDA_ARCHITECTURES=120",
                        "-DBASALT_MODELS=deepseek41", "-DSHARDSPRINT_EXT=ON",
                        "-DBUILD_TESTING=ON", "--network none", "13.0.2-devel-"):
            self.assertIn(setting, text)

    @unittest.skipUnless(OUTPUT.exists(), "run real build for artifact verification")
    def test_artifact(self):
        manifest = json.loads((OUTPUT / "build-manifest.json").read_text())
        self.assertEqual(manifest["upstream"], REV)
        self.assertEqual(manifest["dirty"], 0)
        self.assertEqual(manifest["ctest_exit"], 0)
        self.assertEqual(manifest["arch"], 120)
        self.assertTrue(manifest["ple_file_parser"])
        self.assertGreater(manifest["build_seconds"], 0)
        with (OUTPUT / "basalt").open("rb") as f:
            self.assertEqual(f.read(4), b"\x7fELF")
            f.seek(0)
            digest = hashlib.sha256(f.read()).hexdigest()
        self.assertEqual(digest, manifest["sha256"])
        self.assertEqual((OUTPUT / "basalt.sha256").read_text(), digest + "  basalt\n")
        log = (OUTPUT / "verify.txt").read_text()
        for marker in ("libshardsprint_ext.a", "libcudart_static.a", "sm_120", "100% tests passed", "--ple-file requires one unique file path",
                       manifest["GLIBC"], "ELF 64-bit"):
            self.assertIn(marker, log)
        self.assertNotRegex(log, r"NEEDED.*lib(cublas|cudart)")


if __name__ == "__main__":
    unittest.main()
