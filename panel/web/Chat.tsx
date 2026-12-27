// SPDX-License-Identifier: MPL-2.0
import {memo,useEffect,useRef,useState} from "react"
import type {ReactNode} from "react"
import Markdown from "react-markdown"
import remarkGfm from "remark-gfm"
import {ArrowUp,Lightbulb,Check,ChevronDown,Code2,Copy,FileText,Plus,RefreshCw,Square} from "lucide-react"
import type {connect} from "./api"
import {Mark} from "./Mark"
import "./chat.css"

function CodeBlock({children}:{children?:ReactNode}){
 const pre=useRef<HTMLPreElement>(null)
 const [label,setLabel]=useState("复制")
 useEffect(()=>{
  if(label==="复制")return
  const timer=window.setTimeout(()=>setLabel("复制"),2000)
  return ()=>clearTimeout(timer)
 },[label])
 async function copy(){
  try{
   await navigator.clipboard.writeText(pre.current?.textContent??"")
   setLabel("已复制")
  }catch{setLabel("请手动复制")}
 }
 return <div className="chat-code">
  <div><button type="button" onClick={copy} aria-live="polite">{label==="已复制"?<Check size={14}/>:<Copy size={14}/>}{label}</button></div>
  <pre ref={pre}>{children}</pre>
 </div>
}

