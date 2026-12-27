// SPDX-License-Identifier: MPL-2.0
export const operations = ["plan", "approve", "commit", "rollback", "status"] as const
export type Operation = typeof operations[number]
export type Sample = {domain: string} & Record<string, unknown>
export type Snapshot = {plugins: {id:string; version:string}[]; samples: Sample[]; remaining_s:number}
export type Engine = {id:string;label:string;models:string[];extensions:string[];ready:boolean;enabled:boolean}
export type Inventory = {active:string|null;engines:Engine[]}
type Binding={connected:boolean;account?:{balance:number;rate:number;assignments:number;sessions:number;at:string;instances:{reference:string;hardware?:string;shape:string;variant:string}[]}}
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
    beginBinding:()=>request<{url:string}>("colab/oauth/begin",{}),
    finishBinding:(code:string)=>request<Binding>("colab/oauth/finish",{code}),
    cancelBinding:()=>request("colab/oauth/cancel",{}),
    disconnectBinding:()=>request("colab/oauth/disconnect",{}),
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
