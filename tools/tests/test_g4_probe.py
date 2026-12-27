import io
import json
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from unittest.mock import patch

from tools import g4_probe as g4


def sample():
    stats = dict(bytes=5779776, seconds=1.0, MB_s=5.779776)
    return dict(ok=True, source="hf-xet", pack="stq.sample", reused=False, **stats,
                results=[dict(index=0, status="verified", **stats)])


class G4Tests(unittest.TestCase):
    def test_inventory(self):
        rows = ["header", "RTX, 96000 MiB, 0 MiB, 580.10", "GPU, N/A, N/A, N/A"]
        data = dict(gpu_csv=rows, disk_free_bytes=12, host_available="  4 kB",
                    cgroup_effective={"memory_limit_bytes": 6000})
        with patch.object(g4.probe, "inventory", return_value=data) as base, patch.object(
                g4.probe, "field", return_value="MemTotal: 8 kB"), patch.object(
                g4.subprocess, "check_output", side_effect=["CUDA Version: 13.0 |", "release 12.8, V12"]):
            result = g4.inventory()
        base.assert_called_once_with(test_mount=False)
        self.assertEqual(result["cuda"], {"driver_max": "13.0", "nvcc_release": "12.8"})
        self.assertEqual(result["ram"], dict(total_bytes=8192, available_bytes=4096, memory_limit_bytes=6000))
        self.assertEqual(result["storage"]["free_bytes"], 12)
        self.assertEqual(result["gpus"][0], dict(name="RTX", driver_version="580.10",
                                                vram_total_bytes=96000 << 20, vram_free_bytes=0))
        self.assertIsNone(result["gpus"][1]["vram_total_bytes"])
        self.assertIsNone(result["T3"]["source_speed"])

    def test_missing_tools(self):
        with patch.object(g4.probe, "field", return_value=None), patch.object(
                g4.probe, "query_gpu", return_value=None), patch.object(
                g4.subprocess, "check_output", side_effect=FileNotFoundError), patch.object(
                g4.probe, "mount_test") as trial:
            result = g4.inventory()
        trial.assert_not_called()
        self.assertIsNone(result["ram"]["total_bytes"])
        self.assertIsNone(result["gpus"])
        self.assertEqual(result["cuda"], dict(driver_max=None, nvcc_release=None))

    def test_nvme(self):
        with patch.object(Path, "resolve", return_value=Path("nvme0n1p2")):
            self.assertTrue(g4.storage()["nvme_verified"])
        with patch.object(Path, "resolve", side_effect=OSError):
            self.assertIsNone(g4.storage()["nvme_verified"])

    def test_explicit_trial_and_t3(self):
        speed = sample()
        with patch.object(Path, "read_text", return_value=json.dumps(speed)), patch.object(
                g4.probe, "field", return_value=None), patch.object(g4.probe, "query_gpu", return_value=None), patch.object(
                g4, "version", return_value=None), patch.object(g4.probe, "mount_test",
                return_value="private_mount_failed") as trial, redirect_stdout(io.StringIO()) as out:
            g4.main(["--test-mount-108g", "--source-speed-json", "sample.json"])
        trial.assert_called_once_with("108G")
        result = json.loads(out.getvalue())
        self.assertEqual(result["T3"]["source_speed"], speed)
        self.assertEqual(result["tmpfs"]["trial_limit_bytes"], 108 << 30)
        self.assertEqual(result["tmpfs"]["mount_probe"], "private_mount_failed")
        self.assertFalse(result["tmpfs"]["auto_enable"])

    def test_bad_input_before_trial(self):
        for payload in ("broken", "[]", "{}", '{"speed": NaN}'):
            with patch.object(Path, "read_text", return_value=payload), patch.object(
                    g4.probe, "inventory") as collect, redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                g4.main(["--test-mount-108g", "--source-speed-json", "bad"])
            collect.assert_not_called()

    def test_only_fresh_verified_xet(self):
        for change in (dict(source="drive"), dict(reused=True), dict(ok=False), dict(seconds=True),
                       dict(MB_s=3), dict(results=[]), dict(results=[dict(status="reused")])):
            with self.subTest(change=change), self.assertRaises(ValueError):
                g4.inventory(source_speed={**sample(), **change})

    def test_bench_limits_and_timing(self):
        for change in (dict(index=1), dict(bytes=(512 << 20) + 1),
                       dict(seconds=2, MB_s=2.889888), dict(status="reused")):
            data = sample()
            data["results"][0].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                g4.verified_speed(data)

    def test_no_metadata_echo(self):
        raw = sample()
        raw["url"] = raw["results"][0]["url"] = "private"
        self.assertEqual(g4.verified_speed(raw), sample())
