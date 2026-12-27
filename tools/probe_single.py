"""Linux inventory, read-only by default. Run in the target weights directory."""
import argparse
import json
import os
import re
import shutil
import subprocess
from pathlib import Path


def field(path):
    try:
        return Path(path).read_text().strip() or None
    except (OSError, UnicodeError):
        return None


def number(value):
    try:
        n = int(value)
        return n if n >= 0 else None
    except (ValueError, TypeError):
        return None


def free_bytes(path):
    try:
        return shutil.disk_usage(path).free
    except OSError:
        return None


def hierarchy():
    """Yield controller, version and visible leaf-to-root directories."""
    groups = {}
    for row in (field("/proc/self/cgroup") or "").splitlines():
        parts = row.split(":", 2)
        if len(parts) == 3:
            for controller in parts[1].split(","):
                groups[controller] = Path(parts[2])
    for row in (field("/proc/self/mountinfo") or "").splitlines():
        left, _, right = row.partition(" - ")
        mount, fs = left.split(), right.split()
        if len(mount) < 5 or len(fs) < 3 or fs[0] not in ("cgroup", "cgroup2"):
            continue
        root, base = (Path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), s))
                      for s in mount[3:5])
        v2 = fs[0] == "cgroup2"
        for key in ("memory", "cpu"):
            if not v2 and key not in fs[2].split(","):
                continue
            group = groups.get("" if v2 else key)
            if not group or not group.is_absolute() or ".." in group.parts:
                continue
            try:
                relative = group.relative_to(root)
            except ValueError:
                # A cgroup namespace can make the mount root appear as /.
                relative = group.relative_to("/")
            yield key, v2, [base / p for p in (relative, *relative.parents)]


def cgroup_limits():
    """Tightest observable bounds; null means no finite bound observed."""
    limits, remaining, quotas = [], [], []
    for key, v2, dirs in hierarchy():
        for path in dirs:
            if key == "memory":
                limit = number(field(path / ("memory.max" if v2 else "memory.limit_in_bytes")))
                # v1 rounds LONG_MAX down to a page for unlimited groups.
                if limit is None or (not v2 and limit >= (1 << 63) - 65536):
                    continue
                limits.append(limit)
                used = number(field(path / ("memory.current" if v2 else "memory.usage_in_bytes")))
                remaining.append(None if used is None else max(0, limit - used))
            else:
                if v2:
                    pair = (field(path / "cpu.max") or "").split()
                else:
                    pair = [field(path / name) for name in ("cpu.cfs_quota_us", "cpu.cfs_period_us")]
                if len(pair) == 2:
                    quota, period = map(number, pair)
                    if quota and period:
                        quotas.append(quota / period)
    return {"memory_limit_bytes": min(limits, default=None),
            "memory_headroom_bytes": None if None in remaining else min(remaining, default=None),
            "cpu_quota_cores": min(quotas, default=None)}


def query_gpu(columns, fmt="csv"):
    if not shutil.which("nvidia-smi"):
        return None
    try:
        return subprocess.check_output(["nvidia-smi", "--query-gpu=" + columns,
                                        "--format=" + fmt], text=True, timeout=10,
                                       stderr=subprocess.DEVNULL).splitlines() or None
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None


def pcie_links():
    rows = query_gpu("index,pcie.link.gen.current,pcie.link.width.current",
                     "csv,noheader,nounits")
    links = []
    for row in rows or []:
        values = row.split(",")
        if len(values) == 3:
            index, gen, width = map(number, values)
            links.append({"index": index, "generation": gen, "width": width})
    return links or None


def numa_nodes():
    result = {}
    for node in Path("/sys/devices/system/node").glob("node[0-9]*"):
        result[node.name] = {"cpulist": field(node / "cpulist"),
                             "distance": field(node / "distance")}
    return result or None


GIB = 1 << 30


TRIAL_LIMITS = {"1M": 1 << 20, "108G": 108 * GIB, "115G": 115 * GIB}


