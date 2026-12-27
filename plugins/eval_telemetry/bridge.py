# SPDX-License-Identifier: MPL-2.0
"""Background pull bridge. No inference-thread callbacks, queues or local logs.

Start Bridge(panel_url, domain, summary, timeline) once at engine startup.
summary() returns a detached metrics.FIELDS snapshot; timeline() optionally
returns numeric triples on demand only (never leave a native tracer armed).
The panel owns deep_capture; periodic monitor checks detect short windows
between regular samples. stop() is asynchronous; join only at shutdown.
"""
import json
import math
import threading
import time
import urllib.request
from itertools import islice

from .experts import DOMAINS
from .metrics import FIELDS


VECTORS = {"scheduler": ("lane_tps", 10), "kv": ("slot_peak_bytes", 10),
           "hardware": ("startup_ms", 5)}


def _number(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("invalid metric")
    return value


def _sample(domain, snapshot):
    # Filter before sending: never forward arbitrary engine metadata.
    data = {"domain": domain}
    for group, fields in FIELDS.items():
        source = snapshot.get(group, {})
        data[group] = {key: _number(source[key]) for key in fields.split() if key in source}
        if group in VECTORS:
            key, limit = VECTORS[group]
            if key in source:
                values = source[key]
                if not isinstance(values, (tuple, list)) or len(values) > limit:
                    raise ValueError(key)
                data[group][key] = list(map(_number, values))
    return data


class Bridge(threading.Thread):
    def __init__(self, panel_url, domain, summary, timeline=None, interval=45,
                 clock=time.monotonic, json_api=False):
        super().__init__(daemon=True)
        if domain not in DOMAINS or not 30 <= interval <= 60:
            raise ValueError("invalid domain or interval")
        self.url = panel_url.rstrip("/") + "/api/actions/eval-telemetry/"
        self.runtime = panel_url.rstrip("/") + "/api/telemetry/runtime" if json_api else None
        self.domain = domain
        self.summary = summary
        self.timeline = timeline
        self.interval = interval
        self.clock = clock
        self._until = self._next = -math.inf
        self._halt = threading.Event()
        self.dropped = 0

    @property
    def capturing(self):
        return not self._halt.is_set() and self.clock() < self._until

    def _post(self, action, body):
        request = urllib.request.Request(
            self.runtime if self.runtime and action == "sample" else self.url + action,
            json.dumps(body, separators=(",", ":")).encode(),
            {"Content-Type": "application/json"})
        # Anchor before network transit so a delayed response cannot prolong capture.
        sent = self.clock()
        with urllib.request.urlopen(request, timeout=2) as response:
            reply = json.loads(response.read(131072))
        if reply["ok"] is not True:
            raise ValueError("action rejected")
        remaining = _number(reply["result"]["remaining_s"])
        if remaining > 30:
            raise ValueError("invalid capture window")
        self._until = sent + remaining

    def _tick(self):
        try:
            if self.clock() < self._next and not self.capturing:
                if self.timeline is None:
                    return
                self._post("monitor", {})
                if not self.capturing:
                    return
            self._next = self.clock() + self.interval
            data = _sample(self.domain, self.summary())
            if self.timeline is not None and self.capturing:
                rows = []
                for row in islice(self.timeline(), 256):
                    if not self.capturing:
                        break
                    x, y, z = row
                    rows.append([_number(x), _number(y), _number(z)])
                if self.capturing:
                    data["timeline"] = rows
            if not self._halt.is_set():
                self._post("sample", data)
        except Exception:
            # Fault isolation includes engine adapters. Never queue retries.
            self._until = -math.inf
            self.dropped += 1

    def run(self):
        while not self._halt.is_set():
            self._tick()
            self._halt.wait(1 if self.capturing else 2)

    def stop(self):
        self._halt.set()
