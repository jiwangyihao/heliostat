// SPDX-License-Identifier: MPL-2.0
export const operations = ["plan", "approve", "commit", "rollback", "status"] as const
export type Operation = typeof operations[number]
export type Sample = {domain: string} & Record<string, unknown>
export type Snapshot = {plugins: {id:string; version:string}[]; samples: Sample[]; remaining_s:number}
export type Engine = {id:string;label:string;models:string[];extensions:string[];ready:boolean;enabled:boolean}
export type Inventory = {active:string|null;engines:Engine[]}
type Binding={connected:boolean;account?:{balance:number;rate:number;assignments:number;sessions:number;at:string;instances:{reference:string;hardware?:string;shape:string;variant:string}[]}}
export type ColabAccountSummary = NonNullable<Binding["account"]> & {
  id:string;ownerId:number;ownerRole:"admin"|"user";label?:string;enabled:boolean;
  status:"connected"|"leased"|"cooldown"|"disabled";createdAt:string;connectedAt:string;
  lastVerifiedAt?:string;lastUsedAt?:string;useCount:number;failureCount:number;
  cooldownUntil?:string;leased:boolean;activeLeases:number
}
export type ColabLease={leaseId:string;accountId:string;actorUserId:number;actorRole:"admin"|"user";purpose?:string;createdAt:string;expiresAt:string}
export type ColabRotationStatus={cursor:string|null;config:{maxConcurrentPerAccount:number;leaseTtlMs:number;cooldownBaseMs:number;cooldownMaxMs:number};accounts:ColabAccountSummary[];leases:ColabLease[]}
export type Params = Record<string,unknown>

export function connect(token:string,cookie=false) {
  token = token.trim()
  if ((!token&&!cookie) || /\s/.test(token)) throw Error("请只输入令牌，不含 Bearer 前缀")
  const controller = new AbortController()
  async function request<T>(path:string, payload?:Params):Promise<T> {
    const headers = new Headers(cookie?{}:{ Authorization: `Bearer ${token}` })

    if (payload) headers.set("Content-Type", "application/json")
    const response = await fetch(`/api/${path}`, {
      headers, method: payload ? "POST" : "GET", body: JSON.stringify(payload),
      credentials: cookie?"same-origin":"omit", redirect: "error", cache: "no-store", mode: "same-origin",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(path.startsWith("colab/oauth/")?120000:path==="colab"?65000:15000)])
    })
    if ([401,403].includes(response.status)) throw Error("令牌无效或权限不足，请断开后重新输入")
    const data = await response.json().catch(() => null)
    if (!response.ok || !data || (payload && data.ok !== true)) {
      const reason = typeof data?.error === "string" ? data.error : `请求失败 · HTTP ${response.status}`
      throw Error(token?reason.replaceAll(token, "•••"):reason)
    }
    return payload ? data.result : data
  }
  return {
    close() { controller.abort(); token = "" },
    monitor:()=>request<import("./MonitorPage").Snapshot>("monitor"),
    engines:()=>request<Inventory>("engines"),
    selectEngine:(id:string)=>request(`engines/${encodeURIComponent(id)}/select`,{}),
    controlEngine:(id:string,action:"start"|"stop"|"status")=>request(`engines/${encodeURIComponent(id)}/control`,{action}),
    enable:(id:string,enabled:boolean)=>request(`engines/${encodeURIComponent(id)}/enabled`,{enabled}),
    plugins:()=>request<Pick<Snapshot,"plugins">>("plugins"),
    binding:()=>request<Binding>("colab/oauth/status"),
    beginBinding:(label?:string,accountId?:string)=>request<{url:string}>("colab/oauth/begin",{...(label?{label}:{}),...(accountId?{accountId}:{})}),
    finishBinding:(code:string)=>request<Binding>("colab/oauth/finish",{code}),
    cancelBinding:()=>request("colab/oauth/cancel",{}),
    disconnectBinding:()=>request("colab/oauth/disconnect",{}),
    accounts:()=>request<{accounts:ColabAccountSummary[]}>("colab/accounts"),
    account:(id:string)=>request<{account:ColabAccountSummary}>("colab/accounts/"+encodeURIComponent(id)),
    disconnectAccount:(id:string)=>request("colab/accounts/"+encodeURIComponent(id)+"/disconnect",{}),
    setAccountEnabled:(id:string,enabled:boolean)=>request("colab/accounts/"+encodeURIComponent(id)+"/enabled",{enabled}),
    rotationStatus:()=>request<{rotation:ColabRotationStatus}>("colab/rotation/status"),
    acquireAccount:(purpose?:string,ttlMs?:number)=>request<{lease:ColabLease;account:ColabAccountSummary}>("colab/rotation/acquire",{...(purpose?{purpose}:{}),...(ttlMs?{ttlMs}:{})}),
    releaseAccount:(leaseId:string,success=true,cooldownMs?:number)=>request<{account:ColabAccountSummary}>("colab/rotation/release",{leaseId,success,...(cooldownMs!==undefined?{cooldownMs}:{})}),
    googleStatus:()=>request<{configured:boolean;email?:string}>("google/status"),
    googleStart:()=>request<{url:string}>("google/start",{}),
    googleLogout:()=>request("google/logout",{}),
    chatStatus:()=>request<{ready:boolean;models:string[];reasoning?:Record<string,{supported_efforts:string[];default_effort:string|null}>}>("chat/status"),
    chat:(messages:{role:string;content:string}[],signal:AbortSignal,model:string,reasoning_effort?:string)=>fetch("/api/chat",{
      method:"POST",mode:"same-origin",credentials:cookie?"same-origin":"omit",redirect:"error",cache:"no-store",
      headers:{...(!cookie?{Authorization:`Bearer ${token}`} : {}),"Content-Type":"application/json"},
      body:JSON.stringify({messages,model,reasoning_effort}),signal:AbortSignal.any([controller.signal,signal])}),
    status: () => request<Snapshot>("status"),
    experts: () => request<{hits:number[]}>("telemetry/experts"),
    capture: (seconds:0|30) => request("telemetry/deep_capture", {seconds}),
    deploy: () => request("deploy", {}),
    tune: (operation:Operation, payload:Params={}) => request(`autotune/${operation}`, payload),
    reload: (id:string) => request(`plugins/${encodeURIComponent(id)}/reload`, {})
  }
}
