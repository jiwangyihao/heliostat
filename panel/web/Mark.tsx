// SPDX-License-Identifier: MPL-2.0
import {useState} from "react"
import {Moon,Sun} from "lucide-react"

export function Mark({size=32}:{size?:number}) {
  return <img width={size} height={size} src={new URL("./logo.svg",import.meta.url).href} alt=""/>
}

const root=document.documentElement
const key="heliostat.theme"
let initial=window.matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"
try {
  const saved=localStorage.getItem(key)
  if(saved==="light"||saved==="dark")initial=saved
} catch { /* Storage may be disabled. */ }
root.dataset.theme=initial

export function ThemeToggle(){
  const [theme,setTheme]=useState(root.dataset.theme)
  const light=theme==="light",label=light?"切换到深色模式":"切换到浅色模式"
  function toggle(){
    const next=light?"dark":"light"
    root.dataset.theme=next
    setTheme(next)
    try {localStorage.setItem(key,next)} catch { /* Keep the in-memory preference. */ }
  }
  return <button className="theme-toggle" type="button" title={label} aria-label={label} onClick={toggle}>{light?<Moon size={18}/>:<Sun size={18}/>}</button>
}
