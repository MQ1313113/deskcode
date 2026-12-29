import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Bot,
  Brain,
  Check,
  ChevronRight,
  CircleCheck,
  CircleX,
  ClipboardList,
  Copy,
  Eye,
  FileText,
  FilePen,
  FilePlus,
  FolderSearch,
  Globe,
  ListChecks,
  MessageCircleQuestion,
  Search,
  Server,
  SquareTerminal,
  Wrench,
  X
} from 'lucide-react'
import type { TItem } from '@shared/timeline'
import { resolveIn } from '@shared/files'
import { DiffView, Markdown, RenderBudget, diffStat, useNearViewport } from './Markdown'
import { Spinner } from './ui'
import { AttachChips, FileChip, ImageCard, OutputsBlock, isIntercepted, segmentFiles, useStats } from './Files'
import { findServiceIn } from './Services'
import { useStore } from '../store'
import { copyText, cx, fmtDuration, fmtTime, shortPath } from '../utils'
import { RiskCard } from './SessionControls'
import { tokensLabel } from './ContextControl'
import { childToolScope, findToolScope, sessionToolScope, timelineToolScopes, toolExpansion, toolExpansionKey } from '../tool-expansion'
import '../styles/task.css'

type Tool = Extract<TItem, { kind: 'tool' }>

const META: Record<string, { icon: ReactNode; verb: string }> = {
  Bash: { icon: <SquareTerminal size={14} />, verb: '运行命令' },
  PowerShell: { icon: <SquareTerminal size={14} />, verb: '运行命令' },
  Read: { icon: <FileText size={14} />, verb: '读取' },
  Edit: { icon: <FilePen size={14} />, verb: '编辑' },
  MultiEdit: { icon: <FilePen size={14} />, verb: '编辑' },
  Write: { icon: <FilePlus size={14} />, verb: '写入' },
  NotebookEdit: { icon: <FilePen size={14} />, verb: '编辑笔记本' },
  Glob: { icon: <FolderSearch size={14} />, verb: '查找文件' },
  Grep: { icon: <Search size={14} />, verb: '搜索' },
  LS: { icon: <FolderSearch size={14} />, verb: '列出目录' },
  WebFetch: { icon: <Globe size={14} />, verb: '获取网页' },
  WebSearch: { icon: <Globe size={14} />, verb: '联网搜索' },
  Task: { icon: <Bot size={14} />, verb: '子任务' },
  Agent: { icon: <Bot size={14} />, verb: '子任务' },
  TodoWrite: { icon: <ListChecks size={14} />, verb: '更新计划' },
  TaskCreate: { icon: <ListChecks size={14} />, verb: '新增计划项' },
  TaskUpdate: { icon: <ListChecks size={14} />, verb: '更新计划项' },
  ExitPlanMode: { icon: <ClipboardList size={14} />, verb: '提交计划' },
  EnterPlanMode: { icon: <ClipboardList size={14} />, verb: '进入计划模式' },
  AskUserQuestion: { icon: <MessageCircleQuestion size={14} />, verb: '向你提问' },
  Skill: { icon: <Wrench size={14} />, verb: '使用技能' },
  mcp__deskcode__show_file: { icon: <Eye size={14} />, verb: '展示文件' },
  mcp__deskcode__publish_files: { icon: <ListChecks size={14} />, verb: '交付文件' },
  mcp__deskcode__service_list: { icon: <Server size={14} />, verb: '查看服务' },
  mcp__deskcode__service_logs: { icon: <Server size={14} />, verb: '读取服务输出' },
  mcp__deskcode__service_add: { icon: <Server size={14} />, verb: '添加服务' },
  mcp__deskcode__service_start: { icon: <Server size={14} />, verb: '启动服务' },
  mcp__deskcode__service_stop: { icon: <Server size={14} />, verb: '停止服务' },
  mcp__deskcode__service_restart: { icon: <Server size={14} />, verb: '重启服务' }
}

function metaOf(name: string) {
  if (META[name]) return META[name]
  if (name.startsWith('mcp__')) {
    const [, server, ...rest] = name.split('__')
    return { icon: <Wrench size={14} />, verb: `${server} · ${rest.join('_')}` }
  }
  return { icon: <Wrench size={14} />, verb: name }
}

