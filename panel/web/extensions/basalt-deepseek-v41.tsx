// SPDX-License-Identifier: MPL-2.0
import {useEffect,useRef,useState} from "react"
import type {Params} from "../api"
import type {Extension, ExtensionProps as Props} from "../Extensions"
import {useFeed,message} from "../Operations"

function EngineView({api,engine}:Props){
  const [revision,refresh]=useState(0)
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState("")
  const routing=engine.extensions.includes("experts")
  const tuning=engine.extensions.includes("tuning")
  const run:Run=async(label,task)=>{
    setBusy(true);setNotice(label+"…")
    try{await task();setNotice(label+" · 已完成");refresh(v=>v+1)}
    catch(e){setNotice(label+" · "+message(e))}
    finally{setBusy(false)}
  }
  return <fieldset className="op-stack" disabled={busy}>
    <div className="op-row"><h2>{engine.label}</h2><button onClick={()=>run("部署计划",api.deploy)}>生成部署计划</button></div>
    {notice&&<div className="op-notice" role="status">{notice}</div>}
    {routing&&<Routing api={api} revision={revision}/>}
    {tuning&&<Tuning api={api} revision={revision} run={run}/>}
  </fieldset>
}
function Routing({api,revision}:Pick<Props,"api"> & {revision:number}){
  const heat=useFeed(api.experts,15000,revision)
  return <div className="card">{heat.error?<div role="alert">{heat.error}</div>:!heat.last?"正在读取专家路由…":heat.last.hits.length!==count?"专家路由尺寸错误":<Heatmap hits={heat.last.hits}/>}</div>
 }

export default {id:"basalt-deepseek-v41",title:"专家调优",View:EngineView} satisfies Extension

