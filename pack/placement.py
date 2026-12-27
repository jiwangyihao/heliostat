# SPDX-License-Identifier: MPL-2.0
"""Offline allocation for a prepacked pool with uniform per-tier record sizes."""


def allocate(scores, previous, gpu_ids, budget, max_changes):
    """Exact equal-cost knapsack per fixed placement, before the churn cap."""
    low, high = budget["cold_bytes"], budget["hot_bytes"]
    if not all(type(x) is int and x > 0 for x in (low, high)) or high <= low:
        raise ValueError("supply actual aligned bytes per expert for both tiers")
    gpu_ids = set(gpu_ids)
    if not gpu_ids.issubset(range(len(scores))):
        raise ValueError("unknown expert")
    devices = {"gpu": set(gpu_ids), "host": set(range(len(scores))) - set(gpu_ids)}
    selected, remaining, changes = set(), {}, 0
    for device, ids in devices.items():
        # fixed_bytes includes table, non-expert weights and measured runtime buffers.
        total, fixed, reserve = [budget[device][k] for k in ("total_bytes", "fixed_bytes", "reserve_bytes")]
        if not all(type(x) is int and x >= 0 for x in (total, fixed, reserve)) or not reserve:
            raise ValueError("missing capacity or safety reserve")
        room = total - fixed - reserve - len(ids)*low
        if room < 0:
            raise ValueError(device + ": cold tier exceeds budget")
        count = min(len(ids), room // (high-low))
        existing = ids & previous
        ranked = sorted(ids, key=lambda i: (-scores[i], i not in existing, i))
        chosen = set(ranked[:count])
        selected.update(chosen)
        changes += len(existing ^ chosen)
        remaining[device] = room - count*(high-low)
    if changes > max_changes:
        raise ValueError("change budget exceeded; stage a separate offline repack")
    return selected, remaining, (len(selected)-len(previous))*(high-low)