export function targetOf(t: { name: string; input: any }, cwd?: string): string {
  const i = t.input ?? {}
  switch (t.name) {
    case 'Bash':
    case 'PowerShell':
      return i.description || i.command || ''
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return shortPath(i.file_path, cwd)
    case 'NotebookEdit':
      return shortPath(i.notebook_path, cwd)
    case 'Glob':
      return i.pattern ?? ''
    case 'Grep':
      return `${i.pattern ?? ''}${i.path ? ' · ' + shortPath(i.path, cwd) : ''}`
    case 'LS':
      return shortPath(i.path, cwd)
    case 'WebFetch':
      return i.url ?? ''
    case 'WebSearch':
      return i.query ?? ''
    case 'Task':
    case 'Agent':
      return i.description ?? i.subagent_type ?? ''
    case 'TodoWrite':
      return `${(i.todos ?? []).length} 项`
    case 'TaskCreate':
      return i.subject ?? ''
    case 'TaskUpdate':
      return `#${i.taskId ?? ''} ${i.status ?? ''}`
    case 'Skill':
      return i.skill ?? i.command ?? ''
    case 'AskUserQuestion':
      return i.questions?.[0]?.question ?? ''
    case 'mcp__deskcode__show_file':
      return i.title || shortPath(i.path, cwd)
    case 'mcp__deskcode__publish_files':
      return Array.isArray(i.paths) ? (i.paths.length ? `${i.paths.length} 个文件` : '本轮无交付文件') : ''
    case 'mcp__deskcode__service_add':
      return [i.name, i.command].filter(Boolean).join(' · ')
    case 'mcp__deskcode__service_list':
      return ''
    case 'mcp__deskcode__service_logs':
    case 'mcp__deskcode__service_start':
    case 'mcp__deskcode__service_stop':
    case 'mcp__deskcode__service_restart':
      return i.service ?? ''
    default: {
      const first = Object.values(i).find((v) => typeof v === 'string') as string | undefined
      return first ? first.slice(0, 80) : ''
    }
  }
}

const clip = (s: string | undefined, n = 20000) => (s && s.length > n ? s.slice(0, n) + `\n… 已截断 ${s.length - n} 字符` : (s ?? ''))

function Result({ text, error }: { text?: string; error?: boolean }) {
  if (!text) return null
  const clean = text.replace(/<\/?tool_use_error>/g, '').trim()
  return <pre className={cx('out', error && 'err')}>{clip(clean)}</pre>
}

/** 跳到右侧“服务”面板里的那一项（服务或 Claude 的后台命令） */
function OpenInServices({ id, label = '在服务面板查看' }: { id?: string; label?: string }) {
  const open = useStore((s) => s.openServices)
  return (
    <button className="btn sm svc-jump" onClick={() => open(id)}>
      <Server size={13} /> {label}
    </button>
  )
}

function ServiceToolBody({ t, cwd }: { t: Tool; cwd?: string }) {
  const i = t.input ?? {}
  const services = useStore((s) => s.services)
  const ref = t.name === 'mcp__deskcode__service_add' ? i.name : i.service
  const v = findServiceIn(services, cwd, typeof ref === 'string' ? ref : undefined)
  return (
    <>
      {t.name === 'mcp__deskcode__service_add' && i.command && (
        <pre className="term">
          <span className="prompt">$ </span>
          {i.command}
        </pre>
      )}
      <Result text={t.result} error={t.status === 'error'} />
      {(v || t.name === 'mcp__deskcode__service_list') && <OpenInServices id={v?.id} />}
    </>
  )
}

const bgIdOf = (t: Tool) => (t.input?.run_in_background ? /running in background with ID:\s*([\w-]+)/i.exec(t.result ?? '')?.[1] : undefined)

function Todos({ todos }: { todos: { content: string; status: string; activeForm?: string }[] }) {
  return (
    <ul className="todos">
      {todos.map((t, i) => (
        <li key={i} className={t.status}>
          <span className="todo-box">{t.status === 'completed' ? <Check size={11} /> : t.status === 'in_progress' ? <Spinner size={11} /> : null}</span>
          <span>{t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}</span>
        </li>
      ))}
    </ul>
  )
}

