// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { N, experts } from "./telemetry.js";
export const id = "autotune-experts";
export const version = 1;
const bytes = z.int().nonnegative();
const device = z.strictObject({total_bytes:bytes,fixed_bytes:bytes,reserve_bytes:bytes});
const pool = z.strictObject({hot:z.number(),cold:z.number(),high_ids:z.array(z.int().min(0).max(N-1)).max(N)});
const input = z.strictObject({top_k:z.int().min(1).max(N).default(Math.floor(.3*N)),
  change_limit:z.number().min(.05).max(.15).default(.1), pool:pool.optional(),
  sensitivity:z.record(z.string(),z.array(z.number().nonnegative()).length(N)).optional(),
  budget:z.strictObject({gpu:device,host:device,cold_bytes:bytes.positive(),hot_bytes:bytes.positive()}).optional()});
const gates = z.strictObject({seconds:z.number().min(60),healthy:z.literal(true),defense:z.literal(true),writing:z.literal(true),
  layout_verified:z.boolean().optional(),artifacts:z.strictObject({engine:z.string().trim().min(1),weights:z.string().trim().min(1)}).optional()});
const plan = z.object({level:z.union([z.literal(1),z.literal(2)]),warm_ids:z.array(z.int()),
  precision:pool.optional(), artifacts:gates.shape.artifacts}).passthrough();
const schema = z.object({current:plan.nullable().default(null),pending:plan.nullable().default(null),
  prior:plan.nullable().default(null),approved:z.boolean().default(false),canRollback:z.boolean().default(false)});
export const stateOf = (raw:unknown) => schema.parse(raw ?? {});
type State = z.infer<typeof schema>;
const requireGate = (ok:unknown,reason:string) => { if(!ok) throw new Error(reason) };
function propose(raw:unknown, profile:unknown, current:State["current"]) {
  const p = input.parse(raw);
  const {hits,domain} = experts.parse(profile);
  const warm_ids = hits.map((_,i)=>i).filter(i=>hits[i]>0).sort((a,b)=>hits[b]-hits[a]).slice(0,p.top_k);
  requireGate(warm_ids.length,"No expert hits");
  const base = {engine:"basalt",layout:8,max_running:10,warm_ids,draft_window:4,
    precision:current?.precision,artifacts:current?.artifacts,promote:[],demote:[]};
  if(!p.sensitivity && !p.budget && !p.pool) return plan.parse({...base,level:1});
  const prior=current?.precision ?? p.pool, budget=p.budget, weights=p.sensitivity?.[domain];
  if(!prior || !budget || !weights?.some(Boolean)) throw Error("Require calibrated pool and measured capacity");
  const high=new Set(prior.high_ids), warm=new Set(warm_ids);
  requireGate(high.size===prior.high_ids.length && [2,2.25,2.5].includes(prior.hot) && prior.hot-prior.cold===.25,"Invalid tiers");
  const extra=budget.hot_bytes-budget.cold_bytes;
  requireGate(extra>0,"Invalid byte sizes");
  function available(d:z.infer<typeof device>, n:number){
    const free=d.total_bytes-d.fixed_bytes-d.reserve_bytes-n*budget!.cold_bytes;
    requireGate(Number.isSafeInteger(free)&&free>=0,"Cold tier exceeds capacity");
    return Math.floor(free/extra);
  }
  const slots=[available(budget.host,N-warm.size),available(budget.gpu,warm.size)];
  const scores=weights.map((w,i)=>w*(1+hits[i]));
  const chosen=new Set<number>();
  for(const i of scores.map((_,i)=>i).sort((a,b)=>scores[b]-scores[a])){
    const k=Number(warm.has(i));
    if(scores[i]>0 && slots[k]>0){chosen.add(i);slots[k]--}
  }
  const promote=[...chosen].filter(i=>!high.has(i)),demote=[...high].filter(i=>!chosen.has(i));
  requireGate(promote.length+demote.length<=Math.floor(p.change_limit*N),"Change budget exceeded");
  return plan.parse({...base,level:2,promote,demote,precision:{...prior,high_ids:[...chosen]},
    estimated_delta_bytes:extra*(chosen.size-high.size)});
}
export function act(s:State, op:string, body:unknown, profile:unknown){
  switch(op){
    case "plan": s.pending=propose(body,profile,s.current); s.approved=false; return s.pending;
    case "approve": requireGate(s.pending,"No candidate"); s.approved=true; return s.pending;
    case "commit": {
      if(!s.pending || !s.approved) throw Error("Approval required");
      const proof=gates.parse(body);
      if(s.pending.level===2){
        requireGate(proof.layout_verified && proof.artifacts,"Verified artifact pair required");
        s.pending.artifacts=proof.artifacts;
      }
      s.prior=s.current; s.current=s.pending; s.canRollback=true; break;
    }
    case "rollback": requireGate(s.canRollback,"No previous plan"); s.current=s.prior; s.prior=null; s.canRollback=false; break;
    default: throw Error("Unknown operation");
  }
  s.pending=null; s.approved=false; return s.current ?? {};
}