type Thinking={body:string;start:number;end?:number}
const labels:Record<string,string>={none:"关闭",minimal:"极低",low:"低",medium:"中",high:"高",max:"最高",xhigh:"极高"}
function ProcessCard({value}:{value:Thinking}){
 const [now,tick]=useState(()=>performance.now()), [expanded,expand]=useState(false)
 const ref=useRef<HTMLDivElement>(null), live=value.end===undefined
 useEffect(()=>{if(live){const id=setInterval(()=>tick(performance.now()),100);return ()=>clearInterval(id)}},[live])
 useEffect(()=>{if(live&&ref.current)ref.current.scrollTop=ref.current.scrollHeight},[value.body,live])
 return <div className="thought"><button type="button" aria-expanded={live||expanded} disabled={live} onClick={()=>expand(!expanded)}><Lightbulb size={15}/>{live?"思考中…":"已思考"} {(Math.max(0,(value.end??now)-value.start)/1000).toFixed(1)}s {!live&&<ChevronDown size={14}/>}</button>
 {(live||expanded)&&<div ref={ref}>{value.body}</div>}</div>
}
const Answer=memo(function Answer({text,model,thinking}:{text:string;model?:string;thinking?:Thinking}){
 return <div className="assistant">
  <span className="chat-mark"><Mark size={27}/></span>
  <div className="chat-md">
   <strong className="source">{model}</strong>
   {thinking&&<ProcessCard value={thinking}/>}
   <Markdown skipHtml disallowedElements={["img"]} remarkPlugins={[remarkGfm]} components={{pre:CodeBlock}}>{text}</Markdown>
  </div>
 </div>
})
type Turn={role:"user"|"assistant";content:string}
export function Chat({api}:{api:ReturnType<typeof connect>}){
 const [state,setState]=useState("正在检查"), [busy,setBusy]=useState(false)
 const [models,setModels]=useState<string[]>([]), [refresh,recheck]=useState(0)
 const [model,setModel]=useState(""), [draft,setDraft]=useState("")
 const [caps,setCaps]=useState<Record<string,{supported_efforts:string[];default_effort:string|null}>>({})
 const [prefs,setPrefs]=useState<Record<string,string>>({})
 const [thinking,think]=useState<Thinking>()
 const cap=caps[model], effort=cap?.supported_efforts?.includes(prefs[model])?prefs[model]:cap?.default_effort??undefined
 const ready=state==="服务在线"
 const [history,setHistory]=useState<(Turn & {model?:string;thinking?:Thinking})[]>([]), [partial,show]=useState("")
 const [notice,note]=useState(""),[ttft,first]=useState<number>(),[rate,tps]=useState<number>()
 const run=useRef<AbortController|null>(null),log=useRef<HTMLDivElement>(null)
 useEffect(()=>{
  let alive=true, timer=0
  async function health(){
   let online=false
   try{
    const r=await api.chatStatus();if(!alive)return
    online=r.ready&&r.models.length>0
    setState(online?"服务在线":r.models.length?"服务未就绪":"暂无模型")
    setCaps(r.reasoning??{});setModels(r.models);setModel(current=>current||r.models[0]||"")
   }catch{if(alive){setModels([]);setState("连接失败")}}
   if(alive){timer=window.setTimeout(health,online?15000:4000)}
  }
  void health();return ()=>{alive=false;clearTimeout(timer)}
 },[api,refresh])
 useEffect(()=>()=>run.current?.abort(),[api])
 const input=useRef<HTMLTextAreaElement>(null),follow=useRef(true)
 useEffect(()=>{
  const el=input.current;if(!el)return
  el.style.height="auto";el.style.height=`${el.scrollHeight}px`
 },[draft])
 function suggest(text:string){setDraft(s=>s?text+s:text);input.current?.focus()}
 const selected=models.includes(model)
 useEffect(()=>{const el=log.current;if(el&&follow.current)el.scrollTop=el.scrollHeight},[partial,history,draft,busy,thinking])
 async function send(){
  const text=draft.trim();if(!ready||!selected||!text||run.current)return
  const messages=[...history,{role:"user" as const,content:text}]
  const wire=messages.map(({role,content})=>({role,content}))
  if(messages.length>1024||new Blob([JSON.stringify({messages:wire,model,reasoning_effort:effort})]).size>16*1024*1024){note("完整对话超过 1,024 条或 16 MiB，请缩短消息或新建对话。未发送。");return}
  const abort=new AbortController();run.current=abort
  follow.current=true
  setHistory(messages);setDraft("");setBusy(true);show("");note("");first(undefined);tps(undefined)
  think(undefined);let trace:Thinking|undefined
  const start=performance.now();let answer="",buffer="",begin=0,end=0,count=0,finished=false
  try{
   const r=await api.chat(wire,abort.signal,model,effort)
   if(!r.ok||!r.body)throw Error(r.status===429?"模型忙，请稍后再试":r.status===400?"模型或消息无效，请检查后重试":"模型暂不可用，请重试")
   const reader=r.body.pipeThrough(new TextDecoderStream()).getReader()
   while(!finished){
    const {done,value}=await reader.read();buffer+=(value??"")+(done?String.fromCharCode(10):"")
    const lines=buffer.split(String.fromCharCode(10));buffer=lines.pop()??""
    for(const line of lines){
     if(!line.startsWith("data:"))continue
     const raw=line.slice(5).trim();if(!raw)continue
     if(raw==="[DONE]"){finished=true;break}
     const event=JSON.parse(raw);if(event.error)throw Error("推理中断")
     const delta=event.choices?.[0]?.delta??event.choices?.[0]?.message
     const part=delta?.content
     if(part||delta?.reasoning_content){
      end=performance.now();if(!begin){begin=end;first(Math.round(begin-start))}
      if(typeof delta.reasoning_content==="string"&&delta.reasoning_content){
       trace={body:(trace?.body??"")+delta.reasoning_content,start:trace?.start??end,end:trace?.end};think(trace)
      }
      if(part){if(trace&&!trace.end){trace={...trace,end};think(trace)}answer+=part;show(answer)}
     }
     if(Number.isSafeInteger(event.usage?.completion_tokens))count=event.usage.completion_tokens
     if(count>1&&end>begin)tps((count-1)*1000/(end-begin))
    }
    if(done)break
   }
   if(!finished||!answer)throw Error("未收到完整回答")
   setHistory([...messages,{role:"assistant",content:answer,model,thinking:trace}]);show("")
  }catch(e){
   if(!abort.signal.aborted){setState("正在检查");recheck(n=>n+1)}
   show("");setHistory(history);setDraft(text);note(abort.signal.aborted?"已停止":e instanceof Error&&e.message.startsWith("模型")?e.message:"回答未完成，请重试")
  }finally{abort.abort();run.current=null;setBusy(false)}
 }
 return <section className="chatbox" aria-label="模型对话">
  <div className="chat-bar">
   <label className="chat-model">
    <select aria-label="模型" title={selected?model:"请选择模型"} value={selected?model:""} disabled={busy||!models.length} onChange={e=>setModel(e.target.value)}>
     {!selected&&<option value="" disabled>{models.length?"请重新选择模型":"选择模型"}</option>}
     {models.map(id=><option key={id} value={id}>{id}</option>)}
    </select><ChevronDown size={16}/>
   </label>
   <span className={ready?"chat-state online":"chat-state"} role="status">{state}</span>
   {!ready&&<button aria-label="重新连接" title="重新连接" onClick={()=>recheck(n=>n+1)}><RefreshCw size={15}/></button>}
   {ttft!==undefined&&<div className="chat-stats"><span title="首个 token 延迟">TTFT <b>{ttft??"—"}</b> ms</span><span title="每秒生成 token 数">TPS <b>{rate?.toFixed(1)??"—"}</b> tok/s</span></div>}
   <button className="chat-new" disabled={busy} onClick={()=>{setHistory([]);show("");note("");setDraft("");first(undefined);tps(undefined);input.current?.focus()}}><Plus size={16}/>新对话</button>
  </div>
  <div className="turns" ref={log} role="log" onScroll={e=>{const el=e.currentTarget;follow.current=el.scrollHeight-el.clientHeight-el.scrollTop<64}}>
   {!history.length&&!partial&&<div className="chat-intro">
    <span className="chat-mark"><Mark size={58}/></span>
    <h1>今天想聊点什么？</h1>
    <p>{ready ? selected ? "对话仅保留在当前页面" : "当前模型已下线，请重新选择" : state==="正在检查"?"正在获取可用模型…":"暂时无法发送，正在自动重试。你可以先起草消息。"}</p>
    <div>
     <button onClick={()=>suggest("请帮我解释这段代码，并指出可以改进的地方：\n")}><Code2 size={16}/>解释代码</button>
     <button onClick={()=>suggest("请概括以下内容，提炼出关键结论：\n")}><FileText size={16}/>总结文本</button>
     <button onClick={()=>suggest("请围绕以下主题提出三个不同的思路：\n")}><Lightbulb size={16}/>头脑风暴</button>
    </div>
   </div>}
   {history.map((m,i)=>m.role==="user"?<div key={i} className="user">{m.content}</div>:<Answer key={i} model={m.model} text={m.content} thinking={m.thinking}/>)}
   {(busy||partial)&&<Answer model={model} thinking={thinking} text={partial||(thinking?"":"正在生成…")}/>}
  </div>
  <div className="chat-bottom">
   <div className="chat-compose">
    <textarea ref={input} aria-label="消息" rows={1} placeholder="输入消息…" value={draft} disabled={busy} onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(!window.matchMedia("(pointer:coarse)").matches&&e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send()}}}/>
    <div>{selected&&cap?.supported_efforts?.length>0&&<label className="effort"><Lightbulb size={15}/>思考强度<select aria-label="思考强度" disabled={busy} value={effort??""} onChange={e=>setPrefs({...prefs,[model]:e.target.value})}>
     {!cap.default_effort&&<option value="">默认</option>}{cap.supported_efforts.map(x=><option key={x} value={x}>{labels[x]??x}</option>)}
    </select></label>}<output>{notice||(!ready&&history.length?"服务不可用，正在重试":"")}</output>
     {ready&&!notice&&!busy&&<small>Enter 发送 · Shift + Enter 换行</small>}
     {busy?<button onClick={()=>run.current?.abort()}><Square size={13} fill="currentColor"/>停止生成</button>:<button className="primary" disabled={!ready||!selected||!draft.trim()} onClick={send}><ArrowUp size={17}/>发送</button>}
    </div>
   </div>
  </div>
 </section>
}
