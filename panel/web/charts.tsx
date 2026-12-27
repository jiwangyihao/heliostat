// SPDX-License-Identifier: MPL-2.0
import {useEffect, useRef} from "react"
import type {Sample} from "./api"

export function Trend({history, group, field, title, color}: {
  history: Sample[], group:string, field:string, title:string, color:string
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const points = history.map(sample => {
    const value = (sample[group] as Record<string,unknown>)?.[field]
    return typeof value === "number" && Number.isFinite(value) ? value : null
  })
  const last = points.at(-1)
  useEffect(() => {
    if(!ref.current)return
    const c = ref.current.getContext("2d")!
    c.clearRect(0,0,640,128)
    const max = Math.max(0,...points.map(v=>v??0)) || 1
    c.strokeStyle = color; c.fillStyle = color; c.lineWidth = 3
    c.beginPath()
    points.forEach((v,i)=>{
      if(v===null) return
      const x = 630-(points.length-1-i)*620/59, y = 117-105*v/max
      if(points[i-1]==null) c.moveTo(x,y)
      else c.lineTo(x,y)
      c.fillRect(x-2,y-2,4,4)
    })
    c.stroke()
  },[history,color,group,field])
  return <article><div className="row">{title}<strong style={{color}}>{last?.toLocaleString()??"—"}</strong></div>
    {last==null?<div className="no-samples">暂无采样数据</div>:<canvas className="trend" width={640} height={128} ref={ref} aria-label={title}/>}</article>
}
