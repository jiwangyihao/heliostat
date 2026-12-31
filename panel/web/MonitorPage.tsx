// SPDX-License-Identifier: MPL-2.0
import {useState} from "react"
import {useFeed} from "./Operations"
import {Usage} from "./Usage"
import type {connect} from "./api"
type N=number|null
type Stats={latest:N;avg:N;p95:N}
type WindowStats={minutes:number;count:number;errors:number;success:N;ttft:Stats;tps:Stats}
export type Snapshot={proxy:{at:number;active:number;windows:WindowStats[]};engine:{at:number;ready:boolean;models:string[]}&Record<"percent"|"context"|"slots"|"running"|"queued"|"tps"|"gpu"|"vram"|"vramTotal"|"ram"|"ramTotal"|"kv"|"disk"|"expert"|"draft"|"reused"|"prompt",N>}
const fmt=(n:N|undefined,d=1)=>n==null?"—":Number(n.toFixed(d)).toLocaleString("zh-CN",{maximumFractionDigits:d})
const time=(n:string|number)=>new Date(n).toLocaleTimeString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})
const mem=(n:N)=>fmt(n==null?null:n/2**30)
function Line({title,values}:{title:string;values:(N|undefined)[]}){
 const data=values.filter((v):v is number=>v!=null),min=Math.min(...data),max=Math.max(...data)
 const points=values.map((n,i)=>n==null?null:[6+i*288/Math.max(1,values.length-1),max===min?(n===0?54:30):54-48*(n-min)/(max-min)])
 return <article className="card"><div className="op-row"><small>{title}</small><strong>{fmt(values.at(-1),2)}</strong></div>
 {data.length?<svg viewBox="0 0 300 60" width="100%" role="img" aria-label={title}><path d="M6 6H294 M6 30H294 M6 54H294" stroke="var(--line)"/><path d={points.map((p,i)=>p?(points[i-1]?"L":"M")+p.join(" "):"").join(" ")} fill="none" stroke="var(--mint)" strokeWidth="2"/>{points.map((p,i)=>p&&<circle key={i} cx={p[0]} cy={p[1]} r="2" fill="var(--mint)"/>)}</svg>:<p className="muted">暂无有效采样</p>}<small>{data.length} 个采样点 · 本次打开以来</small></article>
}
export function MonitorPage({api}:{api:ReturnType<typeof connect>}){
 const feed=useFeed(api.monitor,5000,0,180),cu=useFeed(api.accounts,60000,0,16),[idx,choose]=useState(0)
 if(!feed.last)return <div className="ops"><div role="status">{feed.error||"正在读取实时指标…"}</div><Usage key="usage" view="monitor"/></div>
 const {engine:e,proxy:p}=feed.last,w=p.windows[idx],a=cu.last?.accounts
 const row=(title:string,value:string)=><div className="op-row" key={title}><span className="muted">{title}</span><strong>{value}</strong></div>
 return <div className="ops"><div className="op-row"><h1>实时观测</h1><small>北京时间 {time(e.at)} · 5 秒刷新</small></div>
 {feed.error&&<output role="alert">刷新失败，以下为上次采样</output>}
 <div className="card op-stack"><div className="op-row"><strong>{e.models.join(" · ")||"未发现模型"}</strong><span className={e.ready?"pill":"pill neutral"}>{e.ready?"在线":e.percent!=null?`加载中 ${fmt(e.percent)}%`:"未就绪"}</span></div>
 <div className="op-metrics">{[["运行槽位",`${fmt(e.running)} / ${fmt(e.slots)}`],["排队",fmt(e.queued)],["上下文",fmt(e.context)],["即时 tok/s",fmt(e.tps)]].map(([k,v])=><div key={k}><small>{k}</small><div><strong>{v}</strong></div></div>)}</div></div>
 <div className="op-pair"><Line title="网关并发" values={feed.rows.map(r=>r.proxy.active)}/><Line title="引擎吞吐 · tok/s" values={feed.rows.map(r=>r.engine.tps)}/></div>
 <section className="card op-stack"><div className="op-row"><h2>网关流量</h2><div className="op-actions">{p.windows.map((x,i)=><button key={i} className={idx===i?"primary":""} aria-pressed={idx===i} onClick={()=>choose(i)}>{x.minutes} 分钟</button>)}</div></div>
 {row("进行中 / 已结束",`${p.active} / ${w.count}`)}{row("失败数 / 错误率",`${w.errors} / ${w.count?fmt(100*w.errors/w.count)+"%":"—"}`)}{row("成功率",w.success==null?"—":fmt(w.success*100)+"%")}
 {row("首字 · ms",[w.ttft.latest,w.ttft.avg,w.ttft.p95].map(n=>fmt(n)).join(" / "))}{row("端到端 · tok/s",[w.tps.latest,w.tps.avg,w.tps.p95].map(n=>fmt(n)).join(" / "))}
 <small>最近 / 平均 / P95 · 首字取首个流式文本增量，吞吐按输出 token 与请求总时长计算。{w.count?"":"此窗口暂无已结束请求。"}缺测显示 —。</small></section>
 <Usage key="usage" view="monitor"/>
 <div className="op-pair"><section className="card op-stack"><h2>设备与缓存</h2>{row("GPU 利用率",e.gpu==null?"—":fmt(e.gpu)+"%")}{row("显存 · GiB",`${mem(e.vram)} / ${mem(e.vramTotal)}`)}{row("内存 · GiB",`${mem(e.ram)} / ${mem(e.ramTotal)}`)}{row("KV 已用 token",fmt(e.kv))}{row("累计复用 / 输入 token",`${fmt(e.reused)} / ${fmt(e.prompt)}`)}{row("磁盘读取 · MB",fmt(e.disk))}{row("专家命中率",fmt(e.expert,3))}{row("推测接受率",fmt(e.draft,3))}</section>
 <section className="card op-stack"><h2>Colab 点数</h2>{cu.error?<output>账号刷新失败</output>:a?.length?<>{row("账号数",String(a.length))}{row("合计余额",fmt(a.reduce((n,x)=>n+x.balance,0),2)+" CU")}{row("合计费率",fmt(a.reduce((n,x)=>n+x.rate,0),2)+" CU/h")}{row("活动分配",fmt(a.reduce((n,x)=>n+x.assignments,0)))}</>:<p>{cu.last?"未连接 Colab 账号":"正在核验账号…"}</p>}</section></div>
 <div className="op-pair"><Line title="显存 · GiB" values={feed.rows.map(r=>r.engine.vram==null?null:r.engine.vram/2**30)}/><Line title="余额 · CU" values={cu.rows.map(r=>r.accounts.reduce((n,x)=>n+x.balance,0))}/></div>
 </div>
}

