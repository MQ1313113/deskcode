import { useMemo, useRef, useState } from 'react'
import { Archive, ArchiveRestore, Bell, ChevronDown, ChevronRight, Copy, FolderOpen, History, Pencil, Pin, PinOff, Plus, ScrollText, Search, Settings, SquareTerminal, Trash2, Cpu } from 'lucide-react'
import type { TaskListItem } from '@shared/types'
import { api } from '../api'
import { useStore } from '../store'
import { baseName, copyText, cx, relTime, resumeCommand } from '../utils'
import { ContextMenu, Modal, Spinner } from './ui'
import { VersionChip } from './Update'
import { modKey } from './SearchPalette'

type Filter = 'all' | 'active' | 'todo'

function StatusMark({ t }: { t: TaskListItem }) {
  if (t.state === 'running') return <span className="st running" title="运行中"><Spinner size={12} /></span>
  if (t.state === 'waiting') return <span className="st waiting" title="等待你确认" />
  if (t.state === 'error') return <span className="st error" title="出错" />
  if (t.unread) return <span className="st unread" title="有新结果" />
  return <span className="st none" />
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial)
  return (
    <input
      autoFocus
      className="rename-input"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => onDone(null)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onDone(null)
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) onDone(v.trim())
      }}
    />
  )
}