/** show_file：直接展示文件卡片 */
function ShownFile({ path, cwd }: { path: string; cwd?: string }) {
  const taskId = useStore((s) => s.activeId) ?? ''
  const home = useStore((s) => s.app.home)
  const full = resolveIn(cwd ?? '', path, home)
  const stats = useStats(full ? [full] : [])
  const st = stats?.[0]
  if (!st) return null
  if (!st.exists) return <div className="out err">文件不存在：{full}</div>
  return st.kind === 'image' ? <ImageCard st={st} taskId={taskId} /> : <div className="fchips"><FileChip st={st} taskId={taskId} cwd={cwd} /></div>
}

function Body({ t, cwd, taskId, scope }: { t: Tool; cwd?: string; taskId?: string; scope: string }) {
  const i = t.input ?? {}
  if (isIntercepted(t)) {
    return (
      <>
        <pre className="term">
          <span className="prompt">$ </span>
          {i.command}
        </pre>
        <div className="intercept-note"><Eye size={13} /> 这条命令只是想用外部应用打开文件，DeskCode 已改为在右侧预览中直接显示，不会再弹出其它应用。</div>
      </>
    )
  }
  switch (t.name) {
    case 'mcp__deskcode__show_file':
      return typeof i.path === 'string' ? <ShownFile path={i.path} cwd={cwd} /> : null
    case 'mcp__deskcode__publish_files':
      return (
        <>
          {Array.isArray(i.paths) && (i.paths.length ? <ul>{i.paths.filter((p: unknown): p is string => typeof p === 'string').map((p: string, k: number) => <li key={k} title={p}>{shortPath(p, cwd)}</li>)}</ul> : <div className="out">本轮明确无交付文件。</div>)}
          <Result text={t.result} error={t.status === 'error'} />
        </>
      )
    case 'mcp__deskcode__service_list':
    case 'mcp__deskcode__service_logs':
    case 'mcp__deskcode__service_add':
    case 'mcp__deskcode__service_start':
    case 'mcp__deskcode__service_stop':
    case 'mcp__deskcode__service_restart':
      return <ServiceToolBody t={t} cwd={cwd} />
    case 'Bash':
    case 'PowerShell': {
      const bg = bgIdOf(t)
      return (
        <>
          <pre className="term">
            <span className="prompt">$ </span>
            {i.command}
          </pre>
          <Result text={t.result} error={t.status === 'error'} />
          {bg && <OpenInServices id={'bg:' + bg} label="在服务面板查看输出 / 停止" />}
        </>
      )
    }
    case 'Edit':
      return (
        <>
          <DiffView oldText={i.old_string ?? ''} newText={i.new_string ?? ''} />
          {t.status === 'error' && <Result text={t.result} error />}
        </>
      )
    case 'MultiEdit':
      return (
        <>
          {(i.edits ?? []).map((e: any, k: number) => (
            <DiffView key={k} oldText={e.old_string ?? ''} newText={e.new_string ?? ''} />
          ))}
          {t.status === 'error' && <Result text={t.result} error />}
        </>
      )
    case 'Write':
      return (
        <>
          <DiffView oldText="" newText={i.content ?? ''} limit={40} />
          {t.status === 'error' && <Result text={t.result} error />}
        </>
      )
    case 'TodoWrite':
      return Array.isArray(i.todos) ? <Todos todos={i.todos} /> : null
    case 'ExitPlanMode':
      return i.plan ? <Markdown text={i.plan} /> : null
    case 'AskUserQuestion':
      return (
        <>
          {(i.questions ?? []).map((q: any, k: number) => (
            <div className="qa" key={k}>
              <b>{q.question}</b>
              <div className="qa-opts">{(q.options ?? []).map((o: any) => o.label).join(' / ')}</div>
            </div>
          ))}
          <Result text={t.result} />
        </>
      )
    case 'Task':
    case 'Agent':
      return (
        <>
          {i.prompt && <div className="sub-prompt">{clip(i.prompt, 600)}</div>}
          {t.children && t.children.length > 0 && (
            <div className="nested">
              <TimelineList items={t.children} cwd={cwd} taskId={taskId} scope={childToolScope(scope, t.id)} nested />
            </div>
          )}
          {t.result && <Markdown text={t.result} />}
        </>
      )
    case 'Read':
      return t.result ? <pre className="out">{clip(t.result, 6000)}</pre> : null
    default:
      return (
        <>
          {Object.keys(i).length > 0 && <pre className="out">{clip(JSON.stringify(i, null, 2), 4000)}</pre>}
          <Result text={t.result} error={t.status === 'error'} />
        </>
      )
  }
}

