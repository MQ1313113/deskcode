// 服务面板：右侧「服务」页 + 输入框上方的服务条 + 添加 / 编辑 / 识别对话框
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AppWindow, Copy, Download, Ellipsis, ExternalLink, FolderOpen, History, Pencil, Play, Plus, RotateCw, ScanSearch, Search, Server, Sparkles, Square, Trash2, X } from 'lucide-react'
import {
  ORIGIN_LABEL,
  STATUS_LABEL,
  envToText,
  fmtUptime,
  guessPort,
  isLive,
  parseEnvText,
  projectKey,
  readyLabel,
  type BgTaskView,
  type DetectedService,
  type ServiceLogLine,
  type ServiceReady,
  type ServiceView
} from '@shared/services'
import { api, errMsg } from '../api'
import { projectServices, useStore, type SvcEditState } from '../store'
import { ago, copyText, cx, fmtTime, homeShort } from '../utils'
import { ContextMenu, Modal, Segmented, Spinner } from './ui'

function useNow(ms: number | null) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (ms === null) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}


const urlOf = (v: ServiceView) => v.run.urls[0] ?? (isLive(v.run.status) && v.run.ports.length ? `http://localhost:${v.run.ports[0]}/` : undefined)
const shortUrl = (u: string) => u.replace(/^https?:\/\//, '').replace(/\/$/, '')

function waitingText(r: ServiceReady): string {
  switch (r.kind) {
    case 'port':
      return `等待端口 ${r.port}…`
    case 'log':
      return `等待输出“${r.pattern.length > 24 ? r.pattern.slice(0, 24) + '…' : r.pattern}”…`
    case 'delay':
      return `观察 ${r.seconds} 秒…`
    default:
      return '启动中…'
  }
}

export function StatusBadge({ v }: { v: ServiceView }) {
  const r = v.run
  const ended = r.status === 'exited' || r.status === 'crashed'
  const hasCode = r.exitCode !== undefined && r.exitCode !== null
  const codeText = r.signal ? `信号 ${r.signal}` : hasCode ? `退出码 ${r.exitCode}` : ''
  const byUser = r.status === 'exited' && !!r.stoppedByUser
  // 手动停止的就是“已停止”，SIGTERM / 0 这种细节不摆在徽章上（悬停可看）
  const code = ended && !byUser && codeText ? ` (${r.signal ?? r.exitCode})` : ''
  return (
    <span className={cx('svc-badge', r.status)} title={ended && codeText ? codeText : undefined}>
      {(r.status === 'starting' || r.status === 'stopping') && <Spinner size={10} />}
      {byUser ? '已停止' : STATUS_LABEL[r.status]}
      {code}
    </span>
  )
}

const BG_LABEL: Record<BgTaskView['status'], string> = { running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止' }
const bgClass = (s: BgTaskView['status']) => (s === 'running' ? 'running' : s === 'failed' ? 'crashed' : 'exited')

// ---------- 服务卡片 ----------
function ServiceCard({ v, sel, now, onSel }: { v: ServiceView; sel: boolean; now: number; onSel: () => void }) {
  const act = useStore((s) => s.svcAction)
  const ask = useStore((s) => s.askClaudeAboutService)
  const toast = useStore((s) => s.toast)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const r = v.run
  const live = isLive(r.status)
  const url = urlOf(v)
  const extraPorts = r.ports.filter((p) => !url || !url.includes(`:${p}`))
  const meta: ReactNode[] = []
  if (live && url)
    meta.push(
      <a key="url" className="svc-link" href={url} data-tip="在浏览器中打开服务地址" onClick={(e) => (e.preventDefault(), e.stopPropagation(), void api.services.openUrl(url))}>
        {shortUrl(url)} <ExternalLink size={11} />
      </a>
    )
  if (live && extraPorts.length) meta.push(<span key="ports">端口 {extraPorts.join(', ')}</span>)
  if (r.status === 'starting') meta.push(<span key="wait">{waitingText(v.ready)}</span>)
  if (live && r.pid) meta.push(<span key="pid">PID {r.pid}</span>)
  if (r.status === 'running' && r.startedAt) meta.push(<span key="up">已运行 {fmtUptime(now - r.startedAt)}</span>)
  if (live && r.cpu !== undefined) meta.push(<span key="cpu">CPU {r.cpu}%</span>)
  if (live && r.memMB !== undefined) meta.push(<span key="mem">{r.memMB} MB</span>)
  if (live && r.adopted) meta.push(<span key="adopt" title="上次退出 DeskCode 时选择了保持运行，这次启动后重新接管">已接管</span>)
  if (!live && r.endedAt) meta.push(<span key="end">{ago(r.endedAt)}{r.stoppedByUser ? '停止' : '退出'}</span>)
  if (r.status === 'idle') meta.push(<span key="ready">就绪判断：{readyLabel(v.ready)}</span>)
  if (v.origin !== 'user' && (!live || meta.length < 5)) meta.push(<span key="origin" className="svc-origin">{ORIGIN_LABEL[v.origin]}</span>)

  const items = [
    { value: 'edit', label: '编辑', icon: <Pencil size={14} />, onClick: () => useStore.setState({ svcEdit: editStateOf(v) }) },
    { value: 'copy', label: '复制命令', icon: <Copy size={14} />, onClick: () => (copyText(v.command), toast('已复制命令')) },
    ...(url
      ? [
          { value: 'open', label: '在浏览器中打开', icon: <ExternalLink size={14} />, onClick: () => void api.services.openUrl(url) },
          { value: 'inapp', label: '在应用内窗口打开', icon: <AppWindow size={14} />, onClick: () => void api.services.openUrl(url, true) }
        ]
      : []),
    { value: 'logs', label: '打开日志文件夹', hint: '最近 5 次运行的完整输出', icon: <FolderOpen size={14} />, onClick: () => void api.services.openLogDir(v.id) },
    { value: 'div', label: '', divider: true },
    {
      value: 'del',
      label: <span data-tip={live ? '先停止服务，再删除配置和日志' : '删除服务配置和所有运行日志'}>删除服务</span>,
      hint: live ? '会先停止服务，并删除日志' : '配置和日志都会删除',
      danger: true,
      icon: <Trash2 size={14} />,
      onClick: () => {
        if (window.confirm(`删除服务「${v.name}」？${live ? '\n它正在运行，会先被停止。' : ''}\n日志也会一并删除。`)) void api.services.remove(v.id).catch((e) => toast(errMsg(e)))
      }
    }
  ]
  return (
    <div className={cx('svc-card', r.status, sel && 'sel')} onClick={onSel}>
      <div className="svc-top">
        <button className="svc-name" style={{ fontWeight: 600, textAlign: 'left' }} data-tip={`${sel ? '当前服务的输出已在下方显示' : '查看此服务的运行输出'}\n${v.name} · ${v.command}`} aria-label={`查看服务输出：${v.name}`}>{v.name}</button>
        <StatusBadge v={v} />
        <span className="svc-acts" onClick={(e) => e.stopPropagation()}>
          {live ? (
            <>
              <button className="icon-btn sm" data-tip={r.status === 'stopping' ? '服务正在停止，暂不能重启' : '停止后重新启动此服务'} aria-label={`重启服务：${v.name}`} disabled={r.status === 'stopping'} onClick={() => void act(v.id, 'restart')}>
                <RotateCw size={14} />
              </button>
              <button className="btn sm" data-tip={r.status === 'stopping' ? '服务正在停止' : '停止此服务及其子进程'} disabled={r.status === 'stopping'} onClick={() => void act(v.id, 'stop')}>
                <Square size={10} fill="currentColor" /> 停止
              </button>
            </>
          ) : (
            <button className="btn sm primary" onClick={() => void act(v.id, 'start')}>
              <Play size={11} fill="currentColor" /> 启动
            </button>
          )}
          <button className="icon-btn sm" data-tip="编辑、复制命令或删除此服务" aria-label={`更多服务操作：${v.name}`} onClick={(e) => setMenu({ x: e.clientX, y: e.clientY })}>
            <Ellipsis size={15} />
          </button>
        </span>
      </div>
      <div className="svc-cmd" title={`${v.command}\n目录：${v.cwd}`}>{v.command}</div>
      {meta.length > 0 && <div className="svc-meta">{meta}</div>}
      {r.readyWarn && live && <div className="svc-warn">{r.readyWarn}</div>}
      {r.status === 'crashed' && (
        <div className="svc-crash" onClick={(e) => e.stopPropagation()}>
          {r.lastError && <span className="svc-err" title={r.lastError}>{r.lastError}</span>}
          <button className="btn sm ai" data-tip="将最近的输出发到会话，让 Claude 排查异常" onClick={() => void ask(v.id)}>
            <Sparkles size={12} /> 让 Claude 看看
          </button>
        </div>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />}
    </div>
  )
}

function BgCard({ b, sel, onSel }: { b: BgTaskView; sel: boolean; onSel: () => void }) {
  const toast = useStore((s) => s.toast)
  return (
    <div className={cx('svc-card bg', bgClass(b.status), sel && 'sel')} onClick={onSel}>
      <div className="svc-top">
        <button className="svc-name" style={{ fontWeight: 600, textAlign: 'left' }} data-tip={`${sel ? '当前后台命令的输出已在下方显示' : '查看此后台命令的输出'}\n${b.description || b.command || '后台命令'}`} aria-label={`查看后台命令输出：${b.description || b.command || b.id}`}>{b.description || '后台命令'}</button>
        <span className={cx('svc-badge', bgClass(b.status))}>{BG_LABEL[b.status]}</span>
        <span className="svc-acts" onClick={(e) => e.stopPropagation()}>
          {b.status === 'running' && b.canStop && (
            <button className="btn sm" data-tip="停止 Claude 的此条后台命令" onClick={() => void api.services.bgStop(b.id).then((ok) => !ok && toast('会话已结束，后台命令也已随之结束'))}>
              <Square size={10} fill="currentColor" /> 停止
            </button>
          )}
        </span>
      </div>
      {b.command && <div className="svc-cmd" title={b.command}>{b.command}</div>}
      <div className="svc-meta">
        <span>{ago(b.startedAt)}启动</span>
        {b.endedAt && <span>{ago(b.endedAt)}结束</span>}
        <span className="svc-origin">Claude 在会话中后台运行</span>
      </div>
    </div>
  )
}

// ---------- 右侧「服务」页 ----------
export function ServicesTab({ cwd }: { taskId: string; cwd: string }) {
  const all = useStore((s) => s.services)
  const bgAll = useStore((s) => s.bgTasks)
  const sel = useStore((s) => s.svcSel)
  const list = useMemo(() => projectServices(all, cwd), [all, cwd])
  const bg = useMemo(() => {
    const key = projectKey(cwd)
    const mine = bgAll.filter((b) => b.project === key)
    return [...mine.filter((b) => b.status === 'running'), ...mine.filter((b) => b.status !== 'running').slice(0, 4)]
  }, [bgAll, cwd])
  // 运行时保留原刷新频率；只有历史相对时间时按分钟刷新，空列表/未运行配置无需时钟。
  const now = useNow(list.some((v) => isLive(v.run.status)) ? 5000 : list.some((v) => v.run.endedAt) || bg.length ? 60_000 : null)
  const has = (id: string | null) => !!id && (list.some((v) => v.id === id) || bg.some((b) => 'bg:' + b.id === id))
  const selId = has(sel) ? sel : ((list.find((v) => isLive(v.run.status)) ?? list.find((v) => v.run.runId))?.id ?? (bg[0] ? 'bg:' + bg[0].id : null))
  const select = (id: string) => useStore.setState({ svcSel: id })
  return (
    <div className="svc-tab">
      <div className={cx('svc-list', selId && 'with-con')}>
        <div className="svc-head">
          <b>本项目的服务</b>
          <span className="grow" />
          <button className="btn sm" data-tip="从项目配置中查找可添加的服务命令" onClick={() => useStore.setState({ svcDetect: cwd })}>
            <ScanSearch size={13} /> 从项目识别
          </button>
          <button className="btn sm" onClick={() => useStore.setState({ svcEdit: { project: cwd } })}>
            <Plus size={13} /> 添加
          </button>
        </div>
        {list.length === 0 && bg.length === 0 && (
          <div className="panel-empty svc-empty">
            <Server size={22} />
            <p>还没有服务</p>
            <small>
              开发服务器、API、watch、docker compose 这类需要一直运行的进程，可以放在这里一键启停、查看输出。
              <br />
              Claude 要启动这类进程时会先请你确认；你也可以点「从项目识别」或「添加」。服务按项目保存，同一项目的所有会话共用。
            </small>
          </div>
        )}
        {list.map((v) => (
          <ServiceCard key={v.id} v={v} now={now} sel={v.id === selId} onSel={() => select(v.id)} />
        ))}
        {bg.length > 0 && (
          <>
            <div className="svc-sub">
              Claude 的后台命令 <small>可以查看输出、停止</small>
            </div>
            {bg.map((b) => (
              <BgCard key={b.id} b={b} sel={'bg:' + b.id === selId} onSel={() => select('bg:' + b.id)} />
            ))}
          </>
        )}
      </div>
      {selId && <ServiceConsole key={selId} id={selId} />}
    </div>
  )
}

// ---------- 输出控制台 ----------
const URL_RE = /(https?:\/\/[^\s'"<>)\]]+)/g

const Line = memo(function Line({ l, q }: { l: ServiceLogLine; q: string }) {
  const parts = l.text.split(URL_RE)
  const mark = (s: string, k: number): ReactNode => {
    if (!q) return s
    const i = s.toLowerCase().indexOf(q)
    if (i < 0) return s
    return (
      <span key={k}>
        {s.slice(0, i)}
        <mark>{s.slice(i, i + q.length)}</mark>
        {mark(s.slice(i + q.length), k + 1)}
      </span>
    )
  }
  return (
    <div className={cx('ln', 's-' + l.s, l.lv)} title={fmtTime(l.t).slice(11, 19)}>
      {l.s === 'in' && <span className="ln-in">› </span>}
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p.replace(/[.,;:]+$/, '')} title="" data-tip="在浏览器中打开此输出地址" onClick={(e) => (e.preventDefault(), void api.services.openUrl(p.replace(/[.,;:]+$/, '')))}>
            {p}
          </a>
        ) : (
          <span key={i}>{mark(p, i * 100)}</span>
        )
      )}
    </div>
  )
})

function ServiceConsole({ id }: { id: string }) {
  const isBg = id.startsWith('bg:')
  const v = useStore((s) => (isBg ? undefined : s.services.find((x) => x.id === id)))
  const b = useStore((s) => (isBg ? s.bgTasks.find((x) => 'bg:' + x.id === id) : undefined))
  const ask = useStore((s) => s.askClaudeAboutService)
  const toast = useStore((s) => s.toast)
  const platform = useStore((s) => s.app.platform)
  const [runSel, setRunSel] = useState<string | null>(null)
  const [lines, setLines] = useState<ServiceLogLine[]>([])
  const [filter, setFilter] = useState<'all' | 'err'>('all')
  const [q, setQ] = useState('')
  const [searching, setSearching] = useState(false)
  const [floor, setFloor] = useState(0)
  const [input, setInput] = useState('')
  const hist = useRef<string[]>([])
  const histIdx = useRef(-1)
  const body = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const loadedRun = useRef<string | undefined>(undefined)
  const curRun = v?.run.runId
  const latest = !runSel || runSel === curRun

  // 载入日志：切换服务 / 切换运行记录 / 服务重新启动（新的一次运行）时
  const reloadKey = latest ? (curRun ?? '') : runSel
  useEffect(() => {
    let alive = true
    void api.services.logs(id, latest ? undefined : (runSel ?? undefined)).then((r) => {
      if (!alive) return
      loadedRun.current = r.runId
      setLines(r.lines)
      setFloor(0)
      stick.current = true
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, reloadKey])

  // 实时输出
  useEffect(() => {
    if (!latest) return
    void api.services.watch([id])
    const off = api.on('services:log', (p) => {
      if (p.id !== id) return
      if (p.runId && loadedRun.current && p.runId !== loadedRun.current) return // 新的一次运行：等重新载入
      setLines((ls) => {
        const last = ls[ls.length - 1]?.n ?? 0
        const add = p.lines.filter((l) => l.n > last)
        if (!add.length) return ls
        const next = ls.concat(add)
        return next.length > 3500 ? next.slice(-3000) : next
      })
    })
    return () => {
      off()
      void api.services.watch([])
    }
  }, [id, latest])

  const ql = q.trim().toLowerCase()
  const shown = useMemo(() => {
    const out = lines.filter((l) => l.n > floor && (filter === 'all' || l.lv === 'error' || l.lv === 'warn') && (!ql || l.text.toLowerCase().includes(ql)))
    return out.length > 2000 ? out.slice(-2000) : out
  }, [lines, floor, filter, ql])
  const nErr = useMemo(() => lines.filter((l) => l.n > floor && (l.lv === 'error' || l.lv === 'warn')).length, [lines, floor])

  useLayoutEffect(() => {
    const el = body.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [shown])

  if (!v && !b) return null
  const name = v?.name ?? b?.description ?? '后台命令'
  const canInput = !!v && latest && v.run.canInput && isLive(v.run.status)
  const live = v ? isLive(v.run.status) : b?.status === 'running'
  const runs = v?.runs ?? []
  const viewRun = runSel ?? curRun
  const textOf = () => shown.map((l) => (l.s === 'in' ? '> ' : l.s === 'sys' ? '# ' : '') + l.text).join('\n')

  const send = () => {
    if (!v || !canInput) return
    const t = input
    void api.services.input(v.id, t).then((ok) => !ok && toast('进程已不能接收输入'))
    if (t.trim()) hist.current = [t, ...hist.current.filter((x) => x !== t)].slice(0, 50)
    histIdx.current = -1
    setInput('')
    stick.current = true
  }
  const ctrlC = () => {
    if (!v) return
    void api.services.interrupt(v.id).then((r) => {
      if (r === 'stopped') toast('Windows 上无法单独发送 Ctrl+C，已改为停止服务')
    })
  }

  return (
    <div className="svc-con">
      <div className="con-head">
        <span className="con-title" title={name}>
          {name} · 输出
        </span>
        <span className="grow" />
        <button className={cx('con-btn icon', searching && 'on')} data-tip={searching ? '关闭输出搜索并清除关键词' : '搜索并筛选输出行'} aria-label={searching ? '关闭输出搜索' : '搜索服务输出'} onClick={() => (setSearching((x) => !x), setQ(''))}>
          <Search size={13} />
        </button>
        {runs.length > 1 && (
          <RunPicker
            runs={runs}
            value={viewRun}
            onChange={(r) => {
              setRunSel(r === curRun ? null : r)
              setFilter('all')
            }}
          />
        )}
        <button className="con-btn icon" data-tip={filter === 'err' ? '保存所选运行的错误与警告日志' : '保存所选运行的完整日志'} aria-label="保存运行日志为文件" onClick={() => void api.services.saveLog(id, latest ? undefined : (runSel ?? undefined), filter === 'err').then((p) => p && toast(`已保存：${p}`))}>
          <Download size={13} />
        </button>
        <button className="con-btn icon" data-tip="复制当前筛选后显示的输出行" aria-label="复制当前显示的输出" onClick={() => (copyText(textOf()), toast(`已复制 ${shown.length} 行`))}>
          <Copy size={13} />
        </button>
      </div>
      <div className="con-tools">
        <div className="con-seg">
          <button className={cx(filter === 'all' && 'on')} onClick={() => setFilter('all')}>
            全部
          </button>
          <button className={cx(filter === 'err' && 'on')} data-tip="仅显示错误与警告行" onClick={() => setFilter('err')}>
            仅错误{nErr > 0 && <i>{nErr > 999 ? '999+' : nErr}</i>}
          </button>
        </div>
        <span className="grow" />
        <button className="con-btn ai" data-tip={filter === 'err' ? '发送最近一次运行的错误与警告给 Claude' : '发送最近一次运行的输出给 Claude 分析'} onClick={() => void ask(id, { errorsOnly: filter === 'err' })}>
          <Sparkles size={13} /> 发给 Claude 分析{filter === 'err' ? '（仅错误）' : ''}
        </button>
      </div>
      {searching && (
        <div className="con-search">
          <Search size={12} />
          <input autoFocus aria-label="搜索服务输出" placeholder="在输出中搜索…" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setSearching(false), setQ(''))} />
          {ql && <small>{shown.length} 行</small>}
          <button className="con-btn" data-tip="关闭输出搜索并清除关键词" aria-label="关闭输出搜索" onClick={() => (setSearching(false), setQ(''))}>
            <X size={12} />
          </button>
        </div>
      )}
      {!latest && (
        <div className="con-old">
          <History size={12} /> 正在查看之前的一次运行
          <button className="con-btn" onClick={() => setRunSel(null)}>
            回到最新
          </button>
        </div>
      )}
      <div
        className="con-body"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {shown.length === 0 ? (
          <div className="con-empty">{lines.length && floor ? '已清屏' : filter === 'err' ? '没有错误或警告' : ql ? '没有匹配的行' : v?.run.status === 'idle' ? '还没有运行过。点「启动」后输出会显示在这里。' : '暂无输出'}</div>
        ) : (
          shown.map((l) => <Line key={l.n} l={l} q={ql} />)
        )}
      </div>
      <div className="con-input">
        {isBg ? (
          <span className="con-ro">Claude 后台运行的命令只能查看输出{live ? '和停止' : ''}，不能输入</span>
        ) : (
          <>
            <span className="con-prompt">›</span>
            <input
              value={input}
              aria-label="向服务进程输入文字"
              data-tip={canInput ? '按 Enter 发送一行，↑↓ 查看输入历史' : live ? '当前进程不支持输入' : '启动服务后才能输入'}
              disabled={!canInput}
              placeholder={canInput ? '向进程输入，Enter 发送…' : live ? '这个进程不能接收输入' : '服务未运行'}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  send()
                } else if (e.key === 'ArrowUp' && hist.current.length) {
                  e.preventDefault()
                  histIdx.current = Math.min(hist.current.length - 1, histIdx.current + 1)
                  setInput(hist.current[histIdx.current])
                } else if (e.key === 'ArrowDown' && histIdx.current >= 0) {
                  e.preventDefault()
                  histIdx.current -= 1
                  setInput(histIdx.current >= 0 ? hist.current[histIdx.current] : '')
                } else if (e.key === 'c' && e.ctrlKey && !e.metaKey) {
                  const el = e.currentTarget
                  if (el.selectionStart === el.selectionEnd) {
                    e.preventDefault()
                    ctrlC()
                  }
                }
              }}
            />
          </>
        )}
        {!isBg && (
          <button className="con-key" disabled={!live} data-tip={!live ? '服务未运行，无法中断' : platform === 'win32' ? 'Windows 上会停止服务及其子进程' : '向服务发送中断信号（SIGINT）'} onClick={ctrlC}>
            Ctrl+C
          </button>
        )}
        <button className="con-key" data-tip="清除当前显示，不删除运行日志" onClick={() => setFloor(lines[lines.length - 1]?.n ?? 0)}>
          清屏
        </button>
      </div>
    </div>
  )
}

