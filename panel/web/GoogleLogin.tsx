// SPDX-License-Identifier: MPL-2.0
import {useEffect,useRef,useState} from "react"
import type {connect} from "./api"
type Client=ReturnType<typeof connect>
export function GoogleLogin({api,revision}:{api:Client;revision:number}){
 const [profile,setProfile]=useState<Awaited<ReturnType<Client["binding"]>>>()
 const [busy,setBusy]=useState(false),[error,setError]=useState(""),[pending,setPending]=useState(false)
 useEffect(()=>{if(pending&&!busy)input.current?.focus()},[pending,busy])
 const modal=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null)
 useEffect(()=>{let active=true;api.binding().then(v=>{if(active){setProfile(v);setError("")}},()=>{if(active){setProfile(undefined);setError("无法核验 Colab 账号，请刷新重试")}});return()=>{active=false}},[api,revision])
 async function act(task:()=>Promise<void>){setBusy(true);setError("");try{await task()}catch(e){setError(e instanceof Error?e.message:"操作失败")}finally{setBusy(false)}}
 function begin(){
  const win=window.open("about:blank","_blank");if(!win){setError("请允许 Google 授权弹窗");return}win.opener=null
  void act(async()=>{try{const {url}=await api.beginBinding();const u=new URL(url);if(u.origin!=="https://accounts.google.com")throw Error("无效授权地址");win.location.replace(u.href);setPending(true);input.current?.focus()}catch(e){win.close();throw e}})
 }
 function close(){if(busy)return;if(input.current)input.current.value="";modal.current?.close();if(pending)void act(async()=>{setPending(false);await api.cancelBinding()})}
 const a=profile?.account
 return <section className="card runtime op-stack" aria-label="Google Colab 连接">
  <div className="op-row"><h2>Google · Colab 算力账号</h2><span className="pill neutral">{profile?.connected?"已连接":profile?"未连接 Colab 账号":error?"状态未知":"正在核验"}</span></div>
  <p className="muted">{a?"当前账号的余额和分配来自 Google Colab。":"连接本人的 Google 账号后，可查看 Colab 余额、费率和活动实例。授权不会申请 GPU。"}</p>
  {a&&<>
   <div className="op-metrics">{[["可用余额",`${a.balance.toFixed(2)} CU`],["消耗速率",`${a.rate.toFixed(2)} CU/h`],["活动分配",a.assignments],["会话数",a.sessions]].map(([title,n])=><article className="card" key={title}><small>{title}</small><div><strong>{n}</strong></div></article>)}</div>
   <h3>当前实例</h3>{a.instances.length===0&&<p>暂无活动实例</p>}
   {a.instances.map(i=><div className="op-row" key={i.reference}><strong>{i.hardware||i.variant} · {i.shape}</strong><small>分配标识 {i.reference}</small><span className="pill neutral">观察中 · 未移交控制权</span></div>)}
   <small>更新于 {new Date(a.at).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})} 北京时间</small>
  </>}
  <div className="op-actions"><button className="primary" disabled={busy} onClick={()=>{setError("");modal.current?.showModal();modal.current?.querySelector("h2")?.focus()}}>{a?"重新授权 / 切换 Google 账号":"连接 Google / Colab"}</button>
  {a&&<button disabled={busy} onClick={()=>{if(confirm("解除 Colab 账号连接？此操作不会停止已有实例。"))void act(async()=>{await api.disconnectBinding();setProfile({connected:false})})}}>解除连接</button>}</div>
  {error&&!modal.current?.open&&<output role="alert">{error}</output>}
  <dialog ref={modal} aria-labelledby="connect-title" onCancel={e=>{e.preventDefault();close()}}>
   <form onSubmit={e=>{e.preventDefault();const field=input.current;if(!field||!field.value.trim())return;const value=field.value.trim();field.value="";void act(async()=>{try{setProfile(await api.finishBinding(value));modal.current?.close()}finally{setPending(false)}})}}>
    <h2 tabIndex={-1} id="connect-title">授权 Google Colab</h2><p>使用本人的 Google 账号，在 Google 页面完成授权后返回。面板将通过官方 API 核验余额与实例，不会申请 GPU。</p>
    {pending?<label>一次性授权码或完整回调地址<input ref={input} required type="password" autoComplete="off" placeholder="粘贴本次 Google 授权结果"/></label>:<p className="muted">授权窗口有效期 5 分钟。请勿在这里输入 Google 密码、API 密钥或访问令牌。</p>}
    {error&&<output role="alert">{error}</output>}
    <div className="op-row"><button type="button" disabled={busy} onClick={close}>取消</button>{pending?<button className="primary" disabled={busy}>验证并连接</button>:<button type="button" className="primary" disabled={busy} onClick={begin}>前往 Google 授权</button>}</div>
   </form>
  </dialog>
 </section>
}
