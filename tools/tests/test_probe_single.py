import json
import unittest
from pathlib import Path
from unittest.mock import patch
from tools import probe_single as probe


class ProbeTests(unittest.TestCase):
    def test_tmpfs_budget(self):
        usage = probe.shutil.disk_usage(".")._replace(total=100*probe.GIB, free=90*probe.GIB)
        with patch.object(probe, "field", return_value="1 0 0:1 / /dev/shm rw - tmpfs tmpfs rw"), patch.object(
                probe.shutil, "disk_usage", return_value=usage), patch.object(probe, "mount_test") as test:
            info = probe.tmpfs_report(150*probe.GIB, {"memory_headroom_bytes": 64*probe.GIB})
            self.assertEqual(info["observed_upper_bound_bytes"], 40*probe.GIB)
            self.assertIsNone(info["zero_copy_verified"])
            self.assertFalse(info["auto_enable"])
            self.assertEqual(probe.tmpfs_report(12*probe.GIB, {})["observed_upper_bound_bytes"], 0)
            test.assert_not_called()

    def test_mapping_evidence(self):
        data = "1000-2000 r--s 0 00:01 1 /dev/shm/model\nSize: 4 kB\nRss: 4 kB\n2000-3000 rw-p 0 00:00 0\nAnonymous: 4 kB"
        with patch.object(probe, "field", return_value=data):
            self.assertEqual(probe.mapping_stats(123), {"shm_mapped_kib": 4, "shm_rss_kib": 4, "process_anonymous_kib": 4})

    def test_108g_trial_is_not_actual_capacity(self):
        usage = probe.shutil.disk_usage(".")._replace(total=88*probe.GIB, free=87*probe.GIB)
        with patch.object(probe, "field", return_value="1 0 0:1 / /dev/shm rw - tmpfs tmpfs rw"), patch.object(
                probe.shutil, "disk_usage", return_value=usage), patch.object(
                probe.shutil, "which", return_value="available"), patch.object(probe.subprocess, "run") as run:
            run.return_value.returncode = 0
            report = probe.tmpfs_report(176 * probe.GIB, {}, test="108G")
            self.assertEqual(report["trial_limit_bytes"], 108 * probe.GIB)
            self.assertIn("size=108G,nodev,nosuid,noexec", run.call_args.args[0])
            self.assertEqual(report["observed_upper_bound_bytes"], 87 * probe.GIB)
            self.assertFalse(report["auto_enable"])

    def test_large_private_limit(self):
        with patch.object(probe.shutil, "which", return_value="available"), patch.object(probe.subprocess, "run") as run:
            run.return_value.returncode = 0
            report = probe.tmpfs_report(176 * probe.GIB, {}, test="115G")
            self.assertEqual(report["trial_limit_bytes"], 115 * probe.GIB)
            self.assertEqual(report["mount_probe"], "private_mount_ok")
            args = run.call_args.args[0]
            self.assertEqual(args[:4], ["unshare", "--mount", "--propagation", "private"])
            self.assertIn("size=115G,nodev,nosuid,noexec", args)
            self.assertFalse(report["auto_enable"])

    def test_private_mount_failure(self):
        with patch.object(probe.shutil, "which", return_value="available"), patch.object(probe.subprocess, "run") as run:
            run.return_value.returncode = 1
            self.assertEqual(probe.mount_test(), "private_mount_failed")
            self.assertIn("private", run.call_args.args[0])

    def limits(self, groups, mounts, entries):
        files = {"/proc/self/cgroup": groups, "/proc/self/mountinfo": mounts, **entries}
        with patch.object(probe, "field", side_effect=lambda p: files.get(str(p))):
            return probe.cgroup_limits()

    def test_nested_v2(self):
        result = self.limits("0::/tenant/job", "1 0 0:1 / /cg rw - cgroup2 none rw", {
            "/cg/tenant/job/memory.max": "800", "/cg/tenant/job/memory.current": "100",
            "/cg/tenant/memory.max": "1000", "/cg/tenant/memory.current": "950",
            "/cg/memory.max": "max", "/cg/tenant/cpu.max": "75000 100000",
            "/cg/tenant/job/cpu.max": "200000 100000", "/cg/cpu.max": "max 100000"})
        self.assertEqual(result, {"memory_limit_bytes": 800, "memory_headroom_bytes": 50,
                                  "cpu_quota_cores": 0.75})

    def test_v1_controller_mounts(self):
        result = self.limits("3:cpu,cpuacct:/a/b\n2:memory:/a/b",
            "1 0 0:1 /a /cpu rw - cgroup none rw,cpu,cpuacct\n"
            "2 0 0:2 /a /mem rw - cgroup none rw,memory", {
                "/mem/memory.limit_in_bytes": "9223372036854771712",
                "/mem/b/memory.limit_in_bytes": "512", "/mem/b/memory.usage_in_bytes": "600",
                "/cpu/cpu.cfs_quota_us": "-1", "/cpu/cpu.cfs_period_us": "100000",
                "/cpu/b/cpu.cfs_quota_us": "150000", "/cpu/b/cpu.cfs_period_us": "100000"})
        self.assertEqual(result, {"memory_limit_bytes": 512, "memory_headroom_bytes": 0,
                                  "cpu_quota_cores": 1.5})

    def test_unknown_usage_and_invalid_period(self):
        result = self.limits("0::/", "1 0 0:1 / /cg rw - cgroup2 none rw",
                             {"/cg/memory.max": "512", "/cg/cpu.max": "100 0"})
        self.assertIsNone(result["memory_headroom_bytes"])
        self.assertIsNone(result["cpu_quota_cores"])

    def test_gpu_partial_data(self):
        with patch.object(probe, "query_gpu", return_value=["0, 4, 16", "1, N/A, N/A"]):
            self.assertEqual(probe.pcie_links(), [{"index": 0, "generation": 4, "width": 16},
                                                  {"index": 1, "generation": None, "width": None}])

    def test_numa_and_flags(self):
        files = {"/proc/cpuinfo": "flags : avx512f amx_tile\nflags : avx512f",
                 "/fake/node0/cpulist": "0-3", "/fake/node0/distance": "10"}
        with patch.object(probe, "field", side_effect=lambda p: files.get(str(p))), patch.object(
                Path, "glob", return_value=[Path("/fake/node0")]), patch.object(probe, "query_gpu", return_value=None):
            data = probe.inventory()
        self.assertEqual(data["visible_flags"], ["avx512f"])
        self.assertIsNone(data["isa_execution_verified"]["avx512"])
        self.assertEqual(data["numa_nodes"]["node0"]["cpulist"], "0-3")

    def test_unavailable(self):
        with patch.object(probe, "field", return_value=None), patch.object(Path, "glob", return_value=[]), patch.object(
                probe.shutil, "which", return_value=None), patch.object(probe.shutil, "disk_usage", side_effect=OSError):
            data = json.loads(json.dumps(probe.inventory()))
        for key in ("gpu_csv", "host_available", "visible_flags", "disk_free_bytes", "shm_free_bytes", "gpu_pcie", "numa_nodes"):
            self.assertIsNone(data[key])
        self.assertTrue(all(v is None for v in data["cgroup_effective"].values()))