function RunPicker({ runs, value, onChange }: { runs: ServiceView['runs']; value?: string; onChange: (runId: string) => void }) {
  const [open, setOpen] = useState<{ x: number; y: number } | null>(null)
  return (
    <>
      <button className="con-btn" data-tip="选择最近几次运行的日志" onClick={(e) => setOpen({ x: e.clientX - 160, y: e.clientY + 10 })}>
        <History size={13} /> 运行记录
      </button>
      {open && (
        <ContextMenu
          x={open.x}
          y={open.y}
          onClose={() => setOpen(null)}
          items={runs.map((r, i) => ({
            value: r.runId,
            label: `${i === 0 ? '最近一次' : `前 ${i} 次`} · ${fmtTime(r.startedAt).slice(5, 16)}${r.runId === value ? '  ✓' : ''}`,
            hint: r.endedAt ? `运行 ${fmtUptime(r.endedAt - r.startedAt)}${r.exitCode !== undefined && r.exitCode !== null ? ` · 退出码 ${r.exitCode}` : ''}` : '仍在运行',
            onClick: () => onChange(r.runId)
          }))}
        />
      )}
    </>
  )
}

// ---------- 输入框上方的服务条 ----------
export function ServicePills({ cwd }: { cwd: string }) {
  const all = useStore((s) => s.services)
  const bgAll = useStore((s) => s.bgTasks)
  const act = useStore((s) => s.svcAction)
  const ask = useStore((s) => s.askClaudeAboutService)
  const open = useStore((s) => s.openServices)
  const list = useMemo(() => projectServices(all, cwd), [all, cwd])
  const nBg = useMemo(() => bgAll.filter((b) => b.project === projectKey(cwd) && b.status === 'running').length, [bgAll, cwd])
  if (!list.length && !nBg) return null
  const MAX = 4
  return (
    <div className="svc-pills">
      {list.slice(0, MAX).map((v) => {
        const r = v.run
        const live = isLive(r.status)
        const port = r.ports[0] ?? (v.ready.kind === 'port' && live ? v.ready.port : undefined)
        return (
          <span key={v.id} className={cx('svc-pill', r.status)}>
            <button className="pill-main" data-tip={`在服务面板查看此服务的输出\n${v.name} · ${STATUS_LABEL[r.status]} · ${v.command}`} onClick={() => open(v.id)}>
              <i className="dot" />
              <span className="pill-name">{v.name}</span>
              {r.status === 'running' && port && <span className="pill-port">:{port}</span>}
              {r.status === 'starting' && <span className="pill-st">启动中…</span>}
              {r.status === 'stopping' && <span className="pill-st">停止中…</span>}
              {r.status === 'crashed' && <span className="pill-st">异常退出</span>}
            </button>
            {r.status === 'crashed' && (
              <button className="pill-ask" data-tip="将最近的输出发给 Claude 排查异常" onClick={() => void ask(v.id)}>
                <Sparkles size={11} /> 让 Claude 看看
              </button>
            )}
            <button className="pill-act" data-tip={r.status === 'stopping' ? '服务正在停止' : live ? '停止此服务及其子进程' : '启动此服务'} aria-label={`${live ? '停止' : '启动'}服务：${v.name}`} disabled={r.status === 'stopping'} onClick={() => void act(v.id, live ? 'stop' : 'start')}>
              {live ? <Square size={9} fill="currentColor" /> : <Play size={10} fill="currentColor" />}
            </button>
          </span>
        )
      })}
      {list.length > MAX && (
        <button className="svc-pill more" data-tip="打开服务面板查看全部服务" aria-label={`查看其余 ${list.length - MAX} 个服务`} onClick={() => open(null)}>
          +{list.length - MAX}
        </button>
      )}
      {nBg > 0 && (
        <button className="svc-pill bg" data-tip="在服务面板查看或停止 Claude 的后台命令" onClick={() => open(null)}>
          <i className="dot" /> 后台命令 {nBg}
        </button>
      )}
    </div>
  )
}

