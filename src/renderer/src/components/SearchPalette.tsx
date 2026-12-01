import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, FileText, ListTree, MessageSquare, Search, Smile, SquareTerminal, X } from 'lucide-react'
import type { SearchHit, SearchKind, SearchResult } from '@shared/types'
import { baseNameOf, kindOf } from '@shared/files'
import { api } from '../api'
import { useStore } from '../store'
import { collectRanges, clearHighlight, scrollRangeIntoView, setHighlight, tokensOf } from '../highlight'
import { ago, cx, fmtTime, relTime } from '../utils'
import { KindBadge } from './Files'
import { Select, Spinner } from './ui'

const KINDS: { id: SearchKind | 'all'; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'task', label: '任务标题' },
  { id: 'u', label: '我说的' },
  { id: 'a', label: 'Claude 回复' },
  { id: 'c', label: '命令' },
  { id: 'f', label: '文件' }
]
const TIMES = [
  { value: '0', label: '时间：不限' },
  { value: '1', label: '今天' },
  { value: '7', label: '最近 7 天' },
  { value: '30', label: '最近 30 天' },
  { value: '90', label: '最近 90 天' }
]
const OPS: Record<string, string> = { write: '由 Claude 创建', edit: '由 Claude 修改', read: 'Claude 读取过', show: 'Claude 展示过', attach: '我附上的文件' }
const TAG: Record<string, string> = { u: '我', a: 'Claude', c: '命令' }

export const isMacUA = () => /Mac/i.test(navigator.platform)
export const modKey = () => (isMacUA() ? '⌘' : 'Ctrl+')

/** 高亮片段中的关键词 */
function Hl({ text, tokens }: { text: string; tokens: string[] }) {
  if (!tokens.length || !text) return <>{text}</>
  const low = text.toLowerCase()
  const marks: [number, number][] = []
  for (const t of tokens) {
    let i = low.indexOf(t)
    while (i >= 0) {
      marks.push([i, i + t.length])
      i = low.indexOf(t, i + t.length)
    }
  }
  if (!marks.length) return <>{text}</>
  marks.sort((a, b) => a[0] - b[0])
  const out: React.ReactNode[] = []
  let pos = 0
  for (const [a, b] of marks) {
    if (a < pos) continue
    if (a > pos) out.push(text.slice(pos, a))
    out.push(<mark key={a}>{text.slice(a, b)}</mark>)
    pos = b
  }
  out.push(text.slice(pos))
  return <>{out}</>
}

function sinceOf(v: string): number | undefined {
  const d = Number(v)
  if (!d) return undefined
  if (d === 1) {
    const t = new Date()
    t.setHours(0, 0, 0, 0)
    return t.getTime()
  }
  return Date.now() - d * 86_400_000
}