const AUTO_OPEN = new Set(['Edit', 'MultiEdit', 'Write', 'ExitPlanMode', 'TodoWrite'])

export const ToolCard = memo(function ToolCard({ t, cwd, taskId, scope }: { t: Tool; cwd?: string; taskId?: string; scope: string }) {
  const intercepted = isIntercepted(t)
  const meta = intercepted ? { icon: <Eye size={14} />, verb: '在应用内预览' } : metaOf(t.name)
  // 显式任务身份沿 TimelineList/Item/Body 传递；无任务身份时不写共享缓存。
  const key = taskId ? toolExpansionKey(taskId, scope, t.id) : undefined
  const [choice, setChoice] = useState(() => ({ key, open: key ? toolExpansion.read(key) : null as boolean | null }))
  // 同一个 React 实例换了 identity 时也不能沿用上一张卡片的局部状态。
  const userOpen = choice.key === key ? choice.open : key ? toolExpansion.read(key) : null
  const { ref, near } = useNearViewport(userOpen === true)
  // 从历史搜索跳转过来时强制展开
  const forced = useStore((s) => {
    if (!taskId || s.jump?.taskId !== taskId || s.jump.id !== t.id) return 0
    const items = s.timelines[taskId]
    const original = s.tasks.find((task) => task.id === taskId)?.sessions?.find((p) => p.kind === 'original')?.id || taskId
    // 同任务不同会话可合法使用相同 tool ID；不能把另一会话的卡片一起展开。
    return !items || findToolScope(items, sessionToolScope(original), t.id) === scope ? s.jump.seq : 0
  })
  useEffect(() => {
    if (key && forced && toolExpansion.force(key, forced)) setChoice({ key, open: true })
  }, [key, forced])
  const status = intercepted ? 'done' : t.status
  const auto = (AUTO_OPEN.has(t.name) && t.status !== 'running') || status === 'error' || ((t.name === 'Task' || t.name === 'Agent') && t.status === 'running')
  const open = userOpen ?? auto
  const target = targetOf(t, cwd)
  const stat = useMemo(() => !near ? null : t.name === 'Edit' ? diffStat(t.input?.old_string ?? '', t.input?.new_string ?? '') : t.name === 'Write' ? diffStat('', t.input?.content ?? '') : t.name === 'MultiEdit' ? (t.input?.edits ?? []).reduce((a: any, e: any) => { const s = diffStat(e.old_string ?? '', e.new_string ?? ''); return { add: a.add + s.add, del: a.del + s.del, deferred: a.deferred || s.deferred } }, { add: 0, del: 0 }) : null, [near, t.name, t.input])
  const dur = t.endTs ? fmtDuration(t.endTs - t.ts) : ''
  return (
    <div ref={ref} className={cx('tool', status, open && 'open', intercepted && 'intercepted')} data-tid={t.id} data-render-mode={near ? 'visible' : 'deferred'}>
      <button className="tool-head" data-tip={open ? '收起工具调用详情' : '查看工具参数与执行结果'} aria-expanded={open} onClick={() => {
        if (key) toolExpansion.setManual(key, !open)
        setChoice({ key, open: !open })
      }}>
        <ChevronRight size={13} className="tool-caret" />
        <span className="tool-icon">{meta.icon}</span>
        <span className="tool-verb">{meta.verb}</span>
        <span className="tool-target" title={target}>{target}</span>
        {stat && (stat.add > 0 || stat.del > 0) && (
          <span className="tool-stat">
            <i className="a">+{stat.add}</i>
            <i className="d">-{stat.del}</i>
          </span>
        )}
        {stat?.deferred && <span className="tool-dur">差异按需计算</span>}
        <span className="tool-dur">{dur}</span>
        <span className="tool-status">{status === 'running' ? <Spinner size={13} /> : status === 'error' ? <CircleX size={14} /> : <CircleCheck size={14} />}</span>
      </button>
      {open && (
        <div className="tool-body">
          {near ? <Body t={t} cwd={cwd} taskId={taskId} scope={scope} /> : <div className="render-budget-note">接近视口时展示完整工具内容</div>}
        </div>
      )}
    </div>
  )
})