def mount_test(size="1M"):
    """Private child mount only. Failure can also mean unshare is restricted."""
    if size not in TRIAL_LIMITS:
        raise ValueError("unsupported trial size")
    if not all(shutil.which(x) for x in ("unshare", "mount")):
        return "tools_unavailable"
    try:
        result = subprocess.run(["unshare", "--mount", "--propagation", "private",
                                 "mount", "-n", "-t", "tmpfs", "-o",
                                 f"size={size},nodev,nosuid,noexec", "tmpfs", "/dev/shm"],
                                timeout=5, capture_output=True)
        return "private_mount_ok" if result.returncode == 0 else "private_mount_failed"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def mapping_stats(pid):
    """Read only memory accounting, never output paths or process contents."""
    if not pid or pid < 1:
        return None
    data = field(f"/proc/{pid}/smaps")
    if not data:
        return None
    mapped = False
    totals = {"shm_mapped_kib": 0, "shm_rss_kib": 0, "process_anonymous_kib": 0}
    for line in data.splitlines():
        if re.match(r"^[0-9a-f]+-[0-9a-f]+ ", line):
            mapped = " /dev/shm/" in line
        elif line.startswith("Anonymous:"):
            totals["process_anonymous_kib"] += int(line.split()[1])
        elif mapped and line.startswith(("Size:", "Rss:")):
            key = "shm_mapped_kib" if line.startswith("Size:") else "shm_rss_kib"
            totals[key] += int(line.split()[1])
    return totals


def tmpfs_report(host_available, limits, test=False, pid=None):
    mounts = (field("/proc/self/mountinfo") or "").splitlines()
    fs = None
    for row in mounts:
        left, _, right = row.partition(" - ")
        if left.split()[4:5] == ["/dev/shm"] and right.split():
            fs = right.split()[0]
    try:
        usage = shutil.disk_usage("/dev/shm")
    except OSError:
        usage = None
    budget = None
    cap = limits.get("memory_headroom_bytes")
    if fs == "tmpfs" and usage and host_available is not None and (
            cap is not None or limits.get("memory_limit_bytes") is None):
        available = min(host_available, cap) if cap is not None else host_available
        budget = min(usage.free, max(0, available - 24 * GIB))
    return {"filesystem": fs, "total_bytes": usage.total if usage else None,
            "free_bytes": usage.free if usage else None, "reserve_bytes": 24 * GIB,
            "observed_upper_bound_bytes": budget,
            "mount_probe": mount_test("1M" if test is True else test) if test else "not_run",
            "trial_limit_bytes": TRIAL_LIMITS.get("1M" if test is True else test),
            "engine_mapping": mapping_stats(pid), "zero_copy_verified": None,
            "policy": "disk first; only mmap hot shards after measuring anonymous RAM growth; exclude direct I/O and read-copy paths",
            "auto_enable": False}


def inventory(test_mount=False, engine_pid=None):
    mem = dict(line.split(":", 1) for line in (field("/proc/meminfo") or "").splitlines() if ":" in line)
    limits = cgroup_limits()
    kb = number((mem.get("MemAvailable") or "unknown").split()[0])
    shm = tmpfs_report(kb * 1024 if kb is not None else None, limits, test_mount, engine_pid)
    flags = [set(line.split(":", 1)[1].split()) for line in (field("/proc/cpuinfo") or "").splitlines()
             if line.startswith("flags") and ":" in line]
    common = set.intersection(*flags) if flags else set()
    try:
        affinity = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        affinity = None
    return {
        "gpu_csv": query_gpu("name,memory.total,memory.free,driver_version"),
        "host_available": mem.get("MemAvailable"),
        "cpu_affinity_count": affinity,
        "visible_flags": sorted(x for x in common if x.startswith(("avx", "amx")) or x == "fma") if flags else None,
        # No instruction execution or OS tile permission request in this probe.
        "isa_execution_verified": {"avx512": None, "amx": None},
        "cgroup_v2_root": {k: field("/sys/fs/cgroup/" + k) for k in ("memory.max", "memory.current", "cpu.max")},
        "cgroup_effective": limits,
        "disk_free_bytes": free_bytes("."),
        "shm_free_bytes": shm["free_bytes"],
        "tmpfs": shm,
        "gpu_pcie": pcie_links(),
        "numa_nodes": numa_nodes(),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    trial = parser.add_mutually_exclusive_group()
    trial.add_argument("--test-mount", action="store_const", const="1M", help="Try private 1 MiB tmpfs")
    trial.add_argument("--test-mount-108g", dest="test_mount", action="store_const", const="108G",
                       help="Test private 108 GiB limit for IQ4_NL; no allocation or persistent mount")
    trial.add_argument("--test-mount-115g", dest="test_mount", action="store_const", const="115G",
                       help="Test a private 115 GiB limit only; does not allocate or resize host shm")
    parser.add_argument("--engine-pid", type=int, help="Compare smaps before/after loading a hot shard")
    args = parser.parse_args()
    print(json.dumps(inventory(args.test_mount, args.engine_pid), indent=2))