type Candidate={level:1|2;warm_ids:number[];promote?:number[];demote?:number[]}
type Approval={current?:Candidate;pending?:Candidate;approved:boolean;canRollback:boolean}
type Run=(label:string,task:()=>Promise<unknown>)=>Promise<void>
const count=40*384
function Tuning({api,run,revision}:Pick<Props,"api"> & {run:Run;revision:number}){
  const [approval,setApproval]=useState<Approval>()
  const [fault,setFault]=useState("")
  const [level,setLevel]=useState("1")
  const [top,setTop]=useState(Math.floor(count*.3))
  const [limit,setLimit]=useState(10)
  const [file,setFile]=useState<File>()
  const picker=useRef<HTMLInputElement>(null)
  const [refresh,bump]=useState(0)
  useEffect(()=>{
    let active=true
    setApproval(undefined);setFault("")
    api.tune("status").then(value=>{if(active)setApproval(value as Approval)}).catch(e=>{if(active)setFault(message(e))})
    return ()=>{active=false}
  },[api,revision,refresh])
  const candidate=approval?.pending
  async function propose(){
    const params:Params={top_k:top,change_limit:limit/100}
    if(level==="2"){
      if(!file)throw Error("请先导入校准文件")
      let data:Params
      try{data=JSON.parse(await file.text())}catch{throw Error("校准文件无法解析，请检查格式")}
      const {pool,budget,sensitivity}=data??{}
      if(!budget||!sensitivity||typeof sensitivity!=="object"||Array.isArray(sensitivity)||!Object.keys(sensitivity).length||
        Object.values(sensitivity).some(row=>!Array.isArray(row)||row.length!==count||row.some(n=>!Number.isFinite(n)||n<0)))
        throw Error("需要 budget 和按场景提供的 sensitivity，每组 15,360 个非负数")
      Object.assign(params,{pool,budget,sensitivity})
    }
    return api.tune("plan",params)
  }
  return <section className="card op-tuning">
    <div className="op-row"><h3>专家调优</h3><button onClick={()=>bump(n=>n+1)}>刷新审批状态</button></div>
    {fault?<div role="alert">{fault}</div>:!approval?<small>读取审批状态…</small>:<div className="op-actions">
      <span className="pill neutral">当前 {approval.current?`L${approval.current.level}`:"未部署"}</span>
      <span className="pill neutral">{candidate?`L${candidate.level} · ${approval.approved?"已批准":"待批准"}`:"暂无候选"}</span>
      {candidate&&<small>预热 {candidate.warm_ids.length} · 升档 {candidate.promote?.length??0} · 降档 {candidate.demote?.length??0}</small>}
    </div>}
    <div className="op-pair">
      <label>计划类型<select value={level} onChange={e=>{setLevel(e.target.value);setFile(undefined)}}><option value="1">L1 · 专家预热</option><option value="2">L2 · 混合精度</option></select></label>
      <label>预热上限 · {top}<input type="range" min={1} max={count} value={top} onChange={e=>setTop(+e.target.value)}/></label>
      {level==="2"&&<>
        <div className="calibration-picker">
          <input hidden ref={picker} type="file" accept=".json,application/json" onChange={e=>setFile(e.target.files?.[0])}/>
          <button type="button" onClick={()=>picker.current?.click()}>选择校准文件</button>
          <small aria-live="polite">{file?.name??"未选择文件"}</small>
          <small>JSON · 专家池、敏感度与预算，不含凭据</small>
        </div>
        <label>变更上限 · {limit}%<input type="range" min={5} max={15} value={limit} onChange={e=>setLimit(+e.target.value)}/></label>
      </>}
    </div>
    <div className="op-actions">
      <button className="primary" disabled={!approval||(level==="2"&&!file)} onClick={()=>{if(!candidate||window.confirm("替换现有候选并重置审批？"))run(`L${level} 计划`,propose)}}>生成计划</button>
      <button disabled={!candidate||approval?.approved} onClick={()=>run("批准候选",()=>api.tune("approve"))}>批准候选</button>
      <button disabled={!approval?.canRollback} onClick={()=>{if(window.confirm("确认回滚到上一版？"))run("回滚",()=>api.tune("rollback"))}}>回滚上一版</button>
    </div>
    {candidate&&<form onSubmit={e=>{
      e.preventDefault()
      const fields=new FormData(e.currentTarget)
      const proof:Params={seconds:Number(fields.get("seconds")),healthy:fields.has("healthy"),defense:fields.has("defense"),writing:fields.has("writing")}
      if(candidate.level===2)Object.assign(proof,{layout_verified:fields.has("layout"),artifacts:{engine:fields.get("engine"),weights:fields.get("weights")}})
      if(window.confirm(`确认提交 L${candidate.level} 候选？`))run("验证并提交",()=>api.tune("commit",proof))
    }}>
      <h4>提交证据 · L{candidate.level}</h4>
      <div className="op-actions"><label>健康观测时间（秒）<input name="seconds" required type="number" min={60} placeholder="至少 60"/></label>
        {candidate.level===2&&<><label>引擎产物标识<input name="engine" required/></label><label>权重产物标识<input name="weights" required/></label></>}
      </div>
      <div className="op-actions">{Object.entries({healthy:"健康检查",defense:"防御验证",writing:"写作验证",...(candidate.level===2?{layout:"布局验证"}:{})}).map(([name,text])=><label key={name}><input required type="checkbox" name={name}/>{text}通过</label>)}
        <button disabled={!approval?.approved}>验证并提交</button></div>
    </form>}
  </section>
}


export function Heatmap({hits}:{hits:number[]}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const max = hits.length === 40*384 ? Math.max(...hits) : 0
  useEffect(()=>{
    const c = ref.current!.getContext("2d")!
    c.clearRect(0,0,1536,240)
    if(hits.length!==40*384) return
    hits.forEach((v,i)=>{
      const t = Math.log1p(v)/Math.log1p(max||1)
      c.fillStyle = `hsl(${200-155*t} 75% ${12+55*t}%)`
      c.fillRect((i%384)*4, Math.floor(i/384)*6, 3, 5)
    })
  },[hits,max])
  return <section><div className="row"><h2>专家路由 · 40 层 × 384 专家</h2><small>{max?`峰值 ${max} · 对数色阶`:"暂无命中"}</small></div>
    <canvas width={1536} height={240} ref={ref} aria-label="专家热力图" onMouseMove={e=>{
      const el=e.currentTarget, rect=el.getBoundingClientRect()
      const x=Math.floor((e.clientX-rect.left)*384/rect.width), y=Math.floor((e.clientY-rect.top)*40/rect.height)
      el.title=`层 ${y} / 专家 ${x} · ${hits[y*384+x]??"NA"} 次`
    }}/></section>
}
