#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Barrier-synchronized, usage-accounted OpenAI SSE trials."""
import argparse
import concurrent.futures
import json
import math
import threading
import time
import uuid
import urllib.request
from pathlib import Path

SCENARIOS = {"4+1": (5, True), "8": (8, False), "10": (10, False), "9+1": (10, True)}


def stats(values):
    seq = sorted(x for x in values if x is not None)
    return {"n": len(seq), **{f"p{p}": seq[math.ceil(len(seq)*p/100)-1] if seq else None
                            for p in (50, 95, 99)}}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("unexpected API redirect")


def request(args, prompt, stream, request_id=None):
    payload = dict(model=args.model, messages=[dict(role="user", content=prompt)],
                   stream=stream, temperature=0, seed=42, max_tokens=args.max_tokens)
    if stream:
        payload["stream_options"] = {"include_usage": True}
    headers = {"Content-Type": "application/json"}
    if request_id:
        headers["X-Request-ID"] = request_id
    req = urllib.request.Request(args.base_url.rstrip("/") + "/chat/completions",
                                 json.dumps(payload).encode(), headers)
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect).open(req, timeout=args.timeout)


def lane(args, barrier, index, long_prompt):
    prompt = long_prompt or f"Lane {index}: enumerate the integers from one to ten thousand."
    ticks = []
    usage = {}
    finish = None
    row = dict(request_id=uuid.uuid4().hex, lane=index, long=bool(long_prompt), tps=None, tokens=0, ttft_ms=None,
               tpot_ms=None, itl_ms=[], chunk_ms=[])
    barrier.wait(timeout=30)
    start = time.monotonic()
    try:
        with request(args, prompt, True, row["request_id"]) as response:
            for line in response:
                if not line.startswith(b"data:"):
                    continue
                raw = line[5:].strip()
                if raw == b"[DONE]":
                    break
                event = json.loads(raw)
                if event.get("error"):
                    raise RuntimeError
                usage = event.get("usage") or usage
                for choice in event.get("choices", []):
                    delta = choice.get("delta", {})
                    if delta.get("reasoning_content") or delta.get("reasoning"):
                        raise ValueError("disable thinking")
                    if delta.get("content"):
                        ticks.append(time.monotonic())
                    finish = choice.get("finish_reason") or finish
            else:
                raise EOFError
        n = usage["completion_tokens"]
        if (type(n) is not int or n < 1 or not ticks or finish not in ("stop", "length") or
                (usage.get("completion_tokens_details") or {}).get("reasoning_tokens")):
            raise ValueError
        row["prompt_tokens"] = usage.get("prompt_tokens")
        if long_prompt and row["prompt_tokens"] != args.long_tokens:
            raise ValueError("long prompt length mismatch")
        gaps = [(b-a)*1000 for a, b in zip(ticks, ticks[1:])]
        row.update(tokens=n, ttft_ms=1000*(ticks[0]-start), first=ticks[0], last=ticks[-1],
                   chunk_ms=gaps, itl_ms=gaps if args.token_events and n == len(ticks) else [])
        if n > 1 and ticks[-1] > ticks[0]:
            row["tps"] = (n-1)/(ticks[-1]-ticks[0])
            row["tpot_ms"] = 1000/row["tps"]
    except Exception as exc:
        row["error"] = type(exc).__name__
    row.update(start=start, end=time.monotonic())
    return row


def same_step(path, rows):
    if not path or not path.is_file():
        return False
    ids = {r["request_id"] for r in rows}
    with path.open() as trace:
        for line in trace:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict) or event.get("phase") != "decode":
                continue
            progress = event.get("accepted_tokens")
            if (type(event.get("step")) is int and isinstance(progress, dict) and
                    all(type(progress.get(i)) is int and progress[i] > 0 for i in ids)):
                return True
    return False


def run(args):
    count, mixed = SCENARIOS[args.scenario]
    long_prompt = args.long_prompt.read_text() if mixed and args.long_prompt else None
    if mixed and not long_prompt:
        raise ValueError("empty long prompt")
    barrier = threading.Barrier(count)
    with concurrent.futures.ThreadPoolExecutor(count) as pool:
        futures = [pool.submit(lane, args, barrier, i, long_prompt if mixed and i == count else None)
                   for i in range(1, count+1)]
        rows = [f.result() for f in futures]
    origin = min(r["start"] for r in rows)
    for r in rows:
        for k in ("start", "first", "last", "end"):
            if k in r:
                r[k] -= origin
    wall = max(r["end"] for r in rows)
    usable = [r for r in rows if r["tps"] is not None]
    overlap = (min(r["last"] for r in usable) - max(r["first"] for r in usable)
               if len(usable) == count else 0)
    slow = min(usable, key=lambda r: r["tps"], default={})
    tokens = sum(r["tokens"] for r in rows)
    cu = args.cu_hour * wall / 3600 if args.cu_hour else None
    return dict(scenario=args.scenario, cache=args.cache, feature_label=args.feature_label,
                lanes=rows, wall_s=wall, sse_overlap=overlap > 0,
                decode_status="verified" if overlap > 0 and same_step(args.trace, rows) else "unverified", overlap_s=max(0, overlap),
                failures=sum("error" in r for r in rows), slowest_lane=slow.get("lane"),
                slowest_tps=slow.get("tps"), output_tokens=tokens, aggregate_tps=tokens/wall,
                cu_hour=args.cu_hour, cu=cu, tokens_per_cu=tokens/cu if cu else None,
                ttft_ms=stats(r["ttft_ms"] for r in rows), tpot_ms=stats(r["tpot_ms"] for r in rows),
                itl_ms=stats(x for r in rows for x in r["itl_ms"]),
                chunk_ms=stats(x for r in rows for x in r["chunk_ms"]))


def markdown(report):
    lines = ["# SSE benchmark", "", "Lane | Long | Tokens | TPS | TTFT ms | Error",
             "---|---|---|---|---|---"]
    for row in report["lanes"]:
        lines.append(" | ".join(str(row.get(k) if row.get(k) is not None else "NA")
                                for k in ("lane", "long", "tokens", "tps", "ttft_ms", "error")))
    lines.extend(["", *[f"- {k}: {v}" for k, v in report.items() if k != "lanes"]])
    return "\n".join(lines) + "\n"


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--base-url", required=True)
    p.add_argument("--model", required=True)
    p.add_argument("--scenario", choices=SCENARIOS, default="10")
    p.add_argument("--cache", choices=["cold", "warm"], required=True)
    p.add_argument("--feature-label", default=None)
    p.add_argument("--cu-hour", type=float)
    p.add_argument("--long-prompt", type=Path)
    p.add_argument("--long-tokens", type=int, default=32768)
    p.add_argument("--max-tokens", type=int, default=256)
    p.add_argument("--timeout", type=float, default=4 * 60 * 60)
    p.add_argument("--token-events", action="store_true")
    p.add_argument("--trace", type=Path)
    p.add_argument("--output", type=Path, required=True)
    a = p.parse_args()
    if a.cu_hour is not None and (not math.isfinite(a.cu_hour) or a.cu_hour <= 0):
        p.error("positive measured CU/h required")
    if SCENARIOS[a.scenario][1] and not a.long_prompt:
        p.error("mixed trials require --long-prompt")
    report = run(a)
    a.output.with_suffix(".json").write_text(json.dumps(report, indent=2))
    a.output.with_suffix(".md").write_text(markdown(report))
    return int(not report["sse_overlap"] or (a.trace is not None and report["decode_status"] != "verified"))


if __name__ == "__main__":
    raise SystemExit(main())
