# SPDX-License-Identifier: MPL-2.0
"""Panel-side summaries. No kernel or per-token synchronization here."""
import math
import time
from threading import RLock
from .experts import DOMAINS, cas_export

FIELDS = {
    "scheduler": "queue_ms slowest_tps total_tps ttft_p50_ms ttft_p95_ms prefill_jitter_ms",
    "kv": "prefix_hit_ratio recomputes",
    "moe": "vram_hit_ratio unique_cold_per_step evictions",
    "engram": "l1_p50_us l1_p95_us l14_p50_us l14_p95_us prefetch_hit_ratio disk_bytes",
    "dspark": "alpha draft_ms verify_ms draft_verify_ratio rollback_ratio",
    "hardware": "vram_free_bytes ram_free_bytes gpu_ratio cpu_ratio cu_per_hour effective_tokens_per_cu cu_used cu_remaining",
}


class Monitor:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.until = 0
        self.samples = {}
        self.trace = []
        self.lock = RLock()

    def arm(self, params):
        seconds = params.get("seconds", 30)
        if type(seconds) is not int or not 10 <= seconds <= 30:
            raise ValueError("10..30 seconds required")
        with self.lock:
            self.until = self.clock() + seconds
            self.trace.clear()
            return {"requested_seconds": seconds, "active": True, "simulated": True}

    def receive(self, data):
        domain = data["domain"]
        if domain not in DOMAINS:
            raise ValueError("unknown workload")
        def numeric(v):
            if type(v) not in (int, float) or not math.isfinite(v) or v < 0:
                raise ValueError("invalid metric")
            return v
        summary = {}
        for group, names in FIELDS.items():
            section = data.get(group, {})
            summary[group] = {name: numeric(section[name]) for name in names.split() if name in section}
        for group, name, limit in [("scheduler", "lane_tps", 10), ("kv", "slot_peak_bytes", 10), ("hardware", "startup_ms", 5)]:
            values = data.get(group, {}).get(name, [])
            if not isinstance(values, list) or len(values) > limit:
                raise ValueError(name)
            if values:
                summary[group][name] = list(map(numeric, values))
        if "lane_tps" in summary["scheduler"]:
            summary["scheduler"]["slowest_tps"] = min(summary["scheduler"]["lane_tps"])
        draft = summary["dspark"].get("draft_ms")
        verify = summary["dspark"].get("verify_ms")
        if draft is not None and verify:
            summary["dspark"]["draft_verify_ratio"] = numeric(draft / verify)
        with self.lock:
            self.samples[domain] = summary
            if self.clock() < self.until:
                for item in data.get("timeline", [])[:256]:
                    self.trace.append([numeric(i) for i in item[:3]])
                self.trace = self.trace[-1024:]
            return self._receipt()

    def _receipt(self):
        remaining = max(0, self.until-self.clock())
        return dict(remaining_s=remaining, active=remaining > 0, simulated=True, samples_captured=len(self.trace))

    def snapshot(self, params):
        with self.lock:
            if params.get("export_trace") is True:
                return {**self._receipt(), "trace": cas_export(self.trace)}
            return {"samples": dict(self.samples), **self._receipt(),
                    "timeline": list(self.trace)}


MONITOR = Monitor()