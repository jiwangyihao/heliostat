// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import './usage.css'

type Row = {
  label: string; role?: string; calls: number; errors: number; active: number; keyCount: number
  input: number | null; output: number | null; cached: number | null; reasoning: number | null
  total: number | null; lastAt: number | null
}
const groups = { users: '成员', keys: '密钥', models: '模型', channels: '渠道' }
type Group = keyof typeof groups
type Report = { since: number; coverage:number; summary: Row } & Record<Group, Row[]>
type Props = { view: 'monitor' | 'members' | 'keys'; revision?: number; onExpired?: () => void }
const periods = [['today', '今日'], ['week', '近 7 天'], ['all', '全部']]
const number = (n: number | null) => n == null ? '—' : n.toLocaleString('zh-CN')
const ratio = (n: number, total: number) => total ? `${(100 * n / total).toFixed(1)}%` : '—'
const channel = (label: string) => label === 'web' ? '网页' : label === 'api' ? 'API' : label
const time = (ms: number | null) => ms == null ? '—' : new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })

function Breakdown({ report, personal, initial }: { report: Report; personal: boolean; initial: Group }) {
  const [group, select] = useState(initial)
  const rows = report[group] || []
  return <>
    <div className='usage-actions'>{(Object.keys(groups) as Group[]).filter(g => !personal || g !== 'users').map(g =>
      <button key={g} aria-pressed={g === group} onClick={() => select(g)}>{groups[g]}</button>)}</div>
    {!rows.length ? <small>此时段暂无{groups[group]}记录</small> : <div className='usage-scroll' tabIndex={0}>
      <table aria-label={`${groups[group]}用量`}>
        <thead><tr><th>{groups[group]}</th><th>调用</th><th>占比</th><th>总 token</th><th>失败</th><th>错误率</th>
          <th>输入</th><th>输出</th><th>缓存</th><th>推理</th>{group === 'users' && <th>现存密钥数</th>}<th>最近调用</th></tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>
          <th scope='row'>{group === 'channels' ? channel(r.label) : r.label}{r.role && <small> · {r.role === 'admin' ? '管理员' : '成员'}</small>}</th>
          <td>{number(r.calls)}</td><td>{ratio(r.calls, report.summary.calls)}</td><td>{number(r.total)}</td>
          <td>{number(r.errors)}</td><td>{ratio(r.errors, r.calls)}</td>
          <td>{number(r.input)}</td><td>{number(r.output)}</td><td>{number(r.cached)}</td><td>{number(r.reasoning)}</td>
          {group === 'users' && <td>{number(r.keyCount)}</td>}<td>{time(r.lastAt)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </>
}

export function Usage({ view, revision, onExpired }: Props) {
  const personal = view === 'keys'
  const [period, choose] = useState('today')
  const [refresh, reload] = useState(0)
  const [report, setReport] = useState<Report>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setReport(undefined)
    async function load() {
      const res = await fetch(`/api/usage/${personal ? 'me' : 'admin'}?period=${period}`, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      })
      if (res.status === 401 && !controller.signal.aborted) onExpired?.()
      if (!res.ok) throw Error()
      const data: Report = await res.json()
      if (!data?.summary) throw Error()
      if (!controller.signal.aborted) setReport(data)
    }
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [personal, period, refresh, revision, onExpired])

  const s = report?.summary
  return <section className='card usage'>
    <div className='row'><h2>{personal ? '我的用量' : view === 'members' ? '成员用量' : '用量统计'}</h2>
      <div className='usage-actions'>{periods.map(([value, label]) =>
        <button key={value} aria-pressed={period === value} className={period === value ? 'primary' : ''} onClick={() => choose(value)}>{label}</button>)}
        <button aria-label='刷新用量' onClick={() => reload(v => v + 1)}><RefreshCw size={15}/></button>
      </div>
    </div>
    {failed ? <div role='alert'>用量加载失败，请刷新用量重试。</div> : !report || !s ? <small role='status'>正在读取用量…</small> : <>
      <small>北京时间 · 统计覆盖起始：{time(Math.max(report.since,report.coverage))} · 最近调用：{time(s.lastAt)}</small>
      <div className='usage-totals'>
        <div><small>调用次数</small><strong>{number(s.calls)}</strong></div>
        <div><small>总 token</small><strong>{number(s.total)}</strong></div>
        <div><small>失败数 / 错误率</small><strong>{number(s.errors)} / {ratio(s.errors, s.calls)}</strong></div>
        <div><small>{personal ? '使用密钥数' : '活跃成员 / 使用密钥数'}</small><strong>{!personal && `${number(s.active)} / `}{number(s.keyCount)}</strong></div>
      </div>
      <div className='usage-actions'>{['输入', '输出', '缓存', '推理'].map((label, i) => <span key={label}>{label} {number([s.input, s.output, s.cached, s.reasoning][i])}</span>)}</div>
      <div className='usage-actions'><small>调用占比</small>{report.channels.map(c => <span className='pill' key={c.label}>{channel(c.label)} {ratio(c.calls, s.calls)}</span>)}{!s.calls && <small>此时段暂无调用</small>}</div>
      <Breakdown report={report} personal={personal} initial={personal ? 'keys' : view === 'members' ? 'users' : 'models'}/>
      <small>缺测显示 —。总 token 仅统计输入与输出均有记录的调用，缓存与推理不重复计入。</small>
    </>}
  </section>
}
