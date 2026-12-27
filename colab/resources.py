# SPDX-License-Identifier: MPL-2.0
"""Optional notebook-local memory snapshots. No login or remote execution."""
import subprocess


def gpu_mem():
    return subprocess.check_output(
        ["nvidia-smi", "--query-gpu=name,compute_cap,memory.used,memory.free,memory.total,utilization.gpu,power.draw",
         "--format=csv,noheader"],
        text=True, timeout=5,
    ).strip()


def host_mem():
    return subprocess.check_output(["free", "-m"], text=True, timeout=5).splitlines()[1]
