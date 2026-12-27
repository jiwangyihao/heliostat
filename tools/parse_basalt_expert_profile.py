#!/usr/bin/env python3
# SPDX-License-Identifier: MPL-2.0
"""Parse Basalt native expert profile (.prof) and optionally convert to  40x384 JSON / placement summary."""
import argparse
import json
import pathlib
import struct


def parse_prof(path: pathlib.Path) -> dict:
    raw = path.read_bytes()
    if len(raw) < 20:
        raise ValueError(f"Profile too small ({len(raw)} B)")
    version, n_layers, n_expert, n_ranked, n_total = struct.unpack_from("<5I", raw, 0)
    if version != 1:
        raise ValueError(f"Unsupported profile version: {version}")
    pair_off = 20
    pair_bytes = n_ranked * 4
    pairs = []
    for i in range(n_ranked):
        l, e = struct.unpack_from("<2H", raw, pair_off + i * 4)
        pairs.append((l, e))
    table_off = pair_off + pair_bytes
    n_cells = n_layers * n_expert
    ranks = list(struct.unpack_from(f"<{n_cells}i", raw, table_off))
    return {
        "version": version,
        "n_layers": n_layers,
        "n_expert": n_expert,
        "n_ranked": n_ranked,
        "top20_pairs": pairs[:20],
        "ranks": ranks,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("prof", type=pathlib.Path)
    ap.add_argument("--summary-out", type=pathlib.Path)
    args = ap.parse_args()
    info = parse_prof(args.prof)
    n_l, n_e = info["n_layers"], info["n_expert"]
    ranks = info["ranks"]
    # Per-layer concentration: how many experts per layer fall in global top 40% (hot tier for 2.25/2.00)
    cutoff = int(0.40 * n_l * n_e)
    hot_per_layer = [
        sum(1 for e in range(n_e) if 0 <= ranks[l * n_e + e] < cutoff)
        for l in range(n_l)
    ]
    out = {
        "n_layers": n_l,
        "n_expert": n_e,
        "n_ranked": info["n_ranked"],
        "top20_pairs": info["top20_pairs"],
        "top40pct_hot_per_layer_min_med_max": [
            min(hot_per_layer),
            sorted(hot_per_layer)[len(hot_per_layer) // 2],
            max(hot_per_layer),
        ],
        "hot_per_layer_top40pct": hot_per_layer,
    }
    if args.summary_out:
        args.summary_out.write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in out.items() if k != "hot_per_layer_top40pct"}, indent=2))


if __name__ == "__main__":
    main()
