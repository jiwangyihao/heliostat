import React, { useEffect, useState } from 'react'
import { ArrowRight, Check, Copy, KeyRound, Link2, Plus, RefreshCw, Users, X } from 'lucide-react'
import {Mark,ThemeToggle} from './Mark'
import { connect } from './api'
import { Usage } from './Usage'
import './accounts.css'

export type User = { username: string; role: 'admin' | 'user' }
type Mode = 'login' | 'register' | 'bootstrap'
type Section = 'keys' | 'invites'
type Item = { id: number } & (
  | { name: string; prefix: string; calls: number; tokens: number }
  | { uses: number; maxUses: number; expiresAt: string | number }
)
const labels = { login: '登录', register: '邀请注册', bootstrap: '首次初始化' }
const unauthorized = new Error('登录已过期，请重新登录。')
type Member = Pick<User, 'username' | 'role'> & { id: number }
const Expire = React.createContext(() => location.reload())
const base = window.location.origin + '/v1'

async function request<T = void>(path: string, data?: object, method = data ? 'POST' : 'GET'): Promise<T> {
  const res = await fetch('/auth/' + path, {
    method, cache: 'no-store', credentials: 'same-origin',
    headers: data ? { 'Content-Type': 'application/json' } : undefined,
    body: data ? JSON.stringify(data) : undefined,
  })
  if (res.status === 401) throw unauthorized
  if (!res.ok) throw new Error('请求失败')
  const body = await res.text()
  return JSON.parse(body || "null") as T
}

function Login({ onLogin }: { onLogin: (user: User) => void }) {
  const [invite] = useState(() => new URLSearchParams(location.hash.slice(1)).get('invite'))
  const [mode, setMode] = useState<Mode>(invite ? 'register' : 'login')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (invite) history.replaceState(history.state, '', location.pathname + location.search)
  }, [invite])

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      await request(mode, Object.fromEntries(fields))
      try {
        onLogin(await request<User>('me'))
      } catch {
        setMode('login')
        setError('请使用账号和密码重新登录。')
      }
    } catch {
      setError(mode === 'login' ? '登录失败，请检查用户名、密码或网络连接。' : '操作失败，请检查账号信息、授权码或网络连接。')
    } finally { setBusy(false) }
  }

  return <div className='ac ac-screen'><section className='ac-card'>
    <div className='ac-brand'><Mark size={38}/>Heliostat<ThemeToggle/></div>
    <h1>{mode === 'bootstrap' ? '创建管理员' : mode === 'login' ? '登录工作区' : '接受邀请'}</h1>
    <p className='muted'>{mode === 'bootstrap' ? '仅首次配置时需要初始化码。' : mode === 'login' ? '使用工作区账号访问模型对话与 API。' : '填写邀请码，创建你的工作区账号。'}</p>
    <form onSubmit={submit} key={mode}>
      <label>用户名<input required name='username' autoComplete='username' minLength={3} maxLength={32} pattern='[a-zA-Z0-9_.\-]{3,32}' placeholder={mode === 'login' ? '输入用户名' : '3–32 位字母、数字或 _ . -'} /></label>
      <label>密码<input required name='password' type='password' minLength={12} maxLength={128} placeholder={mode === 'login' ? '输入密码' : '12–128 个字符'} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} /></label>
      {mode !== 'login' && <label>{mode === 'register' ? '邀请码' : '初始化码'}
        <input required name='code' type='password' autoComplete='off' defaultValue={mode === 'register' ? invite || '' : ''} />
      </label>}
      {error && <div role='alert'>{error}</div>}
      <button className='primary' disabled={busy}>{busy ? '请稍候…' : mode === 'login' ? '登录' : '创建账号'}<ArrowRight size={16}/></button>
    </form>
    <div className='ac-row'>{(Object.keys(labels) as Mode[]).filter(m => m !== mode).map(m =>
      <button key={m} disabled={busy} onClick={() => { setMode(m); setError('') }}>{labels[m]}</button>)}</div>
  </section></div>
}

function CopyButton({ value }: { value: string }) {
  const [feedback, setFeedback] = useState('复制')
  useEffect(() => {
    if (feedback === '复制') return
    const timer = window.setTimeout(() => setFeedback('复制'), 2400)
    return () => clearTimeout(timer)
  }, [feedback])
  async function copy() {
    try { await navigator.clipboard.writeText(value); setFeedback('已复制') }
    catch { setFeedback('请手动复制') }
  }
  return <button type='button' onClick={copy} aria-live='polite'>
    {feedback === '已复制' ? <Check size={15}/> : <Copy size={15}/>}{feedback}
  </button>
}