function Meter({label,value,total,unit}:{label:string;value:N;total:number|null;unit:string}) {
 const percent=value==null||!total?null:Math.min(100,Math.max(0,100*value/total))
 return <div>
  <div className="op-row"><span className="muted">{label}</span><strong>{fmt(value)}{total!==100&&` / ${fmt(total)}`} {unit}</strong></div>
  <div className="meter"><div style={{width:`${percent??0}%`}}/></div>
 </div>
}

export function Overview({api}:{api:ReturnType<typeof connect>}){
 const feed=useFeed(api.monitor,5000,0,180)
 if(!feed.last)return <div className="ops" role="status">{feed.error||"正在读取概览…"}</div>
 const {engine:e,proxy:p}=feed.last
 const gib=(n:N)=>n==null?null:n/2**30
 return <div className="ops overview">
  <div className="op-row"><h1>概览</h1><small>北京时间 {time(e.at)} · 5 秒刷新</small></div>
  {feed.error&&<output role="alert">刷新失败，以下为上次采样</output>}
  <section className="card op-stack">
   <div className="op-row"><h2>{e.models.join(" · ")||"未发现模型"}</h2><span className={e.ready?"pill":"pill neutral"}>{e.ready?"在线":"未就绪"}</span></div>
   <div className="op-metrics">{[["运行槽位",`${fmt(e.running)} / ${fmt(e.slots)}`],["排队请求",fmt(e.queued)],["网关并发",fmt(p.active)],["即时吞吐 · tok/s",fmt(e.tps)]].map(([k,v])=><div key={k}><small>{k}</small><div><strong>{v}</strong></div></div>)}</div>
  </section>
 <div className="op-pair"><Line title="网关并发" values={feed.rows.map(r=>r.proxy.active)}/><Line title="引擎吞吐 · tok/s" values={feed.rows.map(r=>r.engine.tps)}/></div>
  <div className="op-pair">
   <section className="card op-stack"><h2>资源占用</h2>
    <Meter label="GPU 利用率" value={e.gpu} total={100} unit="%"/>
    <Meter label="显存" value={gib(e.vram)} total={gib(e.vramTotal)} unit="GiB"/>
    <Meter label="内存" value={gib(e.ram)} total={gib(e.ramTotal)} unit="GiB"/>
   </section>
   <section className="card op-stack">
    <div className="op-row"><h2>网关表现</h2><a href="#metrics">实时观测 →</a></div>
    <div className="window-grid muted"><span>时间窗口</span><span>已结束</span><span>成功率</span><span>首字 P95</span></div>
    {p.windows.map(x=><div className="window-grid" key={x.minutes}><span>{x.minutes} 分钟</span><strong>{fmt(x.count)}</strong><strong>{x.success==null?"—":`${fmt(100*x.success)}%`}</strong><strong>{fmt(x.ttft.p95)} ms</strong></div>)}
   </section>
  </div>
 </div>
}
