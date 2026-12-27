# SPDX-License-Identifier: MPL-2.0
"""Notebook payload: start a staged llama.cpp build with 1214 GSQ + external PLE."""
import subprocess
import time
import urllib.request
from pathlib import Path


def _launch():
    root = Path("/content/weights/ISTA-DASLab")
    prefix = "DeepSeek-V4.1-Flash-1214-"
    shards = [root / "GSQ-RCO-IQ1_S" / f"{prefix}GSQ-RCO-IQ1_S-{n:05d}-of-00005.gguf" for n in range(1, 6)]
    table = root / (prefix + "Engram-IQ4_NL.gguf")
    if sum(f.stat().st_size for f in [*shards, table]) != 214435722240:
        raise ValueError("incomplete GSQ package")
    with open("/content/heliostat.log", "ab") as log:
        proc = subprocess.Popen(["/content/llama-server", "-m", str(shards[0]), "--ple", str(table),
                                 "--lazy-mode", "on", "--n-cpu-moe", "20", "-ngl", "99",
                                 "--host", "127.0.0.1", "--port", "8189", "-c", "4096"],
                                stdout=log, stderr=log)
    for _ in range(210):
        if proc.poll() is not None:
            raise RuntimeError("check /content/heliostat.log")
        try:
            with urllib.request.urlopen("http://127.0.0.1:8189/health", timeout=1):
                return proc
        except OSError:
            time.sleep(1)
    proc.terminate()
    raise TimeoutError("engine not ready")


if __name__ == "__main__":
    _heliostat_process = _launch()