// ---------- 其它条目 ----------
const UserMsg = memo(function UserMsg({ it, taskId, cwd }: { it: Extract<TItem, { kind: 'user' }>; taskId?: string; cwd?: string }) {
  return (
    <div className="msg-user" data-tid={it.id}>
      <div className="bubble">
        {it.images.length > 0 && (
          <div className="bubble-imgs">
            {it.images.map((src, i) => (
              <img key={i} src={src} alt="" />
            ))}
          </div>
        )}
        {it.text && <div className="bubble-text">{it.text}</div>}
        {it.files && it.files.length > 0 && <AttachChips files={it.files} taskId={taskId} cwd={cwd} />}
      </div>
      <div className="msg-actions">
        <span className="msg-time">{fmtTime(it.ts).slice(11, 16)}</span>
        <button className="icon-btn sm" data-tip="复制这条消息的文字" aria-label="复制这条消息的文字" onClick={() => copyText(it.text)}>
          <Copy size={13} />
        </button>
      </div>
    </div>
  )
})

const AssistantText = memo(function AssistantText({ it }: { it: Extract<TItem, { kind: 'text' }> }) {
  return (
    <div className={cx('msg-ai', it.streaming && 'streaming')} data-tid={it.id}>
      <Markdown text={it.text} streaming={it.streaming} />
      {!it.streaming && (
        <div className="msg-actions">
          <button className="icon-btn sm" data-tip="复制这条 Claude 回复" aria-label="复制这条 Claude 回复" onClick={() => copyText(it.text)}>
            <Copy size={13} />
          </button>
        </div>
      )}
    </div>
  )
})

const Thinking = memo(function Thinking({ it }: { it: Extract<TItem, { kind: 'thinking' }> }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={cx('think', open && 'open')} data-tid={it.id}>
      <button className="think-head" data-tip={open ? '收起思考过程' : '展开 Claude 的思考过程'} aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className="tool-caret" />
        <Brain size={13} />
        <span className={cx(it.streaming && 'shimmer')}>{it.streaming ? '正在思考…' : '思考过程'}</span>
      </button>
      {open && <div className="think-body">{it.text}</div>}
    </div>
  )
})

const Notice = memo(function Notice({ it }: { it: Extract<TItem, { kind: 'notice' }> }) {
  return <div className={cx('notice', it.level)}>{it.level === 'error' ? <X size={13} /> : null}<span>{it.text}</span></div>
})

const Compaction = memo(function Compaction({ it }: { it: Extract<TItem, { kind: 'compact' }> }) {
  const label = it.trigger === 'manual' ? '手动压缩' : it.trigger === 'auto' ? '自动压缩' : '原生压缩'
  return <div className={cx('compact-card', it.phase)} data-tid={it.id} role={it.phase === 'error' ? 'alert' : 'status'}>
    <div className="compact-card-head">{it.phase === 'running' ? <Spinner size={14} /> : it.phase === 'error' ? <CircleX size={14} /> : <CircleCheck size={14} />}<b>{label}{it.phase === 'running' ? '进行中…' : it.phase === 'error' ? '未完成' : '完成'}</b><span>{it.trigger === 'unknown' ? '等待原生来源信息' : it.trigger === 'auto' ? 'Claude Code 自动触发' : '你主动发起'}{it.endTs && it.endTs > it.ts ? ` · ${fmtDuration(it.endTs - it.ts)}` : ''}</span></div>
    <div className="compact-card-usage"><span>压缩前 <b>{tokensLabel(it.before)}</b></span><ChevronRight size={12} /><span>压缩后 <b>{it.phase === 'running' ? '等待结果' : tokensLabel(it.after)}</b></span><small>tokens</small></div>
    {it.phase === 'running' && <div className="compact-indeterminate"><i /></div>}
    {it.phase === 'done' && it.before != null && it.after != null && it.before > it.after && <small className="compact-note">已释放 {tokensLabel(it.before - it.after)} tokens</small>}
    {it.phase === 'done' && it.after == null && <small className="compact-note">原生压缩已完成，尚未提供压缩后用量。</small>}
    {it.phase === 'error' && <div className="context-error">{it.error || '原生压缩失败，请检查任务错误后重试'}</div>}
  </div>
})