// ---------- 添加 / 编辑 ----------
type ReadyKind = ServiceReady['kind']
function editStateOf(v: ServiceView): SvcEditState {
  const r = v.ready
  return {
    id: v.id,
    project: v.project,
    initial: {
      name: v.name,
      command: v.command,
      cwd: v.cwd === v.project ? '' : v.cwd,
      envText: envToText(v.env),
      readyKind: r.kind,
      port: r.kind === 'port' ? String(r.port) : '',
      pattern: r.kind === 'log' ? r.pattern : '',
      delay: r.kind === 'delay' ? String(r.seconds) : '3'
    }
  }
}

export function detectedToEdit(d: DetectedService, project: string): SvcEditState {
  const r = d.ready
  return {
    project,
    origin: 'detected',
    initial: {
      name: d.name,
      command: d.command,
      cwd: projectKey(d.cwd) === projectKey(project) ? '' : d.cwd,
      readyKind: r.kind,
      port: r.kind === 'port' ? String(r.port) : '',
      pattern: r.kind === 'log' ? r.pattern : '',
      delay: r.kind === 'delay' ? String(r.seconds) : '3'
    }
  }
}

export function ServiceEditDialog() {
  const st = useStore((s) => s.svcEdit)
  const services = useStore((s) => s.services)
  const toast = useStore((s) => s.toast)
  const home = useStore((s) => s.app.home)
  const init = st?.initial ?? {}
  const [name, setName] = useState(init.name ?? '')
  const [command, setCommand] = useState(init.command ?? '')
  const [cwd, setCwd] = useState(init.cwd ?? '')
  const [envText, setEnvText] = useState(init.envText ?? '')
  const [kind, setKind] = useState<ReadyKind>(init.readyKind ?? 'port')
  const [port, setPort] = useState(init.port ?? '')
  const [pattern, setPattern] = useState(init.pattern ?? '')
  const [delay, setDelay] = useState(init.delay ?? '3')
  const [busy, setBusy] = useState(false)
  const [touchedPort, setTouchedPort] = useState(!!init.port)
  if (!st) return null
  const editing = st.id ? services.find((x) => x.id === st.id) : undefined
  const live = editing ? isLive(editing.run.status) : false
  const close = () => useStore.setState({ svcEdit: null })

  const onCommand = (c: string) => {
    setCommand(c)
    if (!touchedPort && kind === 'port') {
      const g = guessPort(c)
      setPort(g ? String(g) : '')
    }
  }
  const ready = (): ServiceReady | string => {
    if (kind === 'port') {
      const n = Number(port)
      if (!(n > 0 && n < 65536)) return '请填写 1–65535 之间的端口号，或换一种就绪判断方式'
      return { kind: 'port', port: Math.floor(n) }
    }
    if (kind === 'log') return pattern.trim() ? { kind: 'log', pattern: pattern.trim() } : '请填写输出中表示“已就绪”的文字'
    if (kind === 'delay') {
      const n = Number(delay)
      return n >= 0 && n <= 600 ? { kind: 'delay', seconds: n } : '等待秒数需在 0–600 之间'
    }
    return { kind: 'none' }
  }
  const save = async (andStart: boolean) => {
    if (!command.trim()) return toast('请填写要运行的命令')
    const r = ready()
    if (typeof r === 'string') return toast(r)
    const input = { name: name.trim() || command.trim().split(/\s+/).slice(0, 3).join(' '), command: command.trim(), cwd: cwd.trim(), env: parseEnvText(envText), ready: r }
    setBusy(true)
    try {
      const taskId = useStore.getState().activeId ?? undefined
      let id: string
      if (st.id) {
        id = (await api.services.update(st.id, input)).id
        if (andStart) await (live ? api.services.restart(id, taskId) : api.services.start(id, taskId))
      } else {
        id = (await api.services.add({ ...input, project: st.project, origin: st.origin ?? 'user', taskId })).id
        if (andStart) await api.services.start(id, taskId)
      }
      useStore.setState({ svcEdit: null, svcSel: id })
      useStore.getState().openServices(id)
    } catch (e) {
      toast(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={st.id ? '编辑服务' : '添加服务'}
      onClose={close}
      width={560}
      className="svc-dialog"
      footer={
        <>
          <span className="grow" />
          <button className="btn ghost" onClick={close}>
            取消
          </button>
          <button className="btn" data-tip={st.id ? '只保存配置，不重启当前进程' : '保存服务配置，不立即启动'} disabled={busy} onClick={() => void save(false)}>
            {st.id ? '保存' : '只添加'}
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void save(true)}>
            {busy && <Spinner size={12} />}
            {st.id ? (live ? '保存并重启' : '保存并启动') : '添加并启动'}
          </button>
        </>
      }
    >
      <div className="form">
        <label className="fld">
          <span>名称</span>
          <input className="input" autoFocus={!st.id} value={name} placeholder="例如：前端开发服务器" onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="fld">
          <span>命令</span>
          <textarea className="input mono" rows={2} value={command} placeholder="例如：npm run dev" onChange={(e) => onCommand(e.target.value)} />
        </label>
        <div className="fld">
          <span>运行目录</span>
          <div className="row">
            <input className="input mono" aria-label="服务运行目录" value={cwd} placeholder={`项目目录（${homeShort(st.project, home)}）`} onChange={(e) => setCwd(e.target.value)} />
            <button className="btn" data-tip="选择服务命令的运行文件夹" onClick={() => void api.projects.pick().then((p) => p && setCwd(p))}>
              选择…
            </button>
          </div>
          <small>可以填相对项目目录的路径，例如 web 或 services/api</small>
        </div>
        <div className="fld">
          <span>怎样算启动成功</span>
          <Segmented<ReadyKind>
            value={kind}
            onChange={setKind}
            options={[
              { value: 'port', label: '端口可连接' },
              { value: 'log', label: '输出出现文字' },
              { value: 'delay', label: '等待几秒' },
              { value: 'none', label: '不检查' }
            ]}
          />
          {kind === 'port' && (
            <input className="input mono narrow" aria-label="服务就绪端口" inputMode="numeric" value={port} placeholder="端口，例如 5173" onChange={(e) => (setPort(e.target.value.replace(/[^\d]/g, '')), setTouchedPort(true))} />
          )}
          {kind === 'log' && <input className="input mono" aria-label="服务就绪输出匹配规则" data-tip="匹配就绪文字，也支持 /正则表达式/" value={pattern} placeholder="例如：ready in  或  /listening on .*:\d+/" onChange={(e) => setPattern(e.target.value)} />}
          {kind === 'delay' && (
            <div className="row">
              <input className="input mono narrow" aria-label="服务就绪等待秒数" inputMode="decimal" value={delay} onChange={(e) => setDelay(e.target.value)} />
              <small>秒后仍在运行即算启动成功</small>
            </div>
          )}
          {kind === 'none' && <small>启动后立即显示为“运行中”</small>}
        </div>
        <label className="fld">
          <span>环境变量（可选）</span>
          <textarea className="input mono" rows={3} value={envText} placeholder={'每行一个，例如\nPORT=5173\nNODE_ENV=development'} onChange={(e) => setEnvText(e.target.value)} />
        </label>
        <div className="form-note">服务独立于会话运行：关闭会话不会停止它；停止时会连同它启动的子进程一起结束。只支持按行输入，不是完整的终端（不支持全屏交互程序）。</div>
      </div>
    </Modal>
  )
}

// ---------- 从项目识别 ----------
export function DetectDialog() {
  const cwd = useStore((s) => s.svcDetect)
  const toast = useStore((s) => s.toast)
  const [list, setList] = useState<DetectedService[] | null>(null)
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!cwd) return
    setList(null)
    void api.services
      .detect(cwd)
      .then((l) => {
        setList(l)
        const fresh = l.filter((d) => !d.exists)
        setPicked(Object.fromEntries((fresh.length <= 3 ? fresh : []).map((d) => [d.key, true])))
      })
      .catch((e) => {
        setList([])
        toast(errMsg(e))
      })
  }, [cwd, toast])
  if (!cwd) return null
  const close = () => useStore.setState({ svcDetect: null })
  const sel = (list ?? []).filter((d) => picked[d.key] && !d.exists)
  const add = async () => {
    setBusy(true)
    try {
      const taskId = useStore.getState().activeId ?? undefined
      let last = ''
      for (const d of sel) last = (await api.services.add({ name: d.name, command: d.command, cwd: d.cwd, ready: d.ready, project: cwd, origin: 'detected', taskId })).id
      toast(`已添加 ${sel.length} 个服务`)
      close()
      if (last) useStore.getState().openServices(last)
    } catch (e) {
      toast(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title="从项目识别服务"
      onClose={close}
      width={620}
      className="svc-dialog"
      footer={
        <>
          <span className="grow" />
          <button className="btn ghost" onClick={close}>
            取消
          </button>
          <button className="btn primary" data-tip="添加所选服务配置，不立即启动" disabled={!sel.length || busy} onClick={() => void add()}>
            添加所选{sel.length ? `（${sel.length}）` : ''}
          </button>
        </>
      }
    >
      {!list ? (
        <div className="panel-empty">
          <Spinner size={16} /> 正在查看 package.json、docker compose、Makefile、Procfile 等…
        </div>
      ) : list.length === 0 ? (
        <div className="panel-empty">
          没有识别到可以作为服务运行的命令。
          <br />
          可以直接点「添加」手动填写，或者让 Claude 帮你启动。
        </div>
      ) : (
        <div className="detect-list">
          {list.map((d) => (
            <label key={d.key} className={cx('detect-row', d.exists && 'exists')}>
              <input type="checkbox" disabled={d.exists} checked={!!picked[d.key] && !d.exists} onChange={(e) => setPicked((p) => ({ ...p, [d.key]: e.target.checked }))} />
              <span className="detect-main">
                <b>{d.name}</b>
                <code>{d.command}</code>
                <small>
                  {d.source} · {readyLabel(d.ready)}
                </small>
              </span>
              {d.exists ? (
                <span className="tag">已添加</span>
              ) : (
                <button
                  className="icon-btn sm"
                  data-tip="修改识别出的服务配置后再添加"
                  aria-label={`修改后再添加服务：${d.name}`}
                  onClick={(e) => {
                    e.preventDefault()
                    useStore.setState({ svcDetect: null, svcEdit: detectedToEdit(d, cwd) })
                  }}
                >
                  <Pencil size={13} />
                </button>
              )}
            </label>
          ))}
        </div>
      )}
    </Modal>
  )
}

/** 卡片 / 时间线里引用某个服务：按名称或 id 找到它 */
export function findServiceIn(services: ServiceView[], cwd: string | undefined, ref: string | undefined): ServiceView | undefined {
  if (!ref) return undefined
  const list = projectServices(services, cwd)
  const r = ref.trim().toLowerCase()
  return list.find((s) => s.id === ref) ?? list.find((s) => s.name.toLowerCase() === r) ?? list.find((s) => s.name.toLowerCase().includes(r))
}
