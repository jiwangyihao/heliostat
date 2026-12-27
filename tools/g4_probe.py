"""Read-only G4 inventory. Run in the weights directory; JSON goes to stdout."""
import argparse
import csv
import json
import math
import os
import re
import shutil
import subprocess
from pathlib import Path

if __package__:
    from . import probe_single as probe
else:
    import probe_single as probe


def storage():
    """Only claim NVMe for a directly identifiable backing block device."""
    try:
        total = shutil.disk_usage(".").total
    except OSError:
        total = None
    try:
        dev = os.stat(".").st_dev
        block = Path(f"/sys/dev/block/{os.major(dev)}:{os.minor(dev)}").resolve(strict=True).name
    except (OSError, RuntimeError):
        block = None
    return {"total_bytes": total, "block_device": block,
            "nvme_verified": True if re.fullmatch(r"nvme[0-9]+n[0-9]+(?:p[0-9]+)?", block or "") else None}


def version(command, pattern):
    try:
        output = subprocess.check_output(command, text=True, timeout=5, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None
    match = re.search(pattern, output)
    return match.group(1) if match else None


def gpus(rows):
    result = []
    for row in csv.reader((rows or [])[1:], skipinitialspace=True):
        if len(row) != 4:
            continue
        name, total, free, driver = row
        def mib(value):
            match = re.fullmatch(r"([0-9]+) MiB", value.strip())
            return int(match.group(1)) << 20 if match else None
        result.append({"name": name, "driver_version": driver if driver != "N/A" else None,
                       "vram_total_bytes": mib(total), "vram_free_bytes": mib(free)})
    return result or None


def verified_speed(data):
    """Check producer-reported single-shard metrics, not the shard itself."""
    if (not isinstance(data, dict) or data.get("ok") is not True
            or data.get("source") != "hf-xet" or data.get("reused") is not False
            or not isinstance(data.get("pack"), str) or not data["pack"].strip()
            or not isinstance(data.get("results"), list) or len(data["results"]) != 1):
        raise ValueError("expected a fresh HF Xet benchmark")
    row = data["results"][0]
    if (not isinstance(row, dict) or row.get("status") != "verified"
            or type(row.get("index")) is not int or row["index"] != 0
            or type(row.get("bytes")) is not int or not 0 < row["bytes"] <= 512 << 20):
        raise ValueError("expected a verified shard")
    for item in (data, row):
        if type(item.get("bytes")) is not int or item["bytes"] != row["bytes"]:
            raise ValueError("inconsistent shard size")
        for key in ("MB_s", "seconds"):
            value = item.get(key)
            if type(value) not in (int, float) or not 0 < value < math.inf or value != row.get(key):
                raise ValueError("invalid measurement")
        if not math.isclose(item["MB_s"], item["bytes"] / 1e6 / item["seconds"]):
            raise ValueError("inconsistent throughput")
    # Never copy arbitrary producer metadata (URLs, credentials) to stdout.
    result = {k: data[k] for k in ("ok", "source", "pack", "bytes", "seconds", "MB_s", "reused")}
    result["results"] = [{k: row[k] for k in ("index", "status", "bytes", "seconds", "MB_s")}]
    return result


def inventory(test_mount_108g=False, source_speed=None):
    if source_speed is not None:
        source_speed = verified_speed(source_speed)
    report = probe.inventory(test_mount="108G" if test_mount_108g else False)
    report["storage"] = {**storage(), "free_bytes": report["disk_free_bytes"]}
    report["gpus"] = gpus(report["gpu_csv"])
    report["cuda"] = {
        "driver_max": version(["nvidia-smi"], r"CUDA Version: *([0-9.]+)"),
        "nvcc_release": version(["nvcc", "--version"], r"release +([0-9.]+)"),
    }
    mem = probe.field("/proc/meminfo") or ""
    total = re.search(r"^MemTotal: *([0-9]+) kB", mem, re.M)
    available = re.fullmatch(r" *([0-9]+) kB *", report["host_available"] or "")
    report["ram"] = {"total_bytes": int(total.group(1)) * 1024 if total else None,
                     "available_bytes": int(available.group(1)) * 1024 if available else None,
                     **report["cgroup_effective"]}
    report["T3"] = {"source_speed": source_speed}
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--test-mount-108g", action="store_true",
                        help="Try a private tmpfs limit only, without allocating 108 GiB")
    parser.add_argument("--source-speed-json", type=Path,
                        help="Local runtime.sources bench JSON (fresh verified public HF Xet shard only)")
    args = parser.parse_args(argv)
    speed = None
    if args.source_speed_json:
        try:
            speed = json.loads(args.source_speed_json.read_text(encoding="utf-8"))
            if speed is None:
                raise ValueError
            report = inventory(args.test_mount_108g, speed)
        except (OSError, ValueError, OverflowError, RecursionError):
            parser.error("expected a verified HF Xet single-shard benchmark for --source-speed-json")
    else:
        report = inventory(args.test_mount_108g)
    print(json.dumps(report, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
