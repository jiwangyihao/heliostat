// SPDX-License-Identifier: MPL-2.0
import {useEffect, useState} from "react"
import {RefreshCw} from "lucide-react"
import type {connect, Snapshot} from "./api"
import {GoogleLogin} from "./GoogleLogin"
import {Trend} from "./charts"
import "./operations.css"

type Client = ReturnType<typeof connect>
type Props = {api:Client}
export const message = (e:unknown) => e instanceof Error ? e.message : "请求失败"

export function useFeed<T>(fetcher:()=>Promise<T>, delay:number, revision=0, limit=1){
  const [rows,setRows]=useState<T[]>([])
  const [error,setError]=useState("")
  useEffect(()=>{
    let alive=true, timer=0
    async function load(){
      try {
        const next=await fetcher()
        if(alive){setRows(prev=>[...prev,next].slice(-limit));setError("")}
      } catch(e){if(alive)setError(message(e))}
      if(alive && delay)timer=window.setTimeout(load,delay)
    }
    load()
    return ()=>{alive=false;clearTimeout(timer)}
  },[fetcher,delay,revision,limit])
  return {rows,last:rows.at(-1),error}
}

export function Instances({api}:Props){
 const [revision,refresh]=useState(0)
 return <div className="ops"><div className="op-row"><h1>算力实例</h1><button onClick={()=>refresh(n=>n+1)}><RefreshCw size={14}/> 刷新状态</button></div>
  <GoogleLogin api={api} revision={revision}/>
 </div>
}
const groups={scheduler:"调度",kv:"KV 缓存",hardware:"硬件与 CU"}
const sceneNames:Record<string,string>={default:"默认场景",agents10:"多路智能体",code:"代码",general:"通用",defense:"防御分析",writing:"写作"}
const metricNames:Record<string,string>={"total_tps":"总吞吐 · tok/s","c16_agg_wall_tps":"16 路总吞吐 · tok/s","c16_agg_decode_tps":"16 路解码 · tok/s","single_tps":"单路吞吐 · tok/s","ttft_p50_ms":"首字 P50 · ms","ttft_p95_ms":"首字 P95 · ms","itl_p95_ms":"词间延迟 P95 · ms","c16_itl_p95_ms":"16 路词间延迟 P95 · ms","slowest_lane_tps":"最慢路 · tok/s","lane_tps":"各路吞吐 · tok/s","batch_slots":"批处理槽位","preemptions":"抢占次数","max_context":"最大上下文","prefix_min":"最小前缀长度","c10_prefix_hit_pct":"10 路前缀命中率 · %","c16_prefix_hit_pct":"16 路前缀命中率 · %","expert_total":"专家总数","vram_expert_slots":"显存专家槽位","ram_experts_mib":"内存专家 · MiB","vram_hit_rate":"显存命中率","pcie_share":"PCIe 占比","tmpfs_gib":"内存盘 · GiB","ple_row_cache":"外表行缓存","spec_window":"推测窗口","mean_draft_len":"平均草稿长度","cu_per_hour":"消耗速率 · CU/h","cu_balance":"可用余额 · CU","vram_used_mib":"已用显存 · MiB","vram_total_mib":"显存总量 · MiB","ram_used_mib":"已用内存 · MiB","ram_total_mib":"内存总量 · MiB"}
export function Observability({api}:Props){
  const [revision,refresh]=useState(0)
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState("")
  const [domain,setDomain]=useState("")
  const feed=useFeed<Snapshot>(api.status,3000,revision,60)
  const status=feed.last
  const domains=status?.samples.map(s=>s.domain)??[]
  const selected=domains.includes(domain)?domain:domains[0]??""
  const history=feed.rows.map<Snapshot["samples"][number]>(row=>row.samples.find(s=>s.domain===selected)??{domain:selected})
  const remaining=Math.ceil(status?.remaining_s??0)
  async function run(label:string,task:()=>Promise<unknown>){
    setBusy(true);setNotice(label+"…")
    try{await task();setNotice(label+" · 已完成");refresh(v=>v+1)}
    catch(e){setNotice(label+" · "+message(e))}
    finally{setBusy(false)}
  }
  if(!status)return <div className="op-stack" role="status">{feed.error||"正在读取采样…"}</div>
  return <div className="op-stack">
    {feed.error&&<div role="alert">{feed.error} · 显示上次快照</div>}
    {notice&&<div className="op-notice op-row" role="status">{notice}<button onClick={()=>setNotice("")}>关闭</button></div>}
    <fieldset className="op-stack" disabled={busy||!!feed.error}>
      <div className="op-row"><h2>实时观测</h2><small>最近 {history.length} 次采样 · 每 3 秒刷新</small>
        <select aria-label="场景" value={selected} onChange={e=>setDomain(e.target.value)}>{!domains.length&&<option value="">暂无样本</option>}{domains.map(d=><option key={d} value={d}>{sceneNames[d]??d}</option>)}</select>
        <button role="switch" aria-checked={remaining>0} onClick={()=>run("深度采样",()=>api.capture(remaining>0?0:30))}>{remaining>0?`停止深采 · ${remaining}s`:"开启深采 30s"}</button></div>
      <div className="op-pair">
        <Trend history={history} group="scheduler" field="total_tps" title="总吞吐 · TPS" color="#60dfc4"/>
        <Trend history={history} group="hardware" field="cu_per_hour" title="消耗 · CU/h" color="#f5be74"/>
      </div>
      <details className="card"><summary>采样详情 · {(sceneNames[selected]??selected)||"暂无样本"}</summary><div className="op-grid">
        {Object.entries(groups).map(([key,title])=>{
          const items=Object.entries(history.at(-1)?.[key]??{}).filter(([,v])=>v!=null&&typeof v!=="object")
          return <div key={key}><h4>{title}</h4>{!items.length&&<small>暂无数据</small>}{items.map(([k,v])=><div className="op-row" key={k}><small>{metricNames[k]??k}</small>{String(v)}</div>)}</div>
        })}
      </div></details>

    </fieldset>
  </div>
}
