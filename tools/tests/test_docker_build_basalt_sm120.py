# SPDX-License-Identifier: MPL-2.0
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools/docker_build_basalt_sm120.sh"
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


if __name__ == "__main__":
    unittest.main()
