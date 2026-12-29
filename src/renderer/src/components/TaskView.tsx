import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, Brain, FolderOpen, GitBranch, GitFork, PanelRight } from 'lucide-react'
import { api } from '../api'
import { EMPTY_ITEMS, selectActiveTask, useStore } from '../store'
import { baseName, cx, homeShort } from '../utils'
import { clearHighlight, collectRanges, setHighlight, tokensOf } from '../highlight'
import { LostBanner, PendingCards } from './Cards'
import { Composer } from './Composer'
import { MdCtx } from './Markdown'
import { PreviewPane } from './Preview'
import { RightPanel } from './RightPanel'
import { FindBar } from './SearchPalette'
import { ServicePills } from './Services'
import { TimelineList } from './Timeline'
import { Spinner } from './ui'
import { MEM_SHORT } from './TaskSetup'
import { ActiveSessionTerminal, SessionMenu } from './SessionControls'
import { MessageNavigator, type NavigationReceipt, type UserMessage } from './MessageNavigator'

type ReadingPosition = { id?: string; offset: number; top: number; follow: boolean; endId?: string }
const readingPositions = new Map<string, ReadingPosition>()
function rememberPosition(taskId: string, position: ReadingPosition) {
  readingPositions.delete(taskId)
  readingPositions.set(taskId, position)
  while (readingPositions.size > 24) readingPositions.delete(readingPositions.keys().next().value!)
}
const readingTop = (root: HTMLElement) => root.getBoundingClientRect().top + (root.clientTop || 0)
function readingOffset(root: HTMLElement, element: HTMLElement) {
  // getBoundingClientRect 含消息重挂载 fadeUp 的 translateY(6px)。用 offset 布局坐标，
  // 同时计入静态 scroller 被 offsetParent 跳过时的 border/padding；不追踪视觉动画。
  const layoutTop = (node: HTMLElement) => {
    let top = 0
    for (let current: HTMLElement | null = node; current; current = current.offsetParent as HTMLElement | null) {
      top += current.offsetTop
      if (current.offsetParent) top += (current.offsetParent as HTMLElement).clientTop
    }
    return top
  }
  return typeof root.offsetTop === 'number' && typeof element.offsetTop === 'number'
    ? layoutTop(element) - layoutTop(root) - root.clientTop - root.scrollTop
    : element.getBoundingClientRect().top - readingTop(root)
}
function readingAnchor(root: HTMLElement): ReadingPosition {
  const top = readingTop(root)
  const element = [...root.querySelectorAll<HTMLElement>('.timeline > [data-tid]')].find((el) => el.getBoundingClientRect().bottom > top)
  return { id: element?.dataset.tid, offset: element ? readingOffset(root, element) : 0, top: root.scrollTop, follow: false }
}
function restoreAnchor(root: HTMLElement, anchor: ReadingPosition) {
  const element = anchor.id ? root.querySelector<HTMLElement>(`[data-tid="${CSS.escape(anchor.id)}"]`) : null
  if (element) root.scrollTop += readingOffset(root, element) - anchor.offset
  else root.scrollTop = anchor.top
}

// 面板只读取工具与会话分隔线；文字和思考增量不应反复计算历史文件差异。
const TaskPanel = memo(function TaskPanel({ preview, ...props }: { preview: boolean } & Parameters<typeof RightPanel>[0]) {
  return preview ? <PreviewPane {...props} /> : <RightPanel {...props} />
}, (a, b) => {
  if (a.preview !== b.preview || a.taskId !== b.taskId || a.cwd !== b.cwd || a.items.length !== b.items.length) return false
  return a.items.every((it, i) => it === b.items[i] || (it.kind !== 'tool' && it.kind !== 'session' && b.items[i].kind === it.kind))
})

const STATE_LABEL: Record<string, string> = { idle: '空闲', running: '运行中', waiting: '等待你确认', error: '出错' }

const PAGE_TURNS = 30

// 分页会原位提升 toolIndex 指向的工具；渲染层保留不可变快照，避免同引用穿过 Item/TaskPanel memo。
// 未变化的工具仍复用快照，连续 text delta 不应让全部旧工具重新渲染。
const toolSnapshots = new WeakMap<typeof EMPTY_ITEMS[number], typeof EMPTY_ITEMS[number]>()
function renderSnapshot(item: typeof EMPTY_ITEMS[number]): typeof EMPTY_ITEMS[number] {
  if (item.kind !== 'tool') return item
  const children = item.children?.map(renderSnapshot)
  const old = toolSnapshots.get(item)
  if (old?.kind === 'tool' && Object.keys(item).every((key) => key === 'children' || old[key as keyof typeof old] === item[key as keyof typeof item]) &&
    ((!children && !old.children) || (children && old.children && children.length === old.children.length && children.every((child, i) => child === old.children![i])))) return old
  const snapshot = { ...item, ...(children ? { children } : {}) }
  toolSnapshots.set(item, snapshot)
  return snapshot
}

