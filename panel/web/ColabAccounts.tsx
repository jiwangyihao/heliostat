// SPDX-License-Identifier: MPL-2.0
import React, {useEffect, useRef, useState} from "react"
import {RefreshCw} from "lucide-react"
import type {connect, ColabAccountSummary, ColabRotationStatus} from "./api"
import "./operations.css"

type Client = ReturnType<typeof connect>
const message = (e:unknown) => e instanceof Error ? e.message : "请求失败"
const statusNames:Record<ColabAccountSummary["status"],string> = {
  connected:"可用", leased:"租用中", cooldown:"冷却中", disabled:"已禁用",
}
const time = (value:string) => new Date(value).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})

export function ColabAccounts({api,admin}:{api:Client;admin:boolean}){
  const [accounts,setAccounts]=useState<ColabAccountSummary[]>()
  const [rotation,setRotation]=useState<ColabRotationStatus>()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState("")
  const [notice,setNotice]=useState("")
  const [revision,setRevision]=useState(0)
  const [modal,setModal]=useState<{accountId?:string}|null>(null)
  const [pending,setPending]=useState(false)
  const [flowError,setFlowError]=useState("")
  const modalRef=useRef<HTMLDialogElement>(null), inputRef=useRef<HTMLInputElement>(null), labelRef=useRef<HTMLInputElement>(null)

  useEffect(()=>{
    let alive=true
    setError("")
    Promise.all([api.accounts(), admin ? api.rotationStatus() : Promise.resolve(undefined)]).then(([list,rot])=>{
      if(!alive) return
      setAccounts(list.accounts)
      setRotation(rot?.rotation)
    }, err=>{
      if(!alive) return
      setAccounts(undefined)
      setRotation(undefined)
      setError(message(err))
    })
    return ()=>{alive=false}
  },[api,admin,revision])

  async function act(label:string, task:()=>Promise<string|unknown>){
    setBusy(true); setNotice(label+"…"); setError("")
    try {
      const result=await task()
      setNotice(typeof result==="string" ? result : label+" · 已完成")
      setRevision(v=>v+1)
    } catch(err){ setNotice(""); setError(message(err)) }
    finally{ setBusy(false) }
  }

  function openConnect(accountId?:string){
    setFlowError(""); setPending(false)
    setModal({accountId})
    modalRef.current?.showModal()
  }

  async function beginAuth(){
    const win=window.open("about:blank","_blank")
    if(!win){ setFlowError("请允许 Google 授权弹窗"); return }
    win.opener=null
    setBusy(true); setFlowError("")
    try {
      const label=labelRef.current?.value.trim() || undefined
      const {url}=await api.beginBinding(label, modal?.accountId)
      const target=new URL(url)
      if(target.origin!=="https://accounts.google.com") throw Error("无效授权地址")
      win.location.replace(target.href)
      setPending(true)
      setTimeout(()=>inputRef.current?.focus(),0)
    } catch(err){
      win.close()
      setFlowError(message(err))
    } finally{ setBusy(false) }
  }

  async function submitAuth(event:React.FormEvent<HTMLFormElement>){
    event.preventDefault()
    const value=inputRef.current?.value.trim()
    if(!value) return
    setBusy(true); setFlowError("")
    try {
      await api.finishBinding(value)
      setPending(false); setModal(null); modalRef.current?.close()
      setNotice("Colab 账号已连接"); setRevision(v=>v+1)
    } catch(err){ setFlowError(message(err)) }
    finally{ setBusy(false) }
  }

  function closeModal(){
    if(busy) return
    modalRef.current?.close()
    setModal(null)
    if(pending){
      setPending(false)
      void api.cancelBinding().catch(()=>{})
    }
  }

  return <div className="ops">
    <div className="op-row"><h1>Colab 账号</h1>
      <button disabled={busy} onClick={()=>setRevision(v=>v+1)}><RefreshCw size={14}/>刷新列表</button>
    </div>
    {error&&<div role="alert">{error}</div>}
    {notice&&<div className="op-notice op-row" role="status">{notice}<button onClick={()=>setNotice("")}>关闭</button></div>}
    <section className="card op-stack" aria-label="Colab 账号列表">
      <div className="op-row"><h2>{admin?"全部 Colab 账号":"我的 Colab 账号"}</h2>
        <button className="primary" disabled={busy} onClick={()=>openConnect()}>连接 Colab 账号</button>
      </div>
      <p className="muted">{admin
        ? "管理员可以看到所有用户连接的账号；账号池按轮转策略分配。"
        : "连接你自己的 Google Colab 账号，授权不会申请 GPU；账号会进入平台账号池并按轮转策略使用。"}</p>
      {!accounts ? <span role="status">{error?"无法加载账号列表":"正在加载账号…"}</span> :
        accounts.length===0 ? <div className="op-row"><small>暂无 Colab 账号</small></div> :
        accounts.map(account=> <article className="card op-stack" key={account.id}>
          <div className="op-row"><strong>{account.label||account.id}</strong>
            <span className="pill neutral">{statusNames[account.status]}</span>
            {admin&&<small>用户 #{account.ownerId} · {account.ownerRole==="admin"?"管理员":"成员"}</small>}
          </div>
          <div className="op-metrics">
            {[["可用余额",`${account.balance.toFixed(2)} CU`],["消耗速率",`${account.rate.toFixed(2)} CU/h`],["活动分配",account.assignments],["会话数",account.sessions]].map(([title,value])=>
              <article className="card" key={title}><small>{title}</small><div><strong>{value}</strong></div></article>)}
          </div>
          <div className="op-row"><small>使用 {account.useCount} 次 · 连续失败 {account.failureCount} 次{account.cooldownUntil?` · 冷却至 ${time(account.cooldownUntil)}`:""}{account.lastUsedAt?` · 最近使用 ${time(account.lastUsedAt)}`:""}</small></div>
          {account.instances.length>0&&<details className="card"><summary>当前实例 · {account.instances.length}</summary>
            {account.instances.map(item=> <div className="op-row" key={item.reference}><strong>{item.hardware||item.variant} · {item.shape}</strong><small>分配标识 {item.reference}</small></div>)}
          </details>}
          <div className="op-actions">
            <button disabled={busy} onClick={()=>openConnect(account.id)}>重新授权</button>
            <button disabled={busy} onClick={()=>void act(account.enabled?"禁用账号":"启用账号",()=>api.setAccountEnabled(account.id,!account.enabled))}>{account.enabled?"禁用":"启用"}</button>
            <button disabled={busy} onClick={()=>{if(confirm("解除该 Colab 账号连接？此操作不会停止已有实例。"))void act("断开账号",()=>api.disconnectAccount(account.id))}}>断开</button>
          </div>
        </article>)}
    </section>
    {admin&&rotation&&<section className="card op-stack" aria-label="账号轮转池">
      <div className="op-row"><h2>账号轮转池</h2><span className="pill neutral">游标 {rotation.cursor?rotation.cursor.slice(0,9)+"…":"初始"}</span>
        <button disabled={busy} onClick={()=>void act("分配下一个账号",async()=>{
          const result=await api.acquireAccount("panel")
          return `已分配 ${result.account.label||result.account.id} · 租约 ${result.lease.leaseId.slice(0,14)}…`
        })}>分配下一个账号</button>
      </div>
      <small>单账号并发上限 {rotation.config.maxConcurrentPerAccount} · 租约 {rotation.config.leaseTtlMs/60000} 分钟 · 冷却上限 {rotation.config.cooldownMaxMs/1000} 秒 · 活动租约 {rotation.leases.length}</small>
      {rotation.leases.length===0 ? <div className="op-row"><small>暂无活动租约</small></div> : rotation.leases.map(lease=>{
        const account=rotation.accounts.find(item=>item.id===lease.accountId)
        return <div className="op-row" key={lease.leaseId}>
          <strong>{account?.label||lease.accountId}</strong>
          <small>用户 #{lease.actorUserId} · {lease.purpose||"未指定用途"} · 到期 {time(lease.expiresAt)}</small>
          <button disabled={busy} onClick={()=>void act("释放租约",()=>api.releaseAccount(lease.leaseId))}>释放</button>
        </div>
      })}
    </section>}
    <dialog ref={modalRef} aria-labelledby="colab-auth-title" onCancel={e=>{e.preventDefault();closeModal()}}
      onClose={()=>{setModal(null);setPending(false);setFlowError("");if(labelRef.current)labelRef.current.value="";if(inputRef.current)inputRef.current.value=""}}>
      <form onSubmit={submitAuth}>
        <div className="op-row"><h2 id="colab-auth-title">{modal?.accountId?"重新授权 Colab 账号":"连接 Google Colab 账号"}</h2>
          <button type="button" aria-label="关闭" disabled={busy} onClick={closeModal}>×</button>
        </div>
        {!pending ? <>
          <p>使用本人的 Google 账号完成授权，授权窗口有效期 5 分钟。</p>
          <label>账号备注（可选）<input ref={labelRef} maxLength={64} placeholder="例如：实验室账号" /></label>
          {flowError&&<output role="alert">{flowError}</output>}
          <div className="op-row"><button type="button" disabled={busy} onClick={closeModal}>取消</button>
            <button type="button" className="primary" disabled={busy} onClick={beginAuth}>前往 Google 授权</button></div>
        </> : <>
          <label>一次性授权码或完整回调地址<input ref={inputRef} required type="password" autoComplete="off" placeholder="粘贴本次 Google 授权结果" /></label>
          {flowError&&<output role="alert">{flowError}</output>}
          <div className="op-row"><button type="button" disabled={busy} onClick={closeModal}>取消</button><button className="primary" disabled={busy}>验证并连接</button></div>
        </>}
      </form>
    </dialog>
  </div>
}

