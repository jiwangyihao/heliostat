# SPDX-License-Identifier: MPL-2.0
import math
from copy import deepcopy
from pack.placement import allocate
from threading import RLock
from plugins.eval_telemetry.experts import PROFILES, N, cas_export, atomic_json
from plugins.eval_telemetry.metrics import MONITOR


def propose(ema, alpha, previous, params):
    if not ema:
        raise ValueError("no routing samples")
    k = params.get("top_k", int(.3*N))
    if type(k) is not int or not 1 <= k <= N:
        raise ValueError("invalid top_k")
    hits = [sum(row) for row in zip(*ema.values())]
    warm = sorted((i for i in range(N) if hits[i]), key=lambda i: -hits[i])[:k]
    if not warm:
        raise ValueError("no expert hits")
    old = set(previous.get("warm_ids", []))
    plan = dict(engine="basalt", layout=8, max_running=10, warm_ids=warm,
                drift=len(set(warm)-old)/len(warm) if old else None,
                draft_window=4 if alpha is None else max(1,min(8,round(alpha)+1)),
                precision=previous.get("precision"), promote=[], demote=[], level=1,
                estimated_delta_bytes=None)
    plan["startup"] = dict(filename="startup-plan.json", engine="basalt", layout=8,
                           max_running=10, warm_ids=warm, draft_window=plan["draft_window"])
    sensitivity = params.get("sensitivity")
    if sensitivity is None:
        return plan
    prior = previous.get("precision") or params.get("pool")
    if prior is None:
        # Ranking only: no assumption about quantizer support or aligned sizes.
        tiers = [(2.25, 2.0), (2.5, 2.25), (2.0, 1.75)]
        plan["tier_candidates"] = [dict(hot=h, cold=c) for h, c in tiers]
        prior = dict(hot=2.25, cold=2.0, high_ids=[])
    if not prior or (prior["hot"],prior["cold"]) not in ((2.25,2.0),(2.5,2.25),(2.0,1.75),(2.25,1.75),(2.5,2.0)):
        raise ValueError("provide prepacked dual-tier pool")
    high = set(prior["high_ids"])
    if len(high) != len(prior["high_ids"]) or not all(type(i) is int and 0 <= i < N for i in high):
        raise ValueError("invalid pool IDs")
    scores = [0.0]*N
    for domain, counts in ema.items():
        weights = sensitivity.get(domain, [])
        if len(weights) != N or not all(type(v) in (int, float) and math.isfinite(v) and v >= 0 for v in weights):
            raise ValueError("invalid calibration")
        total = sum(counts)+N
        for i,v in enumerate(weights):
            scores[i] = max(scores[i], (counts[i]+1)*v/total)
    if not any(scores):
        raise ValueError("no sensitivity signal")
    if "tier_candidates" in plan:
        plan["ranked_ids"] = sorted(range(N), key=lambda i: -scores[i])[:k]
        return plan
    limit = params.get("change_limit", .10)
    if type(limit) not in (int, float) or not .05 <= limit <= .15:
        raise ValueError("change budget must be 5-15%")
    plan["change_limit"] = limit
    if "budget" in params:
        if prior["hot"] - prior["cold"] != .25:
            raise ValueError("only 0.25 bpw prepacked steps can be committed")
        chosen, remaining, delta = allocate(scores, high, warm, params["budget"], int(limit*N))
        plan.update(level=2, promote=sorted(chosen-high), demote=sorted(high-chosen),
                    estimated_delta_bytes=delta, remaining_bytes=remaining,
                    precision=dict(hot=prior["hot"], cold=prior["cold"], high_ids=sorted(chosen)))
        return plan
    # Without measured capacities only permit a same-count preview.
    plan["capacity_unverified"] = True
    wanted = set(sorted(range(N), key=lambda i: (-scores[i], i not in high, i))[:len(high)])
    count = min(int(limit*N)//2, len(wanted-high))
    up = sorted(wanted-high, key=lambda i: (-scores[i],i))[:count]
    down = sorted(high-wanted, key=lambda i: (scores[i],i))[:count]
    plan.update(level=2, promote=up, demote=down, estimated_delta_bytes=0,
                precision=dict(hot=prior["hot"], cold=prior["cold"], high_ids=sorted((high-set(down))|set(up))))
    return plan


def apply(ctx):
    state = ctx.state
    lock = RLock()
    state.update(current={}, prior=None, pending=None, approved=False, history=[])

    def plan(params):
        with PROFILES.lock:
            ema = dict(PROFILES.ema)
        samples = MONITOR.snapshot({})["samples"]
        alpha = samples.get("agents10", {}).get("dspark", {}).get("alpha")
        with lock:
            state.update(pending=None, approved=False)
            result = propose(ema, alpha, state["current"], params)
            state["pending"] = result
            return deepcopy(result)

    def approve(_):
        with lock:
            if not state["pending"]:
                raise ValueError("plan first")
            state["approved"] = True
            return deepcopy(state["pending"])

    def record(reason, before, after):
        state["history"].append(dict(reason=reason, previous=before, active=after))
        state["history"] = state["history"][-32:]

    def status(params):
        with lock:
            snapshot = deepcopy(dict(state, auto=ctx.config["auto"]))
        if params.get("export_cas") is True:
            return cas_export(snapshot)
        return snapshot

    def export_active(active):
        # Optional panel import directory only; never used by Colab workers.
        root = PROFILES.root
        if root is None:
            return
        atomic_json(root / "autotune-config.json", dict(auto=ctx.config["auto"], rollover_hours=23))
        path = root / "startup-plan.json"
        if not active:
            path.unlink(missing_ok=True)
            return
        startup = dict(active["startup"])
        if "artifacts" in active:
            startup["artifacts"] = active["artifacts"]
        atomic_json(path, startup)

    def commit(p):
        with lock:
            if not state["approved"]:
                raise ValueError("approval required")
            candidate = state["pending"]
            previous = state["current"]
            if candidate.get("capacity_unverified"):
                raise ValueError("capacity evidence required")
            if candidate["level"] == 2:
                pair = p.get("artifacts", {})
                keys = ("engine", "weights")
                if not all(isinstance(pair.get(k), str) and pair[k].strip() for k in keys):
                    raise ValueError("engine and weight artifact IDs required")
                if p.get("layout_verified") is not True:
                    raise ValueError("independent layout validation required")
                candidate = dict(candidate, artifacts={k: pair[k] for k in keys})
            elif "artifacts" in previous:
                candidate = dict(candidate, artifacts=previous["artifacts"])
            seconds = p.get("seconds", 0)
            gates = ("healthy", "defense", "writing")
            if any(p.get(k) is False for k in gates):
                record("smoke_or_quality_failed", candidate.get("artifacts"), previous.get("artifacts"))
                state.update(pending=None, approved=False)
                raise ValueError("candidate rejected; previous pair retained")
            if not (type(seconds) in (int, float) and 60 <= seconds < math.inf
                    and all(p.get(k) is True for k in gates)):
                raise ValueError("60s smoke and both quality gates required")
            export_active(candidate)
            record("commit", previous.get("artifacts"), candidate.get("artifacts"))
            state.update(prior=previous, current=candidate, pending=None, approved=False)
            return deepcopy(candidate)

    def rollback(_):
        with lock:
            if state["prior"] is None:
                raise ValueError("no previous plan")
            export_active(state["prior"])
            record("rollback", state["current"].get("artifacts"), state["prior"].get("artifacts"))
            state.update(current=state["prior"], prior=None, pending=None, approved=False)
            return deepcopy(state["current"])

    def prepare(event):
        with lock:
            try:
                result = state["pending"] or plan({})
            except ValueError:
                return
            hours = event["payload"].get("uptime_hours", 0)
            if (ctx.config["auto"] and event["topic"] == "scheduler.prewarm_triggered"
                    and event["source"] == "colab-single-rollover"
                    and type(hours) in (int, float) and 23 <= hours < math.inf):
                approve({})
        ctx.emit("experts.plan_ready", {"warm_count": len(result["warm_ids"])})
    def view():
        p = state["pending"] or state["current"]
        return {"type":"text", "value": f"Basalt · 待审批 {bool(state['pending']) and not state['approved']} · 升档 {len(p.get('promote',[]))} / 降档 {len(p.get('demote',[]))}"}
    for fn in (plan, approve, commit, rollback, status):
        ctx.register_action(fn.__name__, fn)
    ctx.register_view("tuning", view)
    ctx.on("scheduler.prewarm_triggered", prepare)
    ctx.on("deploy.planned", prepare)