/** 搜索跳转：按消息 id 找，找不到再按文字找 */
function findTarget(root: HTMLElement, id: string | undefined, kind: string, q: string): HTMLElement | null {
  if (id) {
    const esc = CSS.escape(id)
    const el = root.querySelector<HTMLElement>(`[data-tid="${esc}"]`) ?? (id.includes(':') ? null : root.querySelector<HTMLElement>(`[data-tid^="${esc}:"]`))
    if (el) return el
    return null // 给定身份时不能退化为正文匹配：重复正文必须定位原消息。
  }
  const toks = tokensOf(q)
  if (!toks.length) return null
  const sel = kind === 'u' ? '.msg-user' : kind === 'a' ? '.msg-ai' : kind === 'c' || kind === 'f' ? '.tool' : '[data-tid]'
  for (const el of root.querySelectorAll<HTMLElement>(sel)) {
    const t = (el.textContent ?? '').toLowerCase()
    if (toks.every((x) => t.includes(x))) return el
  }
  return null
}

export function TaskView() {
  const task = useStore(selectActiveTask)
  const sourceItems = useStore((s) => (task ? (s.timelines[task.id] ?? EMPTY_ITEMS) : EMPTY_ITEMS))
  const items = sourceItems
  const loading = useStore((s) => (task ? !!s.loadingHistory[task.id] : false))
  const historyIssue = useStore((s) => (task ? s.historyIssue[task.id] : undefined))
  const paging = useStore((s) => task ? s.historyPaging[task.id] : undefined)
  const loadHistoryPage = useStore((s) => s.loadHistoryPage)
  const retryHistory = useStore((s) => s.retryHistory)
  const historyWindow = useStore((s) => s.historyWindow)
  const rightOpen = useStore((s) => s.rightOpen)
  const toggleRight = useStore((s) => s.toggleRight)
  const git = useStore((s) => (task ? s.git[task.cwd] : null))
  const app = useStore((s) => s.app)
  const info = useStore((s) => (task ? s.info[task.id] : undefined))
  const send = useStore((s) => s.sendMessage)
  const interrupt = useStore((s) => s.interrupt)
  const setMode = useStore((s) => s.setMode)
  const setModel = useStore((s) => s.setModel)
  const setEffort = useStore((s) => s.setEffort)
  const loadModels = useStore((s) => s.loadModels)
  const settingsBusy = useStore((s) => task ? s.taskSettingsBusy[task.id] : false)
  const settingsError = useStore((s) => task ? s.taskSettingsError[task.id] : undefined)
  const refresh = useStore((s) => s.refreshTasks)
  const openMemory = useStore((s) => s.openMemory)
  const nPending = useStore((s) => s.perms.filter((p) => p.taskId === task?.id).length)
  const preview = useStore((s) => (task && s.preview?.taskId === task.id ? s.preview : null))
  const findOpen = useStore((s) => s.findOpen)
  const jump = useStore((s) => s.jump)
  const openPreview = useStore((s) => s.openPreview)
  const sessionJump = useStore((s) => s.sessionJump)
  const operation = useStore((s) => task ? s.taskOperation[task.id] : undefined)
  // Provider 的引用变化会穿透 memo，导致每个旧回复重新跑 Markdown 与语法高亮。
  const taskId = task?.id
  const base = task?.cwd
  const mdContext = useMemo(() => ({ base, home: app.home, openFile: (path: string) => openPreview(path, { taskId }) }), [base, app.home, openPreview, taskId])
  const compacting = items.some((x) => x.kind === 'compact' && x.phase === 'running')

  const scroller = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const followSendSeq = useStore((s) => s.followSendSeq)
  const stick = useRef(true)
  const readingMessage = useRef(false)
  const scrollMode = useRef<'following' | 'reading' | 'navigation'>('following')
  const userScrollUntil = useRef(0)
  const userDirection = useRef(0)
  const programTop = useRef<number | null>(null)
  const viewportAnchor = useRef<ReadingPosition | null>(null)
  const [showJump, setShowJump] = useState(false)
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const messageFlash = useRef<{ element: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null)
  const pendingNavigation = useRef<{ taskId: string; id: string; seq?: number; resolve: (receipt: NavigationReceipt | null) => void } | null>(null)
  const [windowState, setWindowState] = useState<{ taskId?: string; endId?: string; boundaryId?: string }>({})
  const pendingAnchor = useRef<ReadingPosition | null>(null)
  const anchorWindow = useRef<{ first?: string; last?: string } | null>(null)
  const endId = windowState.taskId === taskId ? windowState.endId : undefined
  const boundaryId = windowState.taskId === taskId ? windowState.boundaryId : undefined
  const sessionBoundary = useMemo(() => {
    if (sessionJump && sessionJump.taskId === taskId) return sessionJump.sessionId
      ? items.find((item) => item.kind === 'session' && item.sessionId === sessionJump.sessionId)
      : items.findLast((item) => item.kind === 'session')
    return boundaryId ? items.find((item) => item.kind === 'session' && item.id === boundaryId) : undefined
  }, [items, sessionJump, taskId, boundaryId])
  const allUsers = useMemo(() => items.filter((item) => item.kind === 'user'), [items])
  const userMessages: UserMessage[] = useMemo(() => {
    const directory = paging?.users ?? []
    if (!directory.length) return allUsers
    const ids = new Set(directory.map((item) => item.id))
    return [...directory, ...allUsers.filter((item) => !ids.has(item.id))]
  }, [paging?.users, allUsers])
  const visible = useMemo(() => {
    let focusEnd = endId
    let boundaryTurn: number | undefined
    if (jump && jump.taskId === taskId && jump.id) {
      const targetId = jump.id
      const contains = (item: typeof items[number]): boolean => item.id === targetId || ((item.kind === 'text' || item.kind === 'thinking') && item.msgId === targetId) || (item.kind === 'tool' && !!item.children?.some(contains))
        const at = items.findIndex(contains)
      if (at >= 0) {
        const users = items.filter((item) => item.kind === 'user')
        const turn = items.slice(0, at + 1).filter((item) => item.kind === 'user').length - 1
        focusEnd = users[Math.min(users.length - 1, Math.max(0, turn) + PAGE_TURNS - 1)]?.id
      }
    } else if (sessionBoundary) {
      // 分隔线在下一条 user 之前，切窗时属于前一轮；首条 user 之前则属于序言。
      const at = items.indexOf(sessionBoundary)
      boundaryTurn = Math.max(0, items.slice(0, at).filter((item) => item.kind === 'user').length - 1)
      focusEnd = allUsers[Math.min(allUsers.length - 1, boundaryTurn + PAGE_TURNS - 1)]?.id
    }
    // full 只说明数据已完整读取，不是全量挂载许可；先按原条目的完整组切窗。
    // 上翻/定位时保留相邻两页缓冲，让前插后的原阅读锚点仍在窗口里。
    let window = historyWindow(items, focusEnd, focusEnd ? PAGE_TURNS * 2 : PAGE_TURNS)
    // 后方超长执行组可能扩展 end 并把前邻轮推出60轮缓冲；只扩至边界，不能拆组。
    if (boundaryTurn !== undefined && window.start > boundaryTurn) window = historyWindow(items, focusEnd, window.end - boundaryTurn)
    return { ...window, items: window.items.map(renderSnapshot) }
  }, [items, endId, jump, taskId, historyWindow, sessionBoundary, allUsers])
  const sections = useMemo(() => {
    const ranks = new Map((paging?.users ?? []).map((item, i) => [item.id, i]))
    const parts: { items: typeof items; gap?: { count: number; target: string } }[] = []
    let start = 0, previousRank: number | undefined
    let gap: { count: number; target: string } | undefined
    for (let i = 0; i < visible.items.length; i++) {
      const item = visible.items[i]
      if (item.kind !== 'user') continue
      const rank = ranks.get(item.id)
      if (rank !== undefined && previousRank !== undefined && rank > previousRank + 1) {
        parts.push({ items: visible.items.slice(start, i), gap })
        start = i
        gap = { count: rank - previousRank - 1, target: paging!.users[Math.min(rank - 1, previousRank + 30)].id }
      }
      if (rank !== undefined) previousRank = rank
    }
    parts.push({ items: visible.items.slice(start), gap })
    return parts
  }, [visible.items, paging?.users])

  const loadOlder = useCallback(async (manual = false) => {
    const root = scroller.current
    if (!taskId || !root || paging?.loading || loading) return
    if (!manual && (historyIssue || paging?.failed)) return
    if (!visible.start && (paging?.full || !paging?.hasMore || !paging.before)) return
    pendingAnchor.current = readingAnchor(root)
    anchorWindow.current = { first: visible.items[0]?.id, last: visible.items.at(-1)?.id }
    stick.current = false
    readingMessage.current = true
    scrollMode.current = 'reading'
    setShowJump(true)
    if (visible.start > 0) {
      const next = Math.max(PAGE_TURNS * 2, visible.end - PAGE_TURNS)
      setWindowState({ taskId, endId: allUsers[next - 1]?.id })
    } else {
      // 固定窗口下沿；前插后保留当前阅读锚点，而不是跟随 loading 变化贴底。
      setWindowState({ taskId, endId: allUsers[visible.end - 1]?.id })
      await loadHistoryPage(taskId, { before: paging!.before! })
    }
  }, [taskId, paging, loading, historyIssue, visible.items, visible.start, visible.end, allUsers, loadHistoryPage])

  useEffect(() => () => {
    pendingNavigation.current?.resolve(null)
    pendingNavigation.current = null
    if (messageFlash.current) {
      clearTimeout(messageFlash.current.timer)
      messageFlash.current.element.classList.remove('flash')
      messageFlash.current = null
    }
  }, [taskId])

  const navigateMessage = useCallback((id: string): Promise<NavigationReceipt | null> => {
    if (!taskId) return Promise.resolve(null)
    pendingNavigation.current?.resolve(null)
    stick.current = false
    readingMessage.current = true
    scrollMode.current = 'navigation'
    setShowJump(true)
    pendingAnchor.current = null
    return new Promise((resolve) => {
      const navigation = { taskId, id, resolve, seq: undefined as number | undefined }
      pendingNavigation.current = navigation
      void useStore.getState().jumpTo({ taskId, id, q: '', kind: 'u' }).then(() => {
        if (pendingNavigation.current !== navigation) return
        const state = useStore.getState(), target = state.jump
        if (state.activeId === taskId && state.view === 'task' && target?.taskId === taskId && target.id === id) navigation.seq = target.seq
        else { pendingNavigation.current = null; resolve(null) }
      }, () => { if (pendingNavigation.current === navigation) pendingNavigation.current = null; resolve(null) })
    })
  }, [taskId])

  const flashMessage = useCallback((element: HTMLElement) => {
    if (messageFlash.current) {
      clearTimeout(messageFlash.current.timer)
      messageFlash.current.element.classList.remove('flash')
    }
    element.classList.remove('flash')
    void element.offsetWidth
    element.classList.add('flash')
    const timer = setTimeout(() => {
      element.classList.remove('flash')
      if (messageFlash.current?.element === element) messageFlash.current = null
    }, 2000)
    messageFlash.current = { element, timer }
  }, [])

  // 新建任务可能实际使用专属目录；目录改变后不能沿用父项目的能力。
  useEffect(() => { if (task?.cwd) void loadModels(task.cwd) }, [task?.cwd, loadModels])

  // 在这一帧绘制前定位，避免平滑滚动的中间事件再次关掉跟随。
  const followLatest = useCallback(() => {
    stick.current = true
    readingMessage.current = false
    scrollMode.current = 'following'
    userScrollUntil.current = 0
    viewportAnchor.current = null
    setShowJump(false)
    setWindowState({ taskId, endId: undefined })
    pendingAnchor.current = null
    pendingNavigation.current?.resolve(null)
    pendingNavigation.current = null
    const el = scroller.current
    if (el) { el.scrollTop = el.scrollHeight; programTop.current = el.scrollTop }
  }, [taskId])
  const previousSend = useRef(followSendSeq)
  useLayoutEffect(() => {
    const root = scroller.current
    // 普通进入/切回始终从最新开始；只有显式 jump/sessionJump 可以打开历史。
    pendingAnchor.current = null
    anchorWindow.current = null
    viewportAnchor.current = null
    userScrollUntil.current = 0
    stick.current = true
    readingMessage.current = false
    scrollMode.current = 'following'
    setShowJump(false)
    setWindowState({ taskId, endId: undefined })
    if (root) {
      root.scrollTop = root.scrollHeight
      programTop.current = root.scrollTop
    }
  }, [taskId])
  useLayoutEffect(() => {
    if (previousSend.current !== followSendSeq) followLatest()
    previousSend.current = followSendSeq
  }, [followSendSeq, followLatest])
  useLayoutEffect(() => {
    const root = scroller.current
    if (!root) return
    if (pendingAnchor.current) {
      const changed = anchorWindow.current?.first !== visible.items[0]?.id || anchorWindow.current?.last !== visible.items.at(-1)?.id
      // loading 状态改变时不抢回发起请求时的位置；滚轮仍可能继续移动。
      if (changed) {
        restoreAnchor(root, pendingAnchor.current)
        if (taskId) rememberPosition(taskId, { ...readingAnchor(root), follow: false, endId })
      }
      if (changed || (!paging?.loading && !loading)) { pendingAnchor.current = null; anchorWindow.current = null }
    }
    else if (stick.current) root.scrollTop = root.scrollHeight
    else if (viewportAnchor.current) restoreAnchor(root, viewportAnchor.current)
    programTop.current = root.scrollTop
    if (!stick.current) viewportAnchor.current = readingAnchor(root)
  }, [visible.items, paging?.loading, loading, taskId, endId])

  // 图片加载、工具展开、多行输入框收起等也会改变高度。只在跟随时补齐，不打断上翻阅读。
  useLayoutEffect(() => {
    const el = scroller.current
    const content = column.current
    if (!el || !content) return
    const observer = new ResizeObserver(() => {
      if (stick.current && el.scrollHeight - el.clientHeight - el.scrollTop > 0.5) el.scrollTop = el.scrollHeight
      else if (!stick.current && viewportAnchor.current && !pendingAnchor.current) restoreAnchor(el, viewportAnchor.current)
      programTop.current = el.scrollTop
    })
    observer.observe(el)
    observer.observe(content, { box: 'border-box' })
    return () => observer.disconnect()
  }, [taskId])

  useEffect(() => {
    setEditing(false)
  }, [task?.id])

  // 历史搜索跳转：滚动到目标消息并高亮关键词
  useEffect(() => {
    if (!jump || !task || jump.taskId !== task.id || loading || paging?.loading || !items.length) return
    const lastUser = visible.items.findLast((item) => item.kind === 'user')
    setWindowState({ taskId: task.id, endId: lastUser?.id })
    let tries = 0
    let timer: ReturnType<typeof setTimeout>
    const run = () => {
      const state = useStore.getState()
      if (state.activeId !== jump.taskId || state.view !== 'task' || state.jump?.seq !== jump.seq) return
      const root = scroller.current
      if (!root) return
      const el = jump.kind === 'task' ? null : findTarget(root, jump.id, jump.kind, jump.q)
      if (!el) {
        if (jump.kind !== 'task' && tries++ < 8) return void (timer = setTimeout(run, 150))
        if (jump.kind !== 'task') useStore.getState().toast('没在这个会话里找到这条内容，可能已被压缩')
        const navigation = pendingNavigation.current
        if (navigation?.seq === jump.seq) { pendingNavigation.current = null; navigation.resolve(null) }
        useStore.setState({ jump: null })
        return
      }
      stick.current = false
      readingMessage.current = true
      scrollMode.current = 'navigation'
      setShowJump(true)
      if (jump.kind === 'u') root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top - 24
      else el.scrollIntoView({ block: 'center' })
      programTop.current = root.scrollTop
      viewportAnchor.current = readingAnchor(root)
      flashMessage(el)
      setHighlight('dc-hit', collectRanges(el, tokensOf(jump.q), 200))
      setTimeout(() => clearHighlight('dc-hit'), 8000)
      const navigation = pendingNavigation.current
      if (navigation?.taskId === task.id && navigation.id === jump.id && navigation.seq === jump.seq) {
        pendingNavigation.current = null
        navigation.resolve({ taskId: task.id, id: navigation.id, top: root.scrollTop })
      }
      rememberPosition(task.id, { ...readingAnchor(root), follow: false, endId: lastUser?.id })
      useStore.setState({ jump: null })
    }
    timer = setTimeout(run, 80)
    return () => clearTimeout(timer)
  }, [jump, task, loading, paging?.loading, items, visible.items, flashMessage])

  // 合并历史不另开会话页；定位新会话分隔线，老会话仍直接显示在上方。
  useEffect(() => {
    if (!sessionJump || sessionJump.taskId !== task?.id || loading || paging?.loading) return
    let tries = 0
    let timer: ReturnType<typeof setTimeout>
    const run = () => {
      const state = useStore.getState()
      if (state.activeId !== sessionJump.taskId || state.view !== 'task' || state.sessionJump?.seq !== sessionJump.seq) return
      const root = scroller.current
      if (!root) return
      const boundaries = [...root.querySelectorAll<HTMLElement>('[data-session-id]')]
      const el = sessionBoundary ? boundaries.find((x) => x.dataset.tid === sessionBoundary.id)
        : sessionJump.sessionId ? boundaries.find((x) => x.dataset.sessionId === sessionJump.sessionId) : boundaries[boundaries.length - 1]
      // 已在缓存找到的边界必须先挂载，不能把暂时缺失DOM当作成功滚顶并清掉目标。
      if (sessionBoundary && !el) {
        if (tries++ < 8) timer = setTimeout(run, 150)
        return
      }
      pendingAnchor.current = null
      anchorWindow.current = null
      stick.current = false
      readingMessage.current = true
      scrollMode.current = 'navigation'
      setShowJump(true)
      if (el) {
        const lastUser = visible.items.findLast((item) => item.kind === 'user')
        setWindowState({ taskId: sessionJump.taskId, endId: lastUser?.id, boundaryId: sessionBoundary?.id })
        el.scrollIntoView({ block: 'center' })
        flashMessage(el)
      } else {
        root.scrollTop = 0
        if (!sessionJump.sessionId) useStore.getState().toast('本任务尚无会话切换分隔线，已显示完整历史')
      }
      programTop.current = root.scrollTop
      viewportAnchor.current = readingAnchor(root)
      useStore.setState({ sessionJump: null })
    }
    timer = setTimeout(run, 80)
    return () => clearTimeout(timer)
  }, [sessionJump, task?.id, loading, paging?.loading, items, visible.items, sessionBoundary, flashMessage])

  if (!task) return null
  const running = task.state === 'running' || task.state === 'waiting'
  const last = items[items.length - 1]
  const showWorking = task.state === 'running' && !compacting && !(last?.kind === 'text' && last.streaming)
  const sessionId = task.activeSessionId || task.id
  const composerKey = `${task.id}:${sessionId}`

  return (
    <div className="view task-view">
      <div className="task-main">
        <div className="topbar task-topbar drag">
          <div className="top-left">
            {editing ? (
              <input
                autoFocus
                className="title-input"
                value={title}
                aria-label="任务名称"
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => setEditing(false)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setEditing(false)
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    const v = title.trim()
                    setEditing(false)
                    if (v && v !== task.title) void api.tasks.rename(task.id, v).then(refresh)
                  }
                }}
              />
            ) : (
              <h2 className="task-h no-drag" title={task.title} data-tip="双击或按 Enter 重命名任务" role="button" tabIndex={0} onDoubleClick={() => (setTitle(task.title), setEditing(true))} onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  setTitle(task.title)
                  setEditing(true)
                }
              }}>
                {task.title}
              </h2>
            )}
            <span className={cx('state-chip', task.state)} role="status" aria-label={`任务状态：${STATE_LABEL[task.state]}`}>
              {task.state === 'running' && <Spinner size={11} />}
              {STATE_LABEL[task.state]}
            </span>
          </div>
          <div className={cx('top-right task-context', !git && 'no-git')}>
            <button className="chip ghost task-directory" onClick={() => void api.projects.reveal(task.cwd)} aria-label={`打开工作文件夹：${task.cwd}`} title={`工作文件夹：${task.cwd}${task.dirMode === 'worktree' ? '（独立的 Git 副本）' : task.dirMode === 'folder' ? '（这个任务的专属文件夹）' : ''}`} data-tip={`在文件管理器中打开工作文件夹\n${task.cwd}`}>
              {task.dirMode === 'worktree' ? <GitFork size={13} /> : <FolderOpen size={13} />} <span>{baseName(task.cwd)}</span>
            </button>
            <button className="chip ghost task-memory" onClick={() => openMemory(task.id)} aria-label={`记忆：${MEM_SHORT[task.memory ?? 'project']}`} data-tip={`查看、修改或清空 Claude 记忆（${MEM_SHORT[task.memory ?? 'project']}）`}>
              <Brain size={13} /> <span>记忆：{MEM_SHORT[task.memory ?? 'project']}</span>
            </button>
            {git && (
              <span className="chip ghost static task-git no-drag" tabIndex={0} aria-label={`Git 分支：${git.branch}，${git.dirty} 个未提交改动`} title={`Git 分支：${git.branch}\n${git.dirty} 个未提交改动`} data-tip={`Git 分支：${git.branch}\n${git.dirty} 个未提交改动`}>
                <GitBranch size={13} /> <span>{git.branch}</span>
                {git.dirty > 0 && <i className="dirty">{git.dirty}</i>}
              </span>
            )}
            <ActiveSessionTerminal taskId={task.id} />
            <SessionMenu key={task.id} taskId={task.id} />
          </div>
          <button className={cx('icon-btn task-panel-toggle', (rightOpen || !!preview) && 'on')} data-tip={rightOpen || preview ? '收起右侧面板或预览' : '展开右侧面板'} aria-label={rightOpen || preview ? '收起右侧面板或预览' : '展开右侧面板'} aria-expanded={rightOpen || !!preview} aria-controls="task-side-panel" onClick={() => toggleRight()}>
            <PanelRight size={16} />
          </button>
        </div>

        <div className="scroll-wrap">
          {findOpen && <FindBar scroller={scroller} deps={items} />}
          <div
            className="scroller"
            ref={scroller}
            onWheelCapture={(e) => {
              if (!e.deltaY) return
              userScrollUntil.current = performance.now() + 1200
              userDirection.current = Math.sign(e.deltaY)
              if (e.deltaY < 0) {
                stick.current = false
                readingMessage.current = false
                scrollMode.current = 'reading'
                viewportAnchor.current = readingAnchor(e.currentTarget)
                setShowJump(true)
              }
            }}
            onPointerDownCapture={(e) => {
              const root = e.currentTarget
              // 原生滚动条拖动；普通正文/工具点击不是滚动意图。
              if (e.clientX >= root.getBoundingClientRect().right - 16) {
                userScrollUntil.current = performance.now() + 60000
                userDirection.current = 0
                stick.current = false
                readingMessage.current = false
                scrollMode.current = 'reading'
                viewportAnchor.current = readingAnchor(root)
              }
            }}
            onPointerUpCapture={() => { userScrollUntil.current = Math.min(userScrollUntil.current, performance.now() + 1200) }}
            onTouchMoveCapture={(e) => {
              userScrollUntil.current = performance.now() + 1200
              userDirection.current = 0
              stick.current = false
              readingMessage.current = false
              scrollMode.current = 'reading'
              viewportAnchor.current = readingAnchor(e.currentTarget)
            }}
            onKeyDownCapture={(e) => {
              if ((e.target as HTMLElement).closest('input, textarea, [contenteditable="true"]') || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) return
              userScrollUntil.current = performance.now() + 1200
              userDirection.current = ['ArrowUp', 'PageUp', 'Home'].includes(e.key) || (e.key === ' ' && e.shiftKey) ? -1 : 1
              stick.current = false
              readingMessage.current = false
              scrollMode.current = 'reading'
              viewportAnchor.current = readingAnchor(e.currentTarget)
              setShowJump(true)
            }}
            onScroll={(e) => {
              const el = e.currentTarget
              const near = el.scrollHeight - el.scrollTop - el.clientHeight < 3
              const userMoved = performance.now() < userScrollUntil.current && (programTop.current === null || Math.abs(el.scrollTop - programTop.current) > 1)
              if (userMoved) {
                stick.current = near && userDirection.current >= 0 && scrollMode.current !== 'navigation'
                readingMessage.current = false
                scrollMode.current = stick.current ? 'following' : 'reading'
                viewportAnchor.current = stick.current ? null : readingAnchor(el)
                programTop.current = null
              }
              setShowJump(!stick.current || readingMessage.current)
              rememberPosition(task.id, { ...readingAnchor(el), follow: stick.current, endId })
              // 只在旧窗口仍挂载时更新待恢复锚点；前插完成后的 scroll 不能重新捕获。
              if (pendingAnchor.current && anchorWindow.current?.first === visible.items[0]?.id && anchorWindow.current?.last === visible.items.at(-1)?.id) pendingAnchor.current = readingAnchor(el)
              if (userMoved && el.scrollTop < 160 && !stick.current && !pendingAnchor.current) void loadOlder()
            }}
          >
            <div className="column" ref={column}>
              {(visible.start > 0 || (!paging?.full && (paging?.hasMore || paging?.loading))) && (
                <div className="history-page-controls">
                  <button className="btn small" disabled={!!paging?.loading || !!historyIssue || !!paging?.failed} onClick={() => void loadOlder(true)}>{paging?.loading ? '正在载入历史页…' : visible.start > 0 ? '显示较早的已读记录' : '载入更早记录'}</button>
                </div>
              )}
              {loading && (
                <div className="loading-hist">
                  <Spinner size={16} /> 正在载入历史记录…
                </div>
              )}
              {historyIssue && (
                <div className={cx('notice', historyIssue.level)} role="alert">
                  <span>{historyIssue.message}</span>
                  <button className="btn small" disabled={loading || !!paging?.loading} onClick={() => void retryHistory(task.id)}>重试加载历史</button>
                </div>
              )}
              {!loading && !paging?.loading && !historyIssue && items.length === 0 && <div className="panel-empty">这个会话还没有可显示的内容</div>}
              <MdCtx.Provider value={mdContext}>
                {sections.map((section, i) => <div key={i}>
                  {section.gap && <div className="history-page-controls history-page-gap"><span>中间还有 {section.gap.count} 轮未加载</span><button className="btn small" disabled={!!paging?.loading} onClick={() => {
                    pendingAnchor.current = scroller.current ? readingAnchor(scroller.current) : null
                    anchorWindow.current = { first: visible.items[0]?.id, last: visible.items.at(-1)?.id }
                    stick.current = false
                    readingMessage.current = true
                    setShowJump(true)
                    setWindowState({ taskId: task.id, endId: section.gap!.target })
                    void loadHistoryPage(task.id, { target: { id: section.gap!.target, kind: 'u' } })
                  }}>载入中间记录</button></div>}
                  <TimelineList items={section.items} cwd={task.cwd} taskId={task.id} />
                </div>)}
              </MdCtx.Provider>
              {visible.end < visible.total && <div className="history-page-controls"><button className="btn small" onClick={() => {
                pendingAnchor.current = scroller.current ? readingAnchor(scroller.current) : null
                anchorWindow.current = { first: visible.items[0]?.id, last: visible.items.at(-1)?.id }
                setWindowState({ taskId: task.id, endId: allUsers[Math.min(visible.total, visible.end + 30) - 1]?.id })
              }}>显示较新的已读记录（还有 {visible.total - visible.end} 轮）</button></div>}
              {showWorking && visible.end === visible.total && (
                <div className="working">
                  <span className="dots"><i /><i /><i /></span> Claude 正在工作…
                </div>
              )}
              {task.source === 'terminal' && items.length > 0 && !running && <div className="hint-line">这是在终端中创建的会话 · 在下方继续对话会沿用同一份历史</div>}
            </div>
          </div>
          <MessageNavigator key={task.id} taskId={task.id} messages={userMessages} scroller={scroller} onNavigate={navigateMessage} />
        </div>
        {showJump && (
          <button className="jump" data-tip="回到最新消息并跟随回复" onClick={followLatest}>
            <ArrowDown size={14} /> 回到底部
          </button>
        )}

        <div className="dock">
          <div className="column">
            <ServicePills cwd={task.cwd} />
            <PendingCards key={task.id} taskId={task.id} cwd={task.cwd} />
            {task.lostPerm && nPending === 0 && <LostBanner key={task.id} taskId={task.id} lost={task.lostPerm} />}
            <Composer
              key={composerKey}
              draftKey={composerKey}
              taskId={task.id}
              sessionBusy={!!operation || compacting || loading}
              cwd={task.cwd}
              mode={task.permissionMode}
              model={task.model}
              effort={task.effort}
              onEffort={(effort) => void setEffort(effort, task.id)}
              settingsBusy={settingsBusy}
              settingsError={settingsError}
              running={running}
              autoFocus
              onMode={(m) => void setMode(m)}
              onModel={(m) => void setModel(m, task.id)}
              onSend={(text, images, files) => send(text, images, files)}
              onStop={() => void interrupt()}
              placeholder={running ? 'Claude 正在工作，你可以继续补充要求…' : '继续对话…  @ 引用文件，/ 使用命令'}
            />
            <div className="dock-meta">
              <span title={task.cwd}>{homeShort(task.cwd, app.home)}</span>
              {task.workDirFrom && <span title={`整理前这个任务在 ${task.workDirFrom} 里工作，以前做的文件还在那里`}>· 以前的文件在 {baseName(task.workDirFrom)}</span>}
              {info?.model && <span>· {info.model}</span>}
              <span className="sid" title={task.sessionPending ? `当前新会话尚未写入历史：${sessionId}` : `当前会话 ID：${sessionId}（终端可用 claude --resume 恢复）`}>· {sessionId.slice(0, 8)}{task.sessionPending && ' · 待写入'}</span>
            </div>
          </div>
        </div>
      </div>
      {(preview || rightOpen) && <TaskPanel preview={!!preview} taskId={task.id} items={items.map(renderSnapshot)} cwd={task.cwd} />}
    </div>
  )
}