const SessionBoundary = memo(function SessionBoundary({ it }: { it: Extract<TItem, { kind: 'session' }> }) {
  return <div className="session-boundary" data-tid={it.id} data-session-id={it.sessionId} tabIndex={-1}><span className="session-boundary-line" /><div><b>{it.sessionKind === 'fork' ? '复制会话继续' : '全新会话'}</b><small>{fmtTime(it.ts)} · {it.sessionId.slice(0, 8)}</small></div><span className="session-boundary-line" /></div>
})

const Turn = memo(function Turn({ it }: { it: Extract<TItem, { kind: 'turn' }> }) {
  if (it.isError) {
    return <div className="notice error"><X size={13} /><span>{it.text || '本轮执行失败'}</span></div>
  }
  const parts = [it.durationMs ? `用时 ${fmtDuration(it.durationMs)}` : '', it.numTurns ? `${it.numTurns} 步` : '', it.costUsd != null ? `$${it.costUsd.toFixed(4)}` : ''].filter(Boolean)
  return <div className="turn-line"><span />{parts.join(' · ') || '已完成'}<span /></div>
})

const Item = memo(function Item({ it, cwd, taskId, scope }: { it: TItem; cwd?: string; taskId?: string; scope: string }) {
  switch (it.kind) {
    case 'user':
      return <UserMsg it={it} taskId={taskId} cwd={cwd} />
    case 'text':
      return <AssistantText it={it} />
    case 'thinking':
      return <Thinking it={it} />
    case 'tool':
      return <ToolCard t={it} cwd={cwd} taskId={taskId} scope={scope} />
    case 'notice':
      return <Notice it={it} />
    case 'risk':
      return <RiskCard it={it} taskId={taskId} />
    case 'compact':
      return <Compaction it={it} />
    case 'session':
      return <SessionBoundary it={it} />
    case 'turn':
      return <Turn it={it} />
  }
})

export function TimelineList({ items, cwd, nested, taskId, scope }: { items: TItem[]; cwd?: string; nested?: boolean; taskId?: string; scope?: string }) {
  const outputs = useStore((s) => (taskId ? s.outputs[taskId] : undefined))
  const home = useStore((s) => s.app.home)
  const cachedItems = useStore((s) => (!nested && taskId ? s.timelines[taskId] : undefined))
  const originalSession = useStore((s) => taskId ? s.tasks.find((t) => t.id === taskId)?.sessions?.find((p) => p.kind === 'original')?.id || taskId : '')
  const initialScope = scope ?? sessionToolScope(originalSession)
  // 这里只读取缓存中的身份，不扩展 items 的渲染窗口；嵌套列表继承会话与父工具路径。
  const scopes = useMemo(() => timelineToolScopes(cachedItems ?? items, initialScope, items), [cachedItems, items, initialScope])
  // 每段对话末尾仅展示明确发布的最终清单，过程预览仍留在原工具卡片内。
  const segs = useMemo(() => {
    const m = new Map<number, { start: number; paths: string[] }>()
    if (nested || !taskId || !cwd) return m
    for (const s of segmentFiles(items, cwd, home, outputs)) m.set(s.end, s)
    return m
  }, [items, cwd, home, outputs, nested, taskId])
  const eagerStart = useMemo(() => {
    let turns = 0
    for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === 'user' && ++turns === 2) return i
    return 0
  }, [items])
  return (
    <div className={cx('timeline', nested && 'nested-tl')}>
      {items.flatMap((it, i) => {
        const itemScope = scopes.get(it) ?? initialScope
        const el = <RenderBudget.Provider key={JSON.stringify([itemScope, it.kind, it.id])} value={i >= eagerStart}><Item it={it} cwd={cwd} taskId={taskId} scope={itemScope} /></RenderBudget.Provider>
        const seg = segs.get(i)
        return seg ? [el, <OutputsBlock key={`out-${seg.start}`} paths={seg.paths} taskId={taskId!} cwd={cwd!} />] : [el]
      })}
    </div>
  )
}
