// SPDX-License-Identifier: MPL-2.0
import {useEffect,useMemo,useState,type ComponentType} from "react"
import {RefreshCw} from "lucide-react"
import type {connect,Engine} from "./api"
import {message,Observability,useFeed} from "./Operations"

type Client=ReturnType<typeof connect>
export type ExtensionProps={engine:Engine;api:Pick<Client,"deploy"|"experts"|"tune"> & {control:(action:"start"|"stop"|"status")=>Promise<unknown>}}
export type Extension={id:string;title:string;View:ComponentType<ExtensionProps>}
// Only modules shipped with this build can contribute UI. Never import server-provided URLs.
const available=Object.values(import.meta.glob<Extension>("./extensions/*.tsx",{eager:true,import:"default"}))

export function Extensions({api}:{api:Client}){
  const bridge=useMemo(()=>({deploy:api.deploy,tune:api.tune,experts:api.experts}),[api])
  const [revision,refresh]=useState(0)
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState("")
  const [hash,setHash]=useState(location.hash)
  const inventory=useFeed(api.engines,15000,revision)
  const installed=useFeed(api.plugins,30000,revision)
  const engines=inventory.error?[]:inventory.last?.engines??[]
  const entries=engines.flatMap(engine=>{
    const manifest=available.find(m=>m.id===engine.id)
    return engine.enabled&&manifest?[{...manifest,engine,href:`#plugin-${manifest.id}`}]:[]
  })
  const active=entries.find(e=>e.href===hash)
  const metrics=hash==="#metrics"
  useEffect(()=>{
    const change=()=>{setHash(location.hash);document.querySelector(".workspace")?.scrollTo(0,0)}
    window.addEventListener("hashchange",change)
    return ()=>window.removeEventListener("hashchange",change)
  },[])
  useEffect(()=>{
    if(hash.startsWith("#plugin-")&&!active&&inventory.last&&!inventory.error){
      history.replaceState(null,"","#plugins");setHash("#plugins")
    }
  },[hash,active,inventory.last,inventory.error])
  async function run(label:string,task:()=>Promise<unknown>){
    setBusy(true);setNotice(label+"中…")
    try{await task();setNotice(label+"完成");refresh(n=>n+1)}
    catch(e){setNotice(label+"失败 · "+message(e))}
    finally{setBusy(false)}
  }
  return <div className="ops">
    <div className="op-row"><h1>插件与观测</h1><button disabled={busy} onClick={()=>refresh(n=>n+1)}><RefreshCw size={14}/>刷新状态</button></div>
    <div className="extension-links" role="navigation" aria-label="插件导航">
      {[{href:"#plugins",title:"插件管理"},{href:"#metrics",title:"实时观测"},...entries].map(link=>
        <a key={link.href} href={link.href} aria-current={link.href===(active?.href??(metrics?"#metrics":"#plugins"))?"page":undefined}>{link.title}</a>)}
    </div>
    {notice&&<div className="op-notice op-row" role="status">{notice}<button onClick={()=>setNotice("")}>关闭</button></div>}
    {metrics?<Observability api={api}/>:active?<active.View engine={active.engine} key={active.id} api={{...bridge,control:action=>api.controlEngine(active.id,action),deploy:()=>inventory.last?.active===active.id?api.deploy():Promise.reject(Error("请先选择该引擎"))}}/>:<>
      <section className="card op-stack"><h2>模型引擎</h2>
        {inventory.error?<div role="alert">{inventory.error}</div>:!inventory.last?<small>正在获取引擎…</small>:!engines.length&&<small>尚未安装模型引擎</small>}
        {engines.map(engine=><div className="op-row plugin-line" key={engine.id}>
          <div><strong>{engine.label}</strong> <span className={engine.enabled&&engine.ready?"pill":"pill neutral"}>{!engine.enabled?"已停用":engine.ready?"已就绪":"已启用 · 未就绪"}</span>
            <p className="muted">{engine.models.join(" · ")||"暂无模型"}</p></div>
          {engine.enabled&&engines.length>1&&(inventory.last?.active===engine.id?<span className="pill">当前部署目标</span>:<button disabled={busy} onClick={()=>run("切换部署目标",()=>api.selectEngine(engine.id))}>选择引擎</button>)}
          <button disabled={busy} onClick={()=>{
            if(!engine.enabled||confirm(`停用 ${engine.label}？该引擎的扩展页面将被移除。`))
              run(engine.enabled?"停用":"启用",()=>api.enable(engine.id,!engine.enabled))
          }}>{engine.enabled?"停用":"启用"}</button>
        </div>)}
      </section>
      <section className="card op-stack"><h2>已安装插件</h2>
        {installed.error?<div role="alert">{installed.error}</div>:!installed.last?<small>正在读取插件…</small>:!installed.last.plugins.length&&<small>暂无插件</small>}
        {installed.last?.plugins.map(({id,version})=><div className="op-row plugin-line" key={id}><div>{id} <small>v{version}</small></div>
          <button disabled={busy} onClick={()=>{if(confirm(`确认热重载 ${id}？`))run(id+" 热重载",()=>api.reload(id))}}>热重载</button></div>)}
      </section>
    </>}
  </div>
}
