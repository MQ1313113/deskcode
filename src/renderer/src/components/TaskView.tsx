import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, FolderOpen, GitBranch, ListChecks, PanelRight, ScrollText, SquareTerminal, FilePen } from 'lucide-react'
import { collectFileChanges } from '@shared/timeline'
import { api } from '../api'
import { EMPTY_ITEMS, selectActiveTask, useStore } from '../store'
import { baseName, cx, homeShort, resumeCommand } from '../utils'
import { PendingCards } from './Cards'
import { Composer } from './Composer'
import { RightPanel } from './RightPanel'
import { TimelineList } from './Timeline'
import { Spinner } from './ui'

const STATE_LABEL: Record<string, string> = { idle: '空闲', running: '运行中', waiting: '等待你确认', error: '出错' }

export function TaskView() {
  const task = useStore(selectActiveTask)
  const items = useStore((s) => (task ? (s.timelines[task.id] ?? EMPTY_ITEMS) : EMPTY_ITEMS))
  const loading = useStore((s) => (task ? !!s.loadingHistory[task.id] : false))
  const rightOpen = useStore((s) => s.rightOpen)
  const rightTab = useStore((s) => s.rightTab)
  const toggleRight = useStore((s) => s.toggleRight)
  const git = useStore((s) => (task ? s.git[task.cwd] : null))
  const app = useStore((s) => s.app)
  const info = useStore((s) => (task ? s.info[task.id] : undefined))
  const send = useStore((s) => s.sendMessage)
  const interrupt = useStore((s) => s.interrupt)
  const setMode = useStore((s) => s.setMode)
  const setModel = useStore((s) => s.setModel)
  const refresh = useStore((s) => s.refreshTasks)
  const nPending = useStore((s) => s.perms.filter((p) => p.taskId === task?.id).length)

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')

  // 切换任务：回到底部
  useLayoutEffect(() => {
    stick.current = true
    setShowJump(false)
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [task?.id, loading])

  // 内容更新：若用户停留在底部则跟随
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [items, nPending])

  useEffect(() => {
    setEditing(false)
  }, [task?.id])

  if (!task) return null
  const nChanges = collectFileChanges(items).length
  const running = task.state === 'running' || task.state === 'waiting'
  const last = items[items.length - 1]
  const showWorking = task.state === 'running' && !(last?.kind === 'text' && last.streaming)

  return (
    <div className="view task-view">
      <div className="task-main">
        <div className="topbar drag">
          <div className="top-left">
            {editing ? (
              <input
                autoFocus
                className="title-input"
                value={title}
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
              <h2 className="task-h" title="双击重命名" onDoubleClick={() => (setTitle(task.title), setEditing(true))}>
                {task.title}
              </h2>
            )}
            <span className={cx('state-chip', task.state)}>
              {task.state === 'running' && <Spinner size={11} />}
              {STATE_LABEL[task.state]}
            </span>
          </div>
          <div className="top-right">
            <button className="chip ghost" onClick={() => void api.projects.reveal(task.cwd)} title={task.cwd}>
              <FolderOpen size={13} /> {baseName(task.cwd)}
            </button>
            {git && (
              <span className="chip ghost static" title={`${git.dirty} 个未提交改动`}>
                <GitBranch size={13} /> {git.branch}
                {git.dirty > 0 && <i className="dirty">{git.dirty}</i>}
              </span>
            )}
            <button className="icon-btn" title="在终端中继续这个会话" onClick={() => void api.env.openTerminal(resumeCommand(app.platform, task.cwd, task.id))}>
              <SquareTerminal size={16} />
            </button>
            <button className={cx('icon-btn', rightOpen && rightTab === 'changes' && 'on')} title="改动" onClick={() => toggleRight('changes')}>
              <FilePen size={16} />
              {nChanges > 0 && <i className="mini-badge">{nChanges}</i>}
            </button>
            <button className="icon-btn" title="进度" onClick={() => toggleRight('plan')}>
              <ListChecks size={16} />
            </button>
            <button className="icon-btn" title="操作记录" onClick={() => toggleRight('activity')}>
              <ScrollText size={16} />
            </button>
            <button className={cx('icon-btn', rightOpen && 'on')} title="侧栏" onClick={() => toggleRight()}>
              <PanelRight size={16} />
            </button>
          </div>
        </div>

        <div
          className="scroller"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90
            stick.current = near
            setShowJump(!near)
          }}
        >
          <div className="column">
            {loading && (
              <div className="loading-hist">
                <Spinner size={16} /> 正在载入历史记录…
              </div>
            )}
            {!loading && items.length === 0 && <div className="panel-empty">这个会话还没有可显示的内容</div>}
            <TimelineList items={items} cwd={task.cwd} />
            {showWorking && (
              <div className="working">
                <span className="dots"><i /><i /><i /></span> Claude 正在工作…
              </div>
            )}
            {task.source === 'terminal' && items.length > 0 && !running && <div className="hint-line">这是在终端中创建的会话 · 在下方继续对话会沿用同一份历史</div>}
          </div>
        </div>
        {showJump && (
          <button className="jump" onClick={() => { const el = scroller.current; if (el) { el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); stick.current = true } }}>
            <ArrowDown size={14} /> 回到底部
          </button>
        )}

        <div className="dock">
          <div className="column">
            <PendingCards key={task.id} taskId={task.id} cwd={task.cwd} />
            <Composer
              draftKey={task.id}
              cwd={task.cwd}
              mode={task.permissionMode}
              model={task.model}
              running={running}
              autoFocus
              onMode={(m) => void setMode(m)}
              onModel={(m) => void setModel(m)}
              onSend={(text, images) => void send(text, images)}
              onStop={() => void interrupt()}
              placeholder={running ? 'Claude 正在工作，你可以继续补充要求…' : '继续对话…  @ 引用文件，/ 使用命令'}
            />
            <div className="dock-meta">
              <span title={task.cwd}>{homeShort(task.cwd, app.home)}</span>
              {info?.model && <span>· {info.model}</span>}
              <span className="sid" title="会话 ID（终端可用 claude --resume 恢复）">· {task.id.slice(0, 8)}</span>
            </div>
          </div>
        </div>
      </div>
      {rightOpen && <RightPanel taskId={task.id} items={items} cwd={task.cwd} />}
    </div>
  )
}
