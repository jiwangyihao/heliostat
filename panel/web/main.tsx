// SPDX-License-Identifier: MPL-2.0
import {useEffect,useState} from "react"
import {createRoot} from "react-dom/client"
import {Activity,Cloud,LayoutDashboard,Puzzle,KeyRound,LogOut,MessageSquareText,Server,Users} from "lucide-react"
import {Mark,ThemeToggle} from "./Mark"
import "./style.css"
import {connect} from "./api"
import {Accounts,KeyPage,InvitePage} from "./Accounts"
import {Chat} from "./Chat"
import {Instances} from "./Operations"
import {MonitorPage,Overview} from "./MonitorPage"
import {Extensions} from "./Extensions"
import {ColabAccounts} from "./ColabAccounts"

const views=[
  ["chat","对话","对话",MessageSquareText],
  ["keys","API 与密钥","密钥",KeyRound],
  ["colab","Colab 账号","Colab",Cloud],
  ["overview","概览","概览",LayoutDashboard],
  ["instances","算力实例","实例",Server],
  ["metrics","实时观测","观测",Activity],
  ["plugins","插件管理","插件",Puzzle],
  ["members","成员与邀请","成员",Users],
] as const
function Shell({username,admin,logout}:{username:string;admin:boolean;logout:()=>void}){
  const [api]=useState(()=>connect("",true))
  const visible=views.filter(([id])=>admin||id==="chat"||id==="keys"||id==="colab")
  const current=()=>admin&&/^#plugin-/.test(location.hash)?"plugins":visible.find(([id])=>location.hash===`#${id}`)?.[0]??"chat"
  const [view,setView]=useState(current)
  useEffect(()=>{
    function change(){setView(current())}
    window.addEventListener("hashchange",change)
    return ()=>{window.removeEventListener("hashchange",change);api.close()}
  },[api])
  useEffect(()=>{document.title=`${views.find(([id])=>id===view)?.[1]} · Heliostat`;document.querySelector(".workspace")?.scrollTo(0,0)},[view])
  return <div className="layout">
    <aside className="side"><div className="brand"><Mark/>Heliostat<ThemeToggle/></div>
      <nav aria-label="主导航">{visible.map(([id,name,short,Icon])=><a data-group={id==="chat"?"工作区":id==="overview"?"管理控制台":undefined} key={id} href={`#${id}`} aria-label={name} aria-current={view===id?"page":undefined}>
        <Icon size={19}/><span>{name}</span><small>{short}</small></a>)}</nav>
      <footer><span className="avatar">{username.slice(0,1).toUpperCase()}</span><div><strong>{username}</strong><small>{admin?"管理员":"成员"}</small></div>
        <button type="button" title="退出登录" aria-label="退出登录" onClick={logout}><LogOut size={17}/></button></footer>
    </aside>
    <main className="workspace" data-view={view}>
      <div className="conversation" hidden={view!=="chat"}><Chat api={api}/></div>
      {view==="keys"&&<KeyPage/>}
      {view==="colab"&&<ColabAccounts api={api} admin={admin}/>}
      {admin&&view==="overview"&&<Overview api={api}/>}
      {admin&&view==="instances"&&<Instances api={api}/>}
      {admin&&view==="metrics"&&<MonitorPage api={api}/>}
      {admin&&view==="plugins"&&<Extensions api={api}/>}
      {admin&&view==="members"&&<InvitePage/>}
    </main>
  </div>
}
createRoot(document.getElementById("root")!).render(<Accounts>{(user,logout)=><Shell key={user.username} username={user.username} admin={user.role==="admin"} logout={logout}/>}</Accounts>)