function Examples() {
  const [tab, setTab] = useState(0)
  const [current, setCurrent] = useState('')
  useEffect(() => {
    const api = connect('', true)
    void api.chatStatus().then(status => setCurrent(status.models[0] || '')).catch(() => {})
    return () => api.close()
  }, [])
  const model = current || '$MODEL'
  const message = { role: 'user', content: 'Hello' }
  const payload = tab === 0 ? { model, messages: [message] } : { model, input: 'Hello' }
  const sample = tab === 2 ? [
    `wscat -c ${base.replace('https:', 'wss:')}/responses \\`,
    '  -H "Authorization: Bearer $OPENAI_API_KEY"',
    current ? '# 连接后发送：' : '# 连接后发送（将 $MODEL 替换为实际 ID）：',
    JSON.stringify({ type: 'response.create', model, input: [message] }),
  ] : [
    `curl ${base}/${tab === 0 ? 'chat/completions' : 'responses'} \\`,
    '  -H "Authorization: Bearer $OPENAI_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${current ? JSON.stringify(payload).replaceAll("'", "'\"'\"'") : JSON.stringify(payload).replace('$MODEL', `'"$MODEL"'`)}'`,
  ]
  const code = sample.join('\n')
  return <section className='ac-panel'>
    <h2>接入示例</h2>
    {current && <div>当前模型 ID：<code>{current}</code></div>}
    <small>API Base URL</small>
    <div className='ac-url ac-row'><code>{base}</code><CopyButton value={base}/></div>
    <div className='ac-tabs'>{['Chat Completions', 'Responses', 'WebSocket'].map((label, i) =>
      <button key={label} aria-pressed={tab === i} onClick={() => setTab(i)}>{label}</button>)}</div>
    <div className='ac-row'><span className='muted'>{tab === 2 ? 'wscat' : 'cURL'} 示例</span><CopyButton key={tab} value={code}/></div>
    <pre><code>{code}</code></pre>
    <p className='muted'>将密钥存入环境变量 <code>OPENAI_API_KEY</code>。通过 <code>/v1/models</code> 查询模型 ID{current ? '。' : '，并设置环境变量 MODEL。'}</p>
  </section>
}

function expiry(value: string | number) {
  const n = Number(value)
  return new Date(Number.isFinite(n) ? n < 1e12 ? n * 1000 : n : value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})+' 北京时间'
}

function Members({ revision }: { revision: number }) {
  const expired = React.useContext(Expire)
  const [members, setMembers] = useState<Member[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    setFailed(false)
    request<{ items: Member[] }>('members').then(result => {
      if (active) setMembers(result.items)
    }, err => {
      if (!active) return
      if (err === unauthorized) expired()
      else setFailed(true)
    })
    return () => { active = false }
  }, [revision, expired])
  return <section className='ac-panel'>
    <h2><Users size={18}/>成员列表</h2>
    {failed ? <div role='alert'>无法加载成员，请刷新列表。</div> : !members ? '加载中…' : !members.length ? '暂无成员' : members.map(m =>
      <div className='ac-row ac-item' key={m.id}><div className="member"><span className="avatar">{m.username[0]?.toUpperCase()}</span><strong>{m.username}</strong></div><span className={m.role === 'admin' ? 'pill' : 'pill neutral'}>{m.role === 'admin' ? '管理员' : '成员'}</span></div>)}
  </section>
}

