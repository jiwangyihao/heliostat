# SPDX-License-Identifier: MPL-2.0
"""No per-token Python callbacks. Wire format: zlib compressed LE u32 planes."""
import ctypes
import hashlib
import math
import json
from pathlib import Path
import tempfile
import os
import struct
import threading
import urllib.request
import zlib

N = 40 * 384
DOMAINS = ("code", "agents10", "defense", "writing", "general")
PLANES = ("prefill", "decode", "vram_hits", "gate_q10")
MATRIX = struct.Struct(f"<{N}I")
WIRE = struct.Struct(f"<{4*N}I")


def cas_export(value):
    """Host stores UTF-8 content in CAS; only metadata belongs in JSONB."""
    content = json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False)
    raw = content.encode()
    return dict(content=content, metadata=dict(sha256=hashlib.sha256(raw).hexdigest(),
                                              size_bytes=len(raw), mime="application/json"))


class Reporter(threading.Thread):
    def __init__(self, library, endpoint, domain, interval=45, compact=True, json_api=False):
        super().__init__(daemon=True)
        if domain not in DOMAINS or not 30 <= interval <= 60:
            raise ValueError("invalid domain or interval")
        self.library, self.endpoint, self.domain = library, endpoint, domain
        self.interval = interval
        self.stop_event = threading.Event()
        self.dropped = 0
        if json_api and not compact:
            raise ValueError("JSON requires single-plane increments")
        self.json_api = json_api
        self.compact = compact

    def _post(self, url, packet, mime):
        try:
            request = urllib.request.Request(url, data=packet, headers={
                "Content-Type": mime, "X-Expert-Domain": self.domain})
            with urllib.request.urlopen(request, timeout=3):
                return len(packet)
        except Exception:  # best effort; no retries or spooling
            self.dropped += 1
            return 0

    def flush(self, compact=False):
        """Worker only. Direct legacy calls drain four diagnostic planes."""
        wire = MATRIX if compact else WIRE
        buf = (ctypes.c_uint32 * (wire.size // 4))()
        drain = self.library.expert_drain_matrix if compact else self.library.expert_drain
        drain(buf)
        if not any(buf):
            return 0
        if self.json_api:
            if not compact:
                raise ValueError("JSON requires single-plane increments")
            data = dict(domain=self.domain, shape=[40, 384], hits=list(buf))
            return self._post(self.endpoint, json.dumps(data, separators=(",", ":")).encode(),
                              "application/json")
        return self._post(self.endpoint, zlib.compress(wire.pack(*buf), 3),
                          "application/octet-stream")

    def run(self):
        try:
            os.nice(10)  # Linux: this worker thread only
        except (AttributeError, OSError):
            pass
        self.library.expert_enable(2 if self.compact else 1)
        try:
            while not self.stop_event.wait(self.interval):
                self.flush(self.compact)
        finally:
            self.library.expert_enable(0)

    def stop(self):
        self.stop_event.set()


def artifact_dir():
    root = os.environ.get("HELIOSTAT_ARTIFACT_DIR")
    return Path(root) if root else None


def atomic_json(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as out:
        try:
            json.dump(data, out, separators=(",", ":"), allow_nan=False)
            out.flush()
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)


class Profiles:
    def __init__(self, store=None, root=None):
        self.root = root
        self.lock = threading.RLock()
        self.ema = {}
        self.totals = {}
        self.store = Path(store) if store else None
        if self.store and self.store.exists():
            data = json.loads(self.store.read_text())
            saved = {}
            if isinstance(data, dict) and "totals" in data:
                saved, data = data["ema"], data["totals"]
                if not isinstance(saved, dict) or set(saved) != set(data) or any(
                        len(row) != N or not all(type(x) in (float, int) and math.isfinite(x) and x >= 0 for x in row)
                        for row in saved.values()):
                    raise ValueError("invalid stored EMA")
            if not isinstance(data, dict) or any(
                    k not in DOMAINS or not isinstance(v, list) or len(v) not in (4*N, 5*N) or
                    not all(type(x) is int and x >= 0 for x in v) for k,v in data.items()):
                raise ValueError("invalid profile store")
            self.totals = data
            for k, v in data.items():
                if len(v) == 4*N:  # legacy panel store
                    v.extend([0]*N)
                self.ema[k] = saved.get(k) or [v[i]+v[i+N]+v[i+4*N] for i in range(N)]

    def _save(self):
        if self.store is None:
            return
        atomic_json(self.store, dict(ema=self.ema, totals=self.totals))
        if self.root:
            atomic_json(self.root / "expert-profile.json", self.profile())

    def ingest(self, domain, packet):
        if domain not in DOMAINS or not 0 < len(packet) <= WIRE.size + 1024:
            raise ValueError("invalid frame")
        stream = zlib.decompressobj()
        raw = stream.decompress(packet, WIRE.size + 1)
        if not stream.eof or stream.unused_data or len(raw) not in (MATRIX.size, WIRE.size):
            raise ValueError("incorrect frame size")
        compact = len(raw) == MATRIX.size
        values = MATRIX.unpack(raw) if compact else WIRE.unpack(raw)
        with self.lock:
            counts = self.totals.setdefault(domain, [0] * (5*N))
            for i, value in enumerate(values, 4*N if compact else 0):
                counts[i] += value
            now = values if compact else [values[i]+values[i+N] for i in range(N)]
            old = self.ema.get(domain, now)
            self.ema[domain] = [.8*a+.2*b for a,b in zip(old, now)]
            self._save()

    def profile(self, domain="all", sensitivity=None, quality=False):
        if domain not in (*DOMAINS, "all"):
            raise ValueError("unknown domain")
        with self.lock:
            groups = {k: v[:] for k,v in self.totals.items() if domain in ("all", k)}
        counts = [sum(row) for row in zip(*groups.values())] if groups else [0]*(5*N)
        hits = [counts[i+4*N]+counts[i]+counts[i+N] for i in range(N)]
        ranked = sorted((i for i in range(N) if hits[i]), key=lambda i: -hits[i])
        result = dict(filename="expert-profile.json", matrix_bytes=MATRIX.size, aggregate=counts[4*N:],
                      model="DeepSeek-V4.1-Flash-1214", shape=[40,384], domain=domain,
                      hits=hits, warm_ids=ranked[:int(N*.30)], planes={
                          k: counts[j*N:(j+1)*N] for j,k in enumerate(PLANES)},
                      domains=list(groups), bit_plan=None)
        # No quantization recommendation from frequency alone.
        if sensitivity is not None:
            if not groups or any(k not in sensitivity or len(sensitivity[k]) != N for k in groups):
                raise ValueError("missing domain calibration")
            scores = [0.0]*N
            for key, values in groups.items():
                total = sum(values[:2*N])+sum(values[4*N:])
                for i, s in enumerate(sensitivity[key]):
                    if not math.isfinite(s) or s < 0:
                        raise ValueError("invalid sensitivity")
                    scores[i] = max(scores[i], (values[i]+values[i+N]+values[i+4*N]+1)/(total+N)*s)
            hot = sorted(range(N), key=lambda i: -scores[i])[:int(N*.30)]
            result["bit_plan"] = dict(hot_ids=hot, hot_bpw=2.5 if quality else 2.25,
                                      cold_bpw=2.25 if quality else 2.0)
        return result


ROOT = artifact_dir()
PROFILES = Profiles(os.environ.get("HELIOSTAT_EXPERT_STORE") or
                    (ROOT / ".expert-history.json" if ROOT else None), ROOT)