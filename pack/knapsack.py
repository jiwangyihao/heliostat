# SPDX-License-Identifier: MPL-2.0
"""Offline ranked knapsack. Read a JSON object from a path or stdin.

Input: experts=[{id, score, params, optional record_bytes={"1.75": ..., ...}}],
hot_count, budget_bytes, optional fixed_bytes, reserve_bytes. Budget is for one
pool; deduct only overhead in that same pool. Include alignment in record_bytes.
Without measured sizes this estimates payload only, never quantizer availability.
"""
import argparse
import json
import math
import sys

GIB = 1 << 30
TIERS = (7, 8, 9, 10)  # quarter bits per weight


def integer(value, minimum=0):
    if type(value) is not int or value < minimum:
        raise ValueError(f"expected integer >= {minimum}")
    return value


def plan(experts, hot_count, budget_bytes, fixed_bytes=0, reserve_bytes=0):
    """Exact over ordered tiers: fixed hot prefix, minimal cold suffix demotion.
    For equal-size experts, ranking gives the maximum-score hot subset. Unequal
    records retain the same heat-order constraint, not a free subset selection.
    """
    if not isinstance(experts, list) or not 0 < integer(hot_count) < len(experts):
        raise ValueError("need nonempty hot and cold groups")
    room = integer(budget_bytes, 1) - integer(fixed_bytes) - integer(reserve_bytes)
    seen, items = set(), []
    for e in experts:
        key, score, count = e["id"], e["score"], integer(e["params"], 1)
        if type(key) not in (int, str) or key == "" or key in seen:
            raise ValueError("missing or duplicate expert id")
        seen.add(key)
        if type(score) not in (float, int) or not math.isfinite(score):
            raise ValueError("invalid heat score")
        if "record_bytes" in e:
            sizes = {q: integer(e["record_bytes"][f"{q/4:.2f}"], 1) for q in TIERS}
            if list(sizes.values()) != sorted(sizes.values()):
                raise ValueError("nonmonotone record sizes")
        else:
            sizes = {q: (q * count + 31) // 32 for q in TIERS}
        items.append((e, sizes))
    items.sort(key=lambda pair: (-pair[0]["score"], str(pair[0]["id"])))
    cold = items[hot_count:]
    cold_params = sum(e["params"] for e, _ in cold)
    options = []
    for hot in (9, 10):
        tiers = [hot] * hot_count + [hot-1] * len(cold)
        used = sum(s[q] for (_, s), q in zip(items, tiers))
        options.append({"hot_bpw": hot/4, "cold_bpw": (hot-1)/4,
                        "expert_bytes": used, "fits": used <= room})
    best = options[1] if options[1]["fits"] else options[0]
    hot = 10 if best is options[1] else 9
    used = best["expert_bytes"]
    tiers = [hot] * hot_count + [hot-1] * len(cold)
    for i in range(len(items)-1, hot_count-1, -1):
        if used <= room:
            break
        sizes = items[i][1]
        used -= sizes[8] - sizes[7]
        tiers[i] = 7
    if used > room:
        raise ValueError(f"budget short by {used-room} bytes even at cold floor")
    assignments = [{"id": e["id"], "params": e["params"], "bpw": q/4,
                    "record_bytes": sizes[q]} for (e, sizes), q in zip(items, tiers)]
    return {"layout_version": "ranked-v1", "plan_only": True,
            "estimated": any("record_bytes" not in e for e in experts),
            "budget_bytes": budget_bytes, "fixed_bytes": fixed_bytes,
            "reserve_bytes": reserve_bytes, "remaining_bytes": room-used,
            "expert_bytes": used, "cold_params": cold_params,
            "cold_quarter_gib": cold_params / (32 * GIB),
            "hot_count": hot_count, "tail_count": tiers.count(7),
            "candidates": options, "assignments": assignments}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", nargs="?", type=argparse.FileType("r"), default=sys.stdin)
    args = parser.parse_args()
    try:
        print(json.dumps(plan(**json.load(args.input)), indent=2, allow_nan=False))
    except (ValueError, TypeError, KeyError, OverflowError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
