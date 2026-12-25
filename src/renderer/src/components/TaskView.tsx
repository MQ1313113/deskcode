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
import { MessageNavigator, type UserMessage } from './MessageNavigator'

// 面板只读取工具与会话分隔线；文字和思考增量不应反复计算历史文件差异。
const TaskPanel = memo(function TaskPanel({ preview, ...props }: { preview: boolean } & Parameters<typeof RightPanel>[0]) {
  return preview ? <PreviewPane {...props} /> : <RightPanel {...props} />
}, (a, b) => {
  if (a.preview !== b.preview || a.taskId !== b.taskId || a.cwd !== b.cwd || a.items.length !== b.items.length) return false
  return a.items.every((it, i) => it === b.items[i] || (it.kind !== 'tool' && it.kind !== 'session' && b.items[i].kind === it.kind))
})

const STATE_LABEL: Record<string, string> = { idle: '空闲', running: '运行中', waiting: '等待你确认', error: '出错' }

/** 搜索跳转：按消息 id 找，找不到再按文字找 */
function findTarget(root: HTMLElement, id: string | undefined, kind: string, q: string): HTMLElement | null {
  if (id) {
    const esc = CSS.escape(id)
    const el = root.querySelector<HTMLElement>(`[data-tid="${esc}"]`) ?? (id.includes(':') ? null : root.querySelector<HTMLElement>(`[data-tid^="${esc}:"]`))
    if (el) return el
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
  const items = useStore((s) => (task ? (s.timelines[task.id] ?? EMPTY_ITEMS) : EMPTY_ITEMS))
  const loading = useStore((s) => (task ? !!s.loadingHistory[task.id] : false))
  const historyIssue = useStore((s) => (task ? s.historyIssue[task.id] : undefined))
  const reloadHistory = useStore((s) => s.reloadHistory)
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
  const [showJump, setShowJump] = useState(false)
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const messageFlash = useRef<{ element: HTMLElement; timer: ReturnType<typeof setTimeout> } | null>(null)
  const userMessages = useMemo(() => items.filter((item): item is UserMessage => item.kind === 'user'), [items])

  useEffect(() => () => {
    if (messageFlash.current) {
      clearTimeout(messageFlash.current.timer)
      messageFlash.current.element.classList.remove('flash')
      messageFlash.current = null
    }
  }, [taskId])

  const navigateMessage = useCallback((id: string) => {
    const root = scroller.current
    const element = root?.querySelector<HTMLElement>(`.msg-user[data-tid="${CSS.escape(id)}"]`)
    if (!root || !element) {
      useStore.getState().toast('这条消息尚未载入，请等待历史记录加载完成')
      return
    }
    // 以消息身份定位，不按正文猜；长消息对齐顶部，回溯期间停止跟随流式回复。
    stick.current = false
    readingMessage.current = true
    setShowJump(true)
    root.scrollTop += element.getBoundingClientRect().top - root.getBoundingClientRect().top - 24
    if (messageFlash.current) {
      clearTimeout(messageFlash.current.timer)
      messageFlash.current.element.classList.remove('flash')
    }
    element.classList.remove('flash')
    void element.offsetWidth
    element.classList.add('flash')
    messageFlash.current = { element, timer: setTimeout(() => {
      element.classList.remove('flash')
      messageFlash.current = null
    }, 2000) }
  }, [])

  // 新建任务可能实际使用专属目录；目录改变后不能沿用父项目的能力。
  useEffect(() => { if (task?.cwd) void loadModels(task.cwd) }, [task?.cwd, loadModels])

  // 在这一帧绘制前定位，避免平滑滚动的中间事件再次关掉跟随。
  const followLatest = useCallback(() => {
    stick.current = true
    readingMessage.current = false
    setShowJump(false)
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])
  useLayoutEffect(followLatest, [followLatest, taskId, loading, followSendSeq])

  // 图片加载、工具展开、多行输入框收起等也会改变高度。只在跟随时补齐，不打断上翻阅读。
  useLayoutEffect(() => {
    const el = scroller.current
    const content = column.current
    if (!el || !content) return
    const observer = new ResizeObserver(() => {
      if (stick.current && el.scrollHeight - el.clientHeight - el.scrollTop > 0.5) el.scrollTop = el.scrollHeight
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
    if (!jump || !task || jump.taskId !== task.id || loading || !items.length) return
    let tries = 0
    let timer: ReturnType<typeof setTimeout>
    const run = () => {
      const root = scroller.current
      if (!root) return
      const el = jump.kind === 'task' ? null : findTarget(root, jump.id, jump.kind, jump.q)
      if (!el) {
        if (jump.kind !== 'task' && tries++ < 8) return void (timer = setTimeout(run, 150))
        if (jump.kind !== 'task') useStore.getState().toast('没在这个会话里找到这条内容，可能已被压缩')
        useStore.setState({ jump: null })
        return
      }
      stick.current = false
      setShowJump(true)
      el.scrollIntoView({ block: 'center' })
      el.classList.remove('flash')
      void el.offsetWidth
      el.classList.add('flash')
      setHighlight('dc-hit', collectRanges(el, tokensOf(jump.q), 200))
      setTimeout(() => el.classList.remove('flash'), 2000)
      setTimeout(() => clearHighlight('dc-hit'), 8000)
      useStore.setState({ jump: null })
    }
    timer = setTimeout(run, 80)
    return () => clearTimeout(timer)
  }, [jump, task, loading, items])

  // 合并历史不另开会话页；定位新会话分隔线，老会话仍直接显示在上方。
  useEffect(() => {
    if (!sessionJump || sessionJump.taskId !== task?.id || loading) return
    const timer = setTimeout(() => {
      const root = scroller.current
      if (!root) return
      const boundaries = [...root.querySelectorAll<HTMLElement>('[data-session-id]')]
      const el = sessionJump.sessionId ? boundaries.find((x) => x.dataset.sessionId === sessionJump.sessionId) : boundaries[boundaries.length - 1]
      stick.current = false
      setShowJump(true)
      if (el) {
        el.scrollIntoView({ block: 'center' })
        el.classList.add('flash')
        setTimeout(() => el.classList.remove('flash'), 2000)
      } else {
        root.scrollTop = 0
        if (!sessionJump.sessionId) useStore.getState().toast('本任务尚无会话切换分隔线，已显示完整历史')
      }
      useStore.setState({ sessionJump: null })
    }, 80)
    return () => clearTimeout(timer)
  }, [sessionJump, task?.id, loading, items])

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
            onScroll={(e) => {
              const el = e.currentTarget
              const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90
              stick.current = near && !readingMessage.current
              setShowJump(!near || readingMessage.current)
            }}
          >
            <div className="column" ref={column}>
              {loading && (
                <div className="loading-hist">
                  <Spinner size={16} /> 正在载入历史记录…
                </div>
              )}
              {historyIssue && (
                <div className={cx('notice', historyIssue.level)} role="alert">
                  <span>{historyIssue.message}</span>
                  <button className="btn small" disabled={loading} onClick={() => void reloadHistory(task.id)}>重试加载历史</button>
                </div>
              )}
              {!loading && !historyIssue && items.length === 0 && <div className="panel-empty">这个会话还没有可显示的内容</div>}
              <MdCtx.Provider value={mdContext}>
                <TimelineList items={items} cwd={task.cwd} taskId={task.id} />
              </MdCtx.Provider>
              {showWorking && (
                <div className="working">
                  <span className="dots"><i /><i /><i /></span> Claude 正在工作…
                </div>
              )}
              {task.source === 'terminal' && items.length > 0 && !running && <div className="hint-line">这是在终端中创建的会话 · 在下方继续对话会沿用同一份历史</div>}
            </div>
          </div>
          {!loading && <MessageNavigator key={task.id} messages={userMessages} scroller={scroller} onNavigate={navigateMessage} />}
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
      {(preview || rightOpen) && <TaskPanel preview={!!preview} taskId={task.id} items={items} cwd={task.cwd} />}
    </div>
  )
}