export function Sidebar() {
  const { tasks, activeId, view, notifs, perms, app } = useStore()
  const openTask = useStore((s) => s.openTask)
  const openNew = useStore((s) => s.openNew)
  const setView = useStore((s) => s.setView)
  const checkEnv = useStore((s) => s.checkEnv)
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [more, setMore] = useState<Record<string, boolean>>({})
  const [showArchived, setShowArchived] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; t: TaskListItem } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [delTask, setDelTask] = useState<TaskListItem | null>(null)
  const refresh = useStore((s) => s.refreshTasks)
  const toast = useStore((s) => s.toast)

  const strongPending = notifs.filter((n) => n.level === 'strong' && !n.handled).length
  const unreadCount = notifs.filter((n) => !n.read).length
  const badge = Math.max(strongPending, 0) || unreadCount

  const { pinned, groups, archived, counts } = useMemo(() => {
    const s = q.trim().toLowerCase()
    const match = (t: TaskListItem) => {
      if (s && !`${t.title} ${t.cwd}`.toLowerCase().includes(s)) return false
      if (filter === 'active') return t.state === 'running' || t.state === 'waiting'
      if (filter === 'todo') return t.state === 'waiting' || t.state === 'error' || t.unread
      return true
    }
    const live = tasks.filter((t) => !t.archived && match(t))
    const pinned = live.filter((t) => t.pinned)
    const rest = live.filter((t) => !t.pinned)
    const map = new Map<string, TaskListItem[]>()
    for (const t of rest) {
      const k = t.cwd || '未知目录'
      if (!map.has(k)) map.set(k, [])
      map.get(k)!.push(t)
    }
    const groups = [...map.entries()].map(([cwd, list]) => ({ cwd, list, latest: Math.max(...list.map((x) => x.updatedAt)) })).sort((a, b) => b.latest - a.latest)
    return {
      pinned,
      groups,
      archived: tasks.filter((t) => t.archived && match(t)),
      counts: { active: tasks.filter((t) => !t.archived && (t.state === 'running' || t.state === 'waiting')).length, todo: tasks.filter((t) => !t.archived && (t.state === 'waiting' || t.state === 'error' || t.unread)).length }
    }
  }, [tasks, q, filter])

  const row = (t: TaskListItem) => {
    const on = view === 'task' && activeId === t.id
    const isRen = renaming === t.id
    return (
      <div
        key={t.id}
        className={cx('task-row', on && 'on', t.state === 'waiting' && 'waiting')}
        onClick={() => !isRen && void openTask(t.id)}
        onContextMenu={(e) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, t }))}
      >
        <StatusMark t={t} />
        {isRen ? (
          <RenameInput
            initial={t.title}
            onDone={(v) => {
              setRenaming(null)
              if (v && v !== t.title) void api.tasks.rename(t.id, v).then(refresh)
            }}
          />
        ) : (
          <span className="task-title">{t.title}</span>
        )}
        {!isRen && (
          <>
            <span className="task-time">{t.state === 'waiting' ? <b className="need">待确认</b> : relTime(t.updatedAt)}</span>
            <span className="task-actions">
              <button className="icon-btn sm" title={t.pinned ? '取消置顶' : '置顶'} onClick={(e) => (e.stopPropagation(), void api.tasks.patch(t.id, { pinned: !t.pinned }).then(refresh))}>
                {t.pinned ? <PinOff size={13} /> : <Pin size={13} />}
              </button>
              <button className="icon-btn sm" title={t.archived ? '取消归档' : '归档'} onClick={(e) => (e.stopPropagation(), void api.tasks.patch(t.id, { archived: !t.archived }).then(refresh))}>
                {t.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
              </button>
            </span>
          </>
        )}
      </div>
    )
  }

  const menuItems = (t: TaskListItem) => [
    { value: 'rename', label: '重命名', icon: <Pencil size={14} />, onClick: () => setRenaming(t.id) },
    { value: 'pin', label: t.pinned ? '取消置顶' : '置顶', icon: t.pinned ? <PinOff size={14} /> : <Pin size={14} />, onClick: () => void api.tasks.patch(t.id, { pinned: !t.pinned }).then(refresh) },
    { value: 'arch', label: t.archived ? '取消归档' : '归档', icon: t.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />, onClick: () => void api.tasks.patch(t.id, { archived: !t.archived }).then(refresh) },
    { value: 'd1', label: '', divider: true },
    { value: 'term', label: '在终端中继续', icon: <SquareTerminal size={14} />, onClick: () => void api.env.openTerminal(resumeCommand(app.platform, t.cwd, t.id)) },
    { value: 'copy', label: '复制终端恢复命令', icon: <Copy size={14} />, onClick: () => (copyText(resumeCommand(app.platform, t.cwd, t.id)), toast('已复制')) },
    { value: 'reveal', label: app.platform === 'darwin' ? '在访达中显示项目' : '在资源管理器中显示项目', icon: <FolderOpen size={14} />, onClick: () => void api.projects.reveal(t.cwd) },
    { value: 'd2', label: '', divider: true },
    { value: 'del', label: '删除任务…', icon: <Trash2 size={14} />, danger: true, onClick: () => setDelTask(t) }
  ]

  // 侧栏宽度拖拽
  const width = useStore((s) => s.settings.sidebarWidth)
  const save = useStore((s) => s.saveSettings)
  const [w, setW] = useState<number | null>(null)
  const drag = useRef(false)
  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    drag.current = true
    const move = (ev: MouseEvent) => drag.current && setW(Math.max(220, Math.min(460, ev.clientX)))
    const up = (ev: MouseEvent) => {
      drag.current = false
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      const nw = Math.max(220, Math.min(460, ev.clientX))
      void save({ sidebarWidth: nw })
      setW(null)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  return (
    <aside className="sidebar" style={{ width: w ?? width }}>
      <div className="sidebar-top drag" />
      <div className="side-section">
        <button className={cx('new-btn', view === 'new' && 'on')} onClick={() => openNew()}>
          <Plus size={16} /> 新任务
        </button>
        <div className="search">
          <Search size={14} />
          <input
            placeholder="搜索任务、对话内容…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') (e.preventDefault(), useStore.getState().openSearch(q.trim()))
              else if (e.key === 'Escape') setQ('')
            }}
          />
          <button className="kbd" title="在全部历史记录中搜索" onClick={() => useStore.getState().openSearch(q.trim())}>{modKey()}K</button>
        </div>
        <div className="filters">
          <button className={cx(filter === 'all' && 'on')} onClick={() => setFilter('all')}>全部</button>
          <button className={cx(filter === 'active' && 'on')} onClick={() => setFilter('active')}>进行中{counts.active > 0 && <i>{counts.active}</i>}</button>
          <button className={cx(filter === 'todo' && 'on')} onClick={() => setFilter('todo')}>待我处理{counts.todo > 0 && <i className="hot">{counts.todo}</i>}</button>
        </div>
      </div>

      <div className="task-scroll">
        {q.trim() && (
          <button className="hist-search" onClick={() => useStore.getState().openSearch(q.trim())}>
            <History size={13} /> 在全部历史中搜索「{q.trim()}」<small>Enter</small>
          </button>
        )}
        {pinned.length > 0 && (
          <div className="group">
            <div className="group-head static"><Pin size={12} /> 置顶</div>
            {pinned.map(row)}
          </div>
        )}
        {groups.map((g) => {
          const isCol = collapsed[g.cwd]
          const lim = more[g.cwd] ? 999 : 8
          return (
            <div className="group" key={g.cwd}>
              <div className="group-head" onClick={() => setCollapsed((c) => ({ ...c, [g.cwd]: !c[g.cwd] }))} title={g.cwd}>
                {isCol ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span className="group-name">{baseName(g.cwd)}</span>
                <span className="group-count">{g.list.length}</span>
                <button className="icon-btn sm group-add" title="在此项目新建任务" onClick={(e) => (e.stopPropagation(), openNew(g.cwd))}>
                  <Plus size={13} />
                </button>
              </div>
              {!isCol && g.list.slice(0, lim).map(row)}
              {!isCol && g.list.length > lim && (
                <button className="more-btn" onClick={() => setMore((m) => ({ ...m, [g.cwd]: true }))}>显示更多（{g.list.length - lim}）</button>
              )}
            </div>
          )
        })}
        {tasks.length === 0 && <div className="side-empty">还没有任务。点「新任务」开始，或在终端里用过的 Claude 会话会自动出现在这里。</div>}
        {tasks.length > 0 && !pinned.length && !groups.length && !archived.length && <div className="side-empty">没有符合条件的任务</div>}
        {archived.length > 0 && (
          <div className="group">
            <div className="group-head" onClick={() => setShowArchived((v) => !v)}>
              {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Archive size={12} /> <span className="group-name">已归档</span>
              <span className="group-count">{archived.length}</span>
            </div>
            {showArchived && archived.map(row)}
          </div>
        )}
      </div>

      <div className="side-foot">
        <button className={cx('foot-btn', view === 'inbox' && 'on')} onClick={() => setView('inbox')} title="站内信">
          <Bell size={16} />
          {badge > 0 && <i className={cx('badge', strongPending > 0 && 'hot')}>{badge > 99 ? '99+' : badge}</i>}
        </button>
        <button className={cx('foot-btn', view === 'oplog' && 'on')} onClick={() => setView('oplog')} title="操作记录">
          <ScrollText size={16} />
        </button>
        <button className="foot-btn" onClick={() => (useStore.setState({ envOpen: true }), void checkEnv())} title="环境检测">
          <Cpu size={16} />
        </button>
        <button className="foot-btn" onClick={() => useStore.getState().openSettings()} title="设置">
          <Settings size={16} />
        </button>
        <span className="foot-spacer" />
        {perms.length > 0 && <span className="foot-hint hot">{perms.length} 项待确认</span>}
        <VersionChip />
      </div>
      <div className="resizer" onMouseDown={startDrag} />

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.t)} onClose={() => setMenu(null)} />}
      {delTask && (
        <Modal
          title="删除任务"
          width={420}
          onClose={() => setDelTask(null)}
          footer={
            <>
              <button className="btn" onClick={() => setDelTask(null)}>取消</button>
              <button className="btn danger solid" onClick={() => { const id = delTask.id; setDelTask(null); void api.tasks.delete(id).then(() => { if (useStore.getState().activeId === id) openNew(); void refresh() }) }}>删除</button>
            </>
          }
        >
          <p>将永久删除「{delTask.title}」的会话记录（<code>~/.claude/projects</code> 下对应的 .jsonl），终端里的 <code>claude --resume</code> 也将无法再恢复它。此操作不可撤销。</p>
        </Modal>
      )}
    </aside>
  )
}