function Manager({ section }: { section: Section }) {
  const expired = React.useContext(Expire)
  const modal = React.useRef<HTMLDialogElement>(null)
  const [revision, setRevision] = useState(0)
  const [formError, setFormError] = useState('')
  const keys = section === 'keys'
  const [items, setItems] = useState<Item[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [secret, setSecret] = useState('')

  const title = keys ? '创建密钥' : '创建邀请'
  async function update(action?: () => Promise<void>, active = () => true) {
    setBusy(true)
    setError('')
    let message = '操作失败，请检查输入或稍后重试。'
    setFormError('')
    let creating = !!modal.current?.open
    try {
      await action?.()
      if (keys && action && active()) setRevision(v => v + 1)
      creating = false
      message = '列表加载失败，请刷新列表。'
      const result = await request<{ items: Item[] }>(section)
      if (active()) setItems(result.items)
    } catch (err) {
      if (!active()) return
      if (err === unauthorized) expired()
      else if (creating) setFormError(message)
      else setError(message)
    } finally { if (active()) setBusy(false) }
  }
  useEffect(() => {
    let active = true
    void update(undefined, () => active)
    return () => { active = false }
  }, [section])

  function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    void update(async () => {
      if (keys) {
        const { key } = await request<{ key: string }>('keys', { name: String(fields.get('name')).trim() })
        setSecret(key)
      } else {
        const { code } = await request<{ code: string }>('invites', { maxUses: Number(fields.get('maxUses')), expiresHours: Number(fields.get('expiresHours')) })
        setSecret(window.location.origin + '/#invite=' + encodeURIComponent(code))
      }
      form.reset()
    })
  }

  return <div className='ac ac-manager'>
    <div className='ac-row'><h1>{keys ? 'API 与密钥' : '成员与邀请'}</h1>
      <button className='primary' disabled={busy} onClick={() => modal.current?.showModal()}><Plus size={16}/>{title}</button>
    </div>
    <dialog ref={modal} aria-labelledby='ac-title' onCancel={e => { if (busy || secret) e.preventDefault() }}
      onClose={() => { setSecret(''); setFormError(''); modal.current?.querySelector('form')?.reset() }}>
      <div className='ac-row'><h2 id='ac-title'>{secret ? (keys ? '密钥已创建' : '邀请链接已生成') : title}</h2>
        {!secret && <button aria-label='关闭' disabled={busy} onClick={() => modal.current?.close()}><X size={18}/></button>}
      </div>
      {secret ? <div className='ac-secret' role='status'>
        仅展示一次，请立即复制并妥善保存。<code>{secret}</code>
        <div className='ac-row'><CopyButton value={secret}/><button className='primary' onClick={() => modal.current?.close()}>已保存，关闭</button></div>
      </div> : <form onSubmit={create}>
        {keys ? <label>密钥名称<input name='name' required maxLength={64} pattern='.*\S.*' placeholder='例如：开发环境' /></label> : <>
          <label>可用次数<input required type='number' min='1' max='1000' name='maxUses' defaultValue='1' /></label>
          <label>有效小时数<input required type='number' min='1' max='8760' name='expiresHours' defaultValue='24' /></label>
        </>}
        {formError && <div role='alert'>{formError}</div>}
        <button className='primary' disabled={busy}>{busy ? '创建中…' : title}</button>
      </form>}
    </dialog>
    <section className='ac-panel'>
      <div className='ac-row'><h2>{keys ? <KeyRound size={18}/> : <Link2 size={18}/>}{keys ? '我的密钥' : '邀请列表'}</h2>
        <button disabled={busy} onClick={() => { setRevision(v => v + 1); void update() }}><RefreshCw size={14}/>刷新列表</button>
      </div>
      {error && <div role='alert'>{error}</div>}
      {busy ? <span role='status'>正在更新列表…</span> : !items.length && !error && <div className="ac-empty">{keys ? <KeyRound/> : <Link2/>}<strong>{keys ? '尚未创建密钥' : '暂无邀请'}</strong><small>{keys ? '创建密钥后，即可从应用中调用模型。' : '创建邀请链接，分享给需要加入的成员。'}</small></div>}
      {items.map(item => <div className='ac-row ac-item' key={item.id}>
        {'prefix' in item ? <div><strong>{item.name}</strong> <code>{item.prefix}…</code>
          <span>调用 {item.calls} 次 · {item.tokens} tokens</span></div> :
          <div><strong>邀请 #{item.id}</strong> · 已用 {item.uses}/{item.maxUses}<span>到期时间：{expiry(item.expiresAt)}</span></div>}
        <button disabled={busy} className='ac-danger' onClick={() => {
          if (confirm(`确定撤销该${keys ? '密钥' : '邀请'}？撤销后即刻失效。`))
            void update(() => request(`${section}/${item.id}`, undefined, 'DELETE'))
        }}>撤销</button>
      </div>)}
    </section>
    <Usage view={keys ? 'keys' : 'members'} revision={revision} onExpired={expired}/>
    {keys ? <Examples/> : <Members revision={revision}/>}
  </div>
}

export function KeyPage() { return <Manager section='keys'/> }
export function InvitePage() { return <Manager section='invites'/> }

export function Accounts({ children }: { children: (user: User, logout: () => Promise<void>) => React.ReactNode }) {
  const [user, setUser] = useState<User | null>()
  useEffect(()=>{if(!user) document.title='Heliostat'},[user])
  const [error, setError] = useState('')
  const leaving = React.useRef(false)
  useEffect(() => {
    let active = true
    request<User>('me').then(u => { if (active) setUser(u) }, err => {
      if (!active) return
      if (err === unauthorized) setUser(null)
      else setError('无法获取登录状态，请检查连接。')
    })
    return () => { active = false }
  }, [])

  const expired = React.useCallback(() => { setError(''); setUser(null) }, [])
  async function logout() {
    if (leaving.current) return
    leaving.current = true
    try { await request('logout', {}); expired() }
    catch (err) {
      if (err === unauthorized) expired()
      else window.alert('退出失败，请重试。')
    } finally { leaving.current = false }
  }
  if (user === undefined) return <div className='ac ac-screen'>{error ? <div role='alert'>{error} <button onClick={() => location.reload()}>重试</button></div> : '正在验证登录状态…'}</div>
  if (!user) return <Login onLogin={setUser} />
  return <Expire.Provider value={expired}>{children(user, logout)}</Expire.Provider>
}