/** 把回复摘要里的 Markdown 语法转成纯文本；若清理后关键词不见了（例如命中的是链接地址），保留原文 */
function plainSnip(s: string, tokens: string[]): string {
  if (!s) return s
  const t = s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, a: string) => `[图片${a ? '：' + a : ''}]`)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|`+)/g, '')
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
  const low = t.toLowerCase()
  return tokens.every((k) => low.includes(k)) ? t : s
}

const shortTime = (ts: number) => {
  if (!ts) return ''
  const d = Date.now() - ts
  if (d < 86_400_000 && new Date(ts).getDate() === new Date().getDate()) return `今天 ${fmtTime(ts).slice(11, 16)}`
  if (d < 2 * 86_400_000) return `昨天 ${fmtTime(ts).slice(11, 16)}`
  return ago(ts)
}

export function SearchPalette() {
  const initial = useStore((s) => s.paletteQ)
  const tasks = useStore((s) => s.tasks)
  const projects = useStore((s) => s.projects)
  const jumpTo = useStore((s) => s.jumpTo)
  const openTask = useStore((s) => s.openTask)
  const toast = useStore((s) => s.toast)
  const [q, setQ] = useState(initial)
  const [kind, setKind] = useState<SearchKind | 'all'>('all')
  const [cwd, setCwd] = useState('')
  const [since, setSince] = useState('0')
  const [res, setRes] = useState<SearchResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [sel, setSel] = useState(0)
  const [total, setTotal] = useState(0)
  const [tick, setTick] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const close = () => useStore.setState({ paletteOpen: false })

  useEffect(() => {
    void api.search.stats().then((s) => setTotal(s.sessions))
    const a = api.on('search:progress', () => setTick((t) => t + 1))
    const b = api.on('search:indexed', (p) => (setTotal(p.sessions), setTick((t) => t + 1)))
    return () => (a(), b())
  }, [])

  useEffect(() => {
    const s = q.trim()
    if (!s) {
      setRes(null)
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      setBusy(true)
      void api.search
        .query({ q: s, kind, cwd: cwd || undefined, since: sinceOf(since) })
        .then((r) => {
          if (!alive) return
          setRes(r)
          setTotal(r.sessions)
          setSel(0)
        })
        .finally(() => alive && setBusy(false))
    }, 160)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [q, kind, cwd, since, tick])

  const tokens = useMemo(() => tokensOf(q), [q])
  const titleOf = (sid: string, fallback: string) => tasks.find((t) => t.id === sid)?.title || fallback || '未命名会话'
  const groups = useMemo(() => {
    const hits = res?.hits ?? []
    return [
      { id: 'task', label: '任务', items: hits.filter((h) => h.kind === 'task'), n: res?.counts.task ?? 0 },
      { id: 'msg', label: '对话内容', items: hits.filter((h) => h.kind === 'u' || h.kind === 'a' || h.kind === 'c'), n: (res?.counts.u ?? 0) + (res?.counts.a ?? 0) + (res?.counts.c ?? 0) },
      { id: 'file', label: '文件', items: hits.filter((h) => h.kind === 'f'), n: res?.counts.f ?? 0 }
    ].filter((g) => g.items.length)
  }, [res])
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups])
  const all = res ? Object.values(res.counts).reduce((a, b) => a + b, 0) : 0

  // 空输入时：最近任务
  const recent = useMemo(() => tasks.filter((t) => !t.archived).slice(0, 8), [tasks])

  const choose = (h: SearchHit | undefined) => {
    if (!h) return
    if (!tasks.some((t) => t.id === h.sid) && !h.cwd) return toast('这个会话已无法打开')
    void jumpTo({ taskId: h.sid, id: h.kind === 'task' ? undefined : h.id, q: q.trim(), kind: h.kind })
  }

  useEffect(() => {
    listRef.current?.querySelector('.sp-row.on')?.scrollIntoView({ block: 'nearest' })
  }, [sel])

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    const n = q.trim() ? flat.length : recent.length
    if (e.key === 'ArrowDown') (e.preventDefault(), setSel((s) => Math.min(n - 1, s + 1)))
    else if (e.key === 'ArrowUp') (e.preventDefault(), setSel((s) => Math.max(0, s - 1)))
    else if (e.key === 'Enter') {
      e.preventDefault()
      if (q.trim()) choose(flat[sel])
      else if (recent[sel]) (close(), void openTask(recent[sel].id))
    } else if (e.key === 'Escape') (e.preventDefault(), close())
  }

  const projItems = useMemo(() => {
    const seen = new Set<string>()
    const list: { value: string; label: string }[] = [{ value: '', label: '项目：全部' }]
    for (const p of [...projects.map((x) => x.path), ...tasks.map((t) => t.cwd)]) {
      if (!p || seen.has(p)) continue
      seen.add(p)
      list.push({ value: p, label: baseNameOf(p) })
    }
    return list.slice(0, 40)
  }, [projects, tasks])

  let k = -1
  const row = (h: SearchHit) => {
    k++
    const i = k
    const on = i === sel
    const proj = baseNameOf(h.cwd)
    const title = titleOf(h.sid, h.title)
    let icon: React.ReactNode
    let head: React.ReactNode
    let body: React.ReactNode
    if (h.kind === 'task') {
      icon = <ListTree size={14} />
      head = (
        <>
          <b className="sp-title"><Hl text={title} tokens={tokens} /></b>
          <small>{[proj, shortTime(h.ts), h.count ? `${h.count} 条消息` : ''].filter(Boolean).join(' · ')}</small>
        </>
      )
      body = h.snippet ? <span className="sp-snip">最后一条：<Hl text={plainSnip(h.snippet, [])} tokens={tokens} /></span> : null
    } else if (h.kind === 'f') {
      icon = <FileText size={14} />
      head = (
        <>
          <KindBadge st={{ kind: kindOf(h.path ?? '') }} small />
          <b className="sp-title mono"><Hl text={h.path ?? ''} tokens={tokens} /></b>
        </>
      )
      body = <span className="sp-snip muted">{[OPS[h.op ?? ''] ?? '', title, proj, shortTime(h.ts)].filter(Boolean).join(' · ')}</span>
    } else {
      icon = h.kind === 'u' ? <Smile size={14} /> : h.kind === 'c' ? <SquareTerminal size={14} /> : <MessageSquare size={14} />
      head = (
        <>
          <span className={cx('sp-tag', h.kind)}>{TAG[h.kind]}</span>
          <b className="sp-title">{title}</b>
          <small>{[proj, shortTime(h.ts)].filter(Boolean).join(' · ')}</small>
        </>
      )
      body = <span className={cx('sp-snip', h.kind === 'c' && 'mono')}><Hl text={h.kind === 'c' ? h.snippet : plainSnip(h.snippet, tokens)} tokens={tokens} /></span>
    }
    return (
      <button key={`${h.kind}:${h.sid}:${h.id ?? ''}:${i}`} className={cx('sp-row', on && 'on')} onMouseEnter={() => setSel(i)} onClick={() => choose(h)} title={fmtTime(h.ts)}>
        <span className="sp-icon">{icon}</span>
        <span className="sp-main">
          <span className="sp-head">{head}</span>
          {body}
        </span>
      </button>
    )
  }

  return (
    <div className="modal-mask sp-mask" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="sp-box">
        <div className="sp-input">
          <Search size={16} />
          <input autoFocus aria-label="搜索任务、对话、命令和文件" placeholder="搜索任务、对话内容、命令、文件…" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} />
          {busy && <Spinner size={14} />}
          <button className="kbd-btn" onClick={close}>Esc 关闭</button>
        </div>
        <div className="sp-filters">
          {KINDS.map((x) => {
            const n = !res ? 0 : x.id === 'all' ? all : res.counts[x.id]
            return (
              <button key={x.id} className={cx('sp-chip', kind === x.id && 'on')} onClick={() => setKind(x.id)}>
                {x.label}
                {res && <i>{n}</i>}
              </button>
            )
          })}
          <span className="sp" />
          <Select value={cwd} items={projItems} onChange={setCwd} align="right" width={200} tip="按项目筛选搜索范围" />
          <Select value={since} items={TIMES} onChange={setSince} align="right" tip="按时间筛选搜索结果" />
        </div>
        <div className="sp-list" ref={listRef}>
          {!q.trim() && (
            <>
              <div className="sp-group"><span>最近任务</span></div>
              {recent.map((t, i) => (
                <button key={t.id} className={cx('sp-row', i === sel && 'on')} onMouseEnter={() => setSel(i)} onClick={() => (close(), void openTask(t.id))}>
                  <span className="sp-icon"><ListTree size={14} /></span>
                  <span className="sp-main">
                    <span className="sp-head">
                      <b className="sp-title">{t.title}</b>
                      <small>{baseNameOf(t.cwd)} · {relTime(t.updatedAt)}</small>
                    </span>
                  </span>
                </button>
              ))}
              <div className="sp-tip">输入关键词，可同时搜索任务标题、你说过的话、Claude 的回复、运行过的命令和改过的文件；多个关键词用空格分开。</div>
            </>
          )}
          {q.trim() && res && !flat.length && !busy && <div className="sp-empty">{res.indexing ? '正在建立索引，稍后会自动刷新结果…' : `没有找到包含「${q.trim()}」的内容`}</div>}
          {groups.map((g) => (
            <Fragment key={g.id}>
              <div className="sp-group">
                <span>{g.label}</span>
                <small>{g.n > g.items.length ? `显示 ${g.items.length} / ${g.n}` : g.n}</small>
              </div>
              {g.items.map(row)}
            </Fragment>
          ))}
        </div>
        <div className="sp-foot">
          <span>↑↓ 选择</span>
          <span>Enter 打开任务并定位到这条消息</span>
          <span className="sp" />
          {res?.indexing && res.progress ? (
            <span><Spinner size={11} /> 正在建立索引 {res.progress.done}/{res.progress.total}</span>
          ) : (
            <span>搜索范围：本机全部 {total || '…'} 个会话（含终端里用过的）{res ? ` · ${res.ms} ms` : ''}</span>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------------- ⌘F 当前对话内查找 ----------------
export function FindBar({ scroller, deps }: { scroller: React.RefObject<HTMLDivElement | null>; deps: unknown }) {
  const [q, setQ] = useState('')
  const [n, setN] = useState(0)
  const [cur, setCur] = useState(0)
  const ranges = useRef<Range[]>([])
  const input = useRef<HTMLInputElement>(null)
  const close = () => useStore.setState({ findOpen: false })

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
    const h = () => (input.current?.focus(), input.current?.select())
    window.addEventListener('dc:find-focus', h)
    return () => {
      window.removeEventListener('dc:find-focus', h)
      clearHighlight('dc-find', 'dc-find-cur')
    }
  }, [])

  const show = (i: number) => {
    const r = ranges.current[i]
    setCur(i)
    if (!r) return setHighlight('dc-find-cur', [])
    setHighlight('dc-find-cur', [r])
    if (scroller.current) scrollRangeIntoView(scroller.current, r)
  }

  useEffect(() => {
    const t = setTimeout(() => {
      const root = scroller.current?.querySelector('.column')
      const toks = tokensOf(q)
      ranges.current = root && toks.length ? collectRanges(root, [toks.join(' ')].filter((x) => x.length > 0)) : []
      setN(ranges.current.length)
      setHighlight('dc-find', ranges.current)
      if (ranges.current.length) show(Math.min(cur, ranges.current.length - 1))
      else setHighlight('dc-find-cur', [])
    }, 120)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, deps])

  const step = (d: number) => n && show((cur + d + n) % n)
  return (
    <div className="find-bar">
      <Search size={13} />
      <input
        ref={input}
        placeholder="在当前对话中查找"
        aria-label="在当前对话中查找文字"
        value={q}
        onChange={(e) => (setQ(e.target.value), setCur(0))}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') (e.preventDefault(), step(e.shiftKey ? -1 : 1))
          else if (e.key === 'Escape') (e.preventDefault(), close())
        }}
      />
      <small className="find-n">{q ? (n ? `${cur + 1}/${n}` : '无结果') : ''}</small>
      <button className="icon-btn sm" data-tip={n ? '上一个匹配（Shift+Enter）' : '没有可跳转的匹配'} aria-label="上一个查找匹配" disabled={!n} onClick={() => step(-1)}><ChevronUp size={14} /></button>
      <button className="icon-btn sm" data-tip={n ? '下一个匹配（Enter）' : '没有可跳转的匹配'} aria-label="下一个查找匹配" disabled={!n} onClick={() => step(1)}><ChevronDown size={14} /></button>
      <button className="icon-btn sm" data-tip="关闭对话查找（Esc）" aria-label="关闭对话查找" onClick={close}><X size={14} /></button>
    </div>
  )
}
