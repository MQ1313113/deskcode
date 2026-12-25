import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Archive, ArchiveRestore, Bell, ChevronDown, ChevronRight, Copy, FileText, Folder, FolderInput, FolderMinus, FolderOpen, FolderOutput, FolderPlus, FolderSearch, FolderTree, History, MoreHorizontal, Pencil, Pin, PinOff, Plus, ScrollText, Search, Settings, SlidersHorizontal, SquareTerminal, Trash2, Cpu, X } from 'lucide-react'
import type { TaskListItem } from '@shared/types'
import { projectKey } from '@shared/services'
import { createRunningSelector, serviceHint, sidebarActivity } from '../sidebarActivity'
import { api } from '../api'
import { useStore } from '../store'
import { baseName, cdCommand, copyText, cx, homeShort, relTime, resumeCommand } from '../utils'
import { ContextMenu, Modal, Spinner, type CtxItem } from './ui'
import { VersionChip } from './Update'
import { modKey } from './SearchPalette'
import { OrganizeBanner } from './TaskSetup'
import { sessionMenuItems } from './SessionControls'

type Filter = 'all' | 'active' | 'todo'
/** 拖动任务时 dataTransfer 里的类型（和拖入文件区分开） */
const DND_TASK = 'application/x-deskcode-task'
/** 拖动项目（调整顺序） */
const DND_PROJ = 'application/x-deskcode-project'

function ServiceDot({ hint }: { hint?: string }) {
  return hint ? <span className="sidebar-service-dot" data-tip={hint} aria-hidden="true" /> : null
}

function StatusMark({ t }: { t: TaskListItem }) {
  if (t.state === 'running') return <span className="st running" title="运行中" aria-label="任务运行中"><Spinner size={12} /></span>
  if (t.state === 'waiting') return <span className="st waiting" title="等待你确认" aria-label="任务等待你确认" />
  if (t.state === 'error') return <span className="st error" title="出错" aria-label="任务出错" />
  if (t.unread) return <span className="st unread" title="有新结果" aria-label="任务有未读结果" />
  return <span className="st none" />
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial)
  return (
    <input
      autoFocus
      className="rename-input"
      value={v}
      aria-label="修改显示名称"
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

/** 项目说明：编辑项目文件夹里的 CLAUDE.md */
function ProjectNote({ cwd, name, onClose }: { cwd: string; name: string; onClose: () => void }) {
  const toast = useStore((s) => s.toast)
  const home = useStore((s) => s.app.home)
  const [st, setSt] = useState<{ loading: boolean; exists?: boolean; file?: string; error?: string }>({ loading: true })
  const [text, setText] = useState('')
  const [orig, setOrig] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    void api.projects.readNote(cwd).then((r) => {
      setSt({ loading: false, exists: r.exists, file: r.file, error: r.ok ? undefined : r.error })
      setText(r.text ?? '')
      setOrig(r.text ?? '')
    })
  }, [cwd])
  const save = async () => {
    setSaving(true)
    const r = await api.projects.writeNote(cwd, text)
    setSaving(false)
    if (!r.ok) return setSt((s) => ({ ...s, error: r.error || '保存失败' }))
    onClose()
    toast(`已保存「${name}」的项目说明，项目里的任务从下一条消息起按新的说明执行`)
  }
  const blocked = st.loading || (!!st.error && st.exists !== false && !text && !orig)
  return (
    <Modal
      title={`项目说明 · ${name}`}
      width={640}
      onClose={onClose}
      className="note-modal"
      footer={
        <>
          {st.file && <span className="note-file" title={st.file}>{homeShort(st.file, home)}{st.exists === false && '（保存后新建）'}</span>}
          {st.exists && (
            <button className="btn" onClick={() => void api.projects.open(st.file!)}>
              <FolderOpen size={14} /> 用其他应用打开
            </button>
          )}
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary solid" disabled={blocked || saving || text === orig} onClick={() => void save()}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      <p className="muted note-tip">
        写给 Claude 的长期说明：项目背景、约定、常用命令、注意事项等。保存在项目文件夹的 <code>CLAUDE.md</code> 里。这个项目里的任务（包括从别的项目移进来的）从下一条消息起按它执行，在终端里用 <code>claude</code> 也会读取。
      </p>
      {st.error && <div className="note-err"><AlertTriangle size={13} /> {st.error}</div>}
      <textarea
        className="note-edit"
        autoFocus
        aria-label="项目说明内容"
        spellCheck={false}
        disabled={st.loading}
        value={text}
        placeholder={st.loading ? '读取中…' : '例如：\n- 这是一个 React + TypeScript 项目，用 pnpm 管理依赖\n- 回答和代码注释都用中文\n- 改完代码后运行 pnpm test'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 's') (e.preventDefault(), !blocked && text !== orig && void save())
        }}
      />
    </Modal>
  )
}

export function Sidebar() {
  const tasks = useStore((s) => s.tasks)
  const running = useStore(useMemo(createRunningSelector, []))
  const { byTask, byProject, executing } = useMemo(() => sidebarActivity(tasks, running), [tasks, running])
  const activeId = useStore((s) => s.activeId)
  const view = useStore((s) => s.view)
  const notifs = useStore((s) => s.notifs)
  const perms = useStore((s) => s.perms)
  const app = useStore((s) => s.app)
  const proj = useStore((s) => s.proj)
  const draftCwd = useStore((s) => s.draft.cwd)
  const operations = useStore((s) => s.taskOperation)
  const openTask = useStore((s) => s.openTask)
  const openNew = useStore((s) => s.openNew)
  const setView = useStore((s) => s.setView)
  const checkEnv = useStore((s) => s.checkEnv)
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  // 普通视图只记住本次打开后手动展开的项目；刷新任务不会改变它们，新出现的项目也默认收起。
  const [openedProjects, setOpenedProjects] = useState<Set<string>>(() => new Set())
  const [closedResults, setClosedResults] = useState<Set<string>>(() => new Set())
  const filtering = filter !== 'all' || q.trim() !== ''
  const isProjectOpen = (cwd: string) => filtering ? !closedResults.has(cwd) : openedProjects.has(cwd)
  const changeProjectOpen = (cwd: string, action: 'toggle' | 'open') => {
    // 查找结果默认展开，手动收起仅影响当前结果，不污染返回「全部」后的项目列表。
    const update = filtering ? setClosedResults : setOpenedProjects
    update((prev) => {
      const include = action === 'toggle' ? !prev.has(cwd) : !filtering
      if (prev.has(cwd) === include) return prev
      const next = new Set(prev)
      if (include) next.add(cwd)
      else next.delete(cwd)
      return next
    })
  }
  const changeQuery = (next: string) => {
    if (next.trim().toLowerCase() !== q.trim().toLowerCase()) setClosedResults(new Set())
    setQ(next)
  }
  const changeFilter = (next: Filter) => {
    if (next !== filter) setClosedResults(new Set())
    setFilter(next)
  }
  const [more, setMore] = useState<Record<string, boolean>>({})
  const [showArchived, setShowArchived] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; ts: TaskListItem[]; move?: boolean } | null>(null)
  // 仅在右键菜单打开时跟踪该任务的可操作状态。
  const selectedId = menu?.ts[0]?.id
  useStore((s) => selectedId ? s.loadingHistory[selectedId] : false)
  useStore((s) => selectedId ? s.taskSettingsBusy[selectedId] : false)
  useStore((s) => selectedId ? s.timelines[selectedId]?.some((x) => x.kind === 'compact' && x.phase === 'running') : false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [delTasks, setDelTasks] = useState<TaskListItem[] | null>(null)
  const [pmenu, setPmenu] = useState<{ x: number; y: number; cwd: string } | null>(null)
  const [renamingProj, setRenamingProj] = useState<string | null>(null)
  const [rmProj, setRmProj] = useState<string | null>(null)
  const [noteFor, setNoteFor] = useState<string | null>(null)
  const [archAll, setArchAll] = useState<string | null>(null)
  const openProjectDialog = useStore((s) => s.openProjectDialog)
  const projName = (cwd: string) => proj.names[cwd] || baseName(cwd)
  const refresh = useStore((s) => s.refreshTasks)
  const toast = useStore((s) => s.toast)
  const moveTasksTo = useStore((s) => s.moveTasks)
  const relocate = useStore((s) => s.relocateProject)
  const [dropOn, setDropOn] = useState<string | null>(null)
  const [pdrop, setPdrop] = useState<{ cwd: string; after: boolean } | null>(null)
  const dragging = useRef<TaskListItem[] | null>(null)
  const pdrag = useRef<string | null>(null)
  // 多选：⌘ / Ctrl 点选，Shift 选一段
  const [sel, setSel] = useState<string[]>([])
  const anchor = useRef<string | null>(null)
  // 用户主动清空过选择（Esc / × / 批量操作完成）：之后再 ⌘ 点选就不再自动带上正在看的任务，直到换了任务
  const noAuto = useRef(false)
  useEffect(() => {
    noAuto.current = false
  }, [activeId])
  const clearSel = () => {
    noAuto.current = true
    setSel([])
  }
  // 在分组内的子元素之间移动也会触发 dragleave：稍等一下，期间又收到 dragover 就不取消高亮
  const leaveTimer = useRef<number | undefined>(undefined)
  const isMissing = (cwd: string) => proj.missing.includes(cwd) || proj.mine.some((p) => p.path === cwd && p.exists === false)
  const pinnedProj = useMemo(() => new Set(proj.pinned), [proj.pinned])
  const organize = useStore((s) => s.organize)
  const organizePlan = useMemo(() => new Set((organize?.projects ?? []).map((p) => p.path)), [organize])
  // 上一次整理涉及的项目：之后想撤销，还能从项目菜单里找到
  const organizeLast = useMemo(() => new Set((organize?.last?.tasks ?? []).map((t) => t.project)), [organize])

  // 任务列表变了：去掉已经不在的选中项
  useEffect(() => {
    setSel((s) => (s.length && s.some((id) => !tasks.some((t) => t.id === id)) ? s.filter((id) => tasks.some((t) => t.id === id)) : s))
  }, [tasks])
  useEffect(() => {
    if (!sel.length) return
    const k = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.modal-mask, .pop.ctx') && clearSel()
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [sel.length])
  const selTasks = useMemo(() => tasks.filter((t) => sel.includes(t.id)), [tasks, sel])

  /** 放进另一个项目分组：只改它显示在哪个项目下，任务仍在原来的文件夹里运行 */
  const moveTo = async (ts: TaskListItem[], group: string) => {
    const list = ts.filter((t) => t.group !== group)
    if (!list.length) return
    changeProjectOpen(group, 'open')
    const n = await moveTasksTo(list.map((t) => t.id), group)
    if (!n) return
    clearSel()
    if (list.length > 1) {
      const back = list.every((t) => t.home === group)
      return toast(back ? `已把 ${n} 个任务放回「${projName(group)}」` : `已把 ${n} 个任务移到「${projName(group)}」，它们仍在各自的文件夹里运行`)
    }
    const t = list[0]
    const where = t.pinned ? '（它是置顶任务，仍显示在「置顶」里）' : t.archived ? '（仍在「已归档」里）' : ''
    if (group === t.home) toast(`已放回「${projName(group)}」${where}`)
    else if (isMissing(t.cwd)) toast(`已移到「${projName(group)}」。原文件夹「${baseName(t.cwd)}」已不在，下次发消息时会在项目文件夹里继续对话${where}`)
    else toast(`已移到「${projName(group)}」，仍在「${baseName(t.cwd)}」文件夹里运行；从下一条消息起可以用项目的说明和文件${where}`)
  }
  /** 移出项目：各自回到原来所在的分组 */
  const moveOut = async (ts: TaskListItem[]) => {
    const homes = new Map<string, TaskListItem[]>()
    for (const t of ts) if (t.project) homes.set(t.home, [...(homes.get(t.home) ?? []), t])
    if (homes.size === 1) return moveTo([...homes.values()][0], [...homes.keys()][0])
    let n = 0
    for (const [home, list] of homes) n += await moveTasksTo(list.map((t) => t.id), home)
    if (n) (clearSel(), toast(`已把 ${n} 个任务放回原来的项目`))
  }
  const patchMany = (ts: TaskListItem[], p: { pinned?: boolean; archived?: boolean }) => {
    clearSel()
    void api.tasks.patch(ts.map((t) => t.id), p).then(refresh)
    if (ts.length > 1) toast(`已${p.archived === true ? '归档' : p.archived === false ? '取消归档' : p.pinned ? '置顶' : '取消置顶'} ${ts.length} 个任务`)
  }

  const empty = !tasks.some((t) => !proj.hidden.includes(t.group)) && !proj.mine.some((p) => !proj.hidden.includes(p.path))
  const strongPending = notifs.filter((n) => n.level === 'strong' && !n.handled).length
  const unreadCount = notifs.filter((n) => !n.read).length
  const badge = Math.max(strongPending, 0) || unreadCount

  // 侧栏里全部项目（不受搜索 / 筛选影响）的顺序：置顶的在前；拖动排过的按你的顺序；没排过的（新建的 / 新出现的）排最前，按最近使用
  const projOrder = useMemo(() => {
    const hidden = new Set(proj.hidden)
    const at = new Map<string, number>()
    for (const p of proj.mine) if (!hidden.has(p.path)) at.set(p.path, Math.max(at.get(p.path) ?? 0, p.lastUsed))
    for (const t of tasks) {
      const k = t.group || t.cwd
      if (k && !hidden.has(k)) at.set(k, Math.max(at.get(k) ?? 0, t.updatedAt))
    }
    const idx = new Map(proj.order.map((p, i) => [p, i]))
    return [...at.keys()].sort((a, b) => {
      const pa = pinnedProj.has(a)
      if (pa !== pinnedProj.has(b)) return pa ? -1 : 1
      const ia = idx.get(a)
      const ib = idx.get(b)
      if (ia === undefined || ib === undefined) return ia === ib ? at.get(b)! - at.get(a)! : ia === undefined ? -1 : 1
      return ia - ib
    })
  }, [tasks, proj, pinnedProj])

  const { pinned, groups, archived, counts } = useMemo(() => {
    const s = q.trim().toLowerCase()
    const active = (t: TaskListItem) => t.state === 'running' || t.state === 'waiting' || byTask.has(t.id)
    const match = (t: TaskListItem) => {
      if (s && !`${t.title} ${t.cwd} ${projName(t.group)}`.toLowerCase().includes(s)) return false
      if (filter === 'active') return active(t)
      if (filter === 'todo') return t.state === 'waiting' || t.state === 'error' || t.unread
      return true
    }
    // 从列表中移除的项目：它的任务也不在侧栏显示（重新添加即可恢复）
    const hidden = new Set(proj.hidden)
    const visible = tasks.filter((t) => !hidden.has(t.group))
    const live = visible.filter((t) => !t.archived && match(t))
    const pinned = live.filter((t) => t.pinned)
    const rest = live.filter((t) => !t.pinned)
    const map = new Map<string, TaskListItem[]>()
    for (const t of rest) {
      // 按所属项目分组：拖到别的项目里的任务跟着项目走，子文件夹里的任务归到上级项目，其余按它所在的文件夹
      const k = t.group || t.cwd || '未知目录'
      if (!map.has(k)) map.set(k, [])
      map.get(k)!.push(t)
    }
    const groups = [...map.entries()].map(([cwd, list]) => ({ cwd, list, missing: isMissing(cwd) }))
    // 新建 / 添加的项目即使还没有任务也显示
    if (filter === 'all') {
      for (const p of proj.mine) {
        if (map.has(p.path) || hidden.has(p.path)) continue
        if (s && !`${p.name} ${p.path}`.toLowerCase().includes(s)) continue
        groups.push({ cwd: p.path, list: [], missing: isMissing(p.path) })
      }
    }
    const rank = new Map(projOrder.map((k, i) => [k, i]))
    groups.sort((a, b) => (rank.get(a.cwd) ?? -1) - (rank.get(b.cwd) ?? -1))
    return {
      pinned,
      groups,
      archived: visible.filter((t) => t.archived && match(t)),
      counts: { active: visible.filter((t) => !t.archived && active(t)).length, todo: visible.filter((t) => !t.archived && (t.state === 'waiting' || t.state === 'error' || t.unread)).length }
    }
  }, [tasks, q, filter, proj, projOrder, byTask])

  // 侧栏里看得见的任务（按显示顺序）：Shift 选一段时用
  const shown: string[] = []
  for (const t of pinned) shown.push(t.id)
  for (const g of groups) if (isProjectOpen(g.cwd)) for (const t of g.list.slice(0, more[g.cwd] ? 999 : 8)) shown.push(t.id)
  if (showArchived) for (const t of archived) shown.push(t.id)

  const clickRow = (e: React.MouseEvent | React.KeyboardEvent, t: TaskListItem) => {
    if (e.metaKey || e.ctrlKey) {
      // 第一次 ⌘ 点选时，把正在看的任务也算进来，和访达 / 资源管理器的习惯一致
      const auto = !noAuto.current && activeId && activeId !== t.id && view === 'task' && shown.includes(activeId)
      const base = sel.length ? sel : auto ? [activeId] : []
      setSel(base.includes(t.id) ? base.filter((x) => x !== t.id) : [...base, t.id])
      anchor.current = t.id
      return
    }
    if (e.shiftKey) {
      const from = anchor.current && shown.includes(anchor.current) ? anchor.current : activeId && shown.includes(activeId) ? activeId : t.id
      const a = shown.indexOf(from)
      const b = shown.indexOf(t.id)
      if (a >= 0 && b >= 0) {
        setSel(shown.slice(Math.min(a, b), Math.max(a, b) + 1))
        anchor.current = from
        return
      }
    }
    setSel([])
    noAuto.current = false
    anchor.current = t.id
    void openTask(t.id)
  }

  const row = (t: TaskListItem) => {
    const on = view === 'task' && activeId === t.id
    const isRen = renaming === t.id
    const hint = serviceHint(byTask.get(t.id))
    const isSel = sel.includes(t.id)
    const gone = isMissing(t.cwd)
    const sub = !t.project && t.home !== t.cwd && t.cwd.length > t.home.length ? t.cwd.slice(t.home.length).replace(/^[\\/]+/, '') : ''
    return (
      <div
        key={t.id}
        className={cx('task-row', on && 'on', isSel && 'sel', t.state === 'waiting' && 'waiting')}
        role="button"
        tabIndex={isRen ? -1 : 0}
        aria-label={`任务：${t.title}`}
        aria-description={hint}
        aria-current={on ? 'page' : undefined}
        draggable={!isRen}
        onMouseDown={(e) => e.shiftKey && e.preventDefault()}
        onDragStart={(e) => {
          // 拖动选中的任务之一：选中的一起移动
          const list = isSel && selTasks.length > 1 ? selTasks : [t]
          dragging.current = list
          e.dataTransfer.setData(DND_TASK, list.map((x) => x.id).join(','))
          e.dataTransfer.effectAllowed = 'move'
          if (list.length > 1) {
            const ghost = document.createElement('div')
            ghost.className = 'drag-ghost'
            ghost.textContent = `${list.length} 个任务`
            document.body.appendChild(ghost)
            e.dataTransfer.setDragImage(ghost, 12, 12)
            setTimeout(() => ghost.remove(), 0)
          }
        }}
        onDragEnd={() => {
          dragging.current = null
          window.clearTimeout(leaveTimer.current)
          setDropOn(null)
        }}
        onClick={(e) => !isRen && clickRow(e, t)}
        onKeyDown={(e) => {
          if (isRen || e.target !== e.currentTarget || e.nativeEvent.isComposing) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            clickRow(e, t)
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          if (isSel && selTasks.length > 1) return setMenu({ x: e.clientX, y: e.clientY, ts: selTasks })
          if (sel.length) clearSel()
          setMenu({ x: e.clientX, y: e.clientY, ts: [t] })
        }}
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
        <ServiceDot hint={hint} />
        {!isRen && gone && t.project && (
          <span className="task-dir warn" aria-label="原工作文件夹已不在，下次在所属项目文件夹继续" title={`原文件夹「${baseName(t.cwd)}」已不在。下次发消息时，会在「${projName(t.group)}」的项目文件夹里继续对话\n${homeShort(t.cwd, app.home)}`}>
            <AlertTriangle size={11} />
          </span>
        )}
        {!isRen && !gone && t.project && (
          <span className="task-dir" aria-label="从其他项目移入，仍在原文件夹运行" title={`从「${projName(t.home)}」移过来的任务，仍在「${baseName(t.cwd)}」文件夹里运行；从下一条消息起可以用这个项目的说明和文件\n${homeShort(t.cwd, app.home)}`}>
            <Folder size={11} />
          </span>
        )}
        {!isRen && !!sub && (
          <span className="task-dir" aria-label={`在子文件夹「${sub}」中运行`} title={`在子文件夹「${sub}」里运行\n${homeShort(t.cwd, app.home)}`}>
            <Folder size={11} />
          </span>
        )}
        {!isRen && (
          <>
            <span className="task-time">{t.state === 'waiting' ? <b className="need">待确认</b> : relTime(t.updatedAt)}</span>
            <span className="task-actions">
              <button className="icon-btn sm" data-tip={t.archived ? t.pinned ? '取消置顶，任务仍保留在「已归档」' : '标记为置顶，取消归档后显示在侧栏顶部' : t.pinned ? '取消置顶，让任务回到所属项目列表' : '把任务固定在侧栏顶部'} aria-label={t.pinned ? '取消置顶任务' : '置顶任务'} onClick={(e) => (e.stopPropagation(), void api.tasks.patch(t.id, { pinned: !t.pinned }).then(refresh))}>
                {t.pinned ? <PinOff size={13} /> : <Pin size={13} />}
              </button>
              <button className="icon-btn sm" data-tip={t.archived ? '取消归档，恢复到任务列表' : `收进「已归档」，保留对话记录${t.state === 'running' || t.state === 'waiting' ? '，不会停止任务' : ''}`} aria-label={t.archived ? '取消归档任务' : '归档任务'} onClick={(e) => (e.stopPropagation(), void api.tasks.patch(t.id, { archived: !t.archived }).then(refresh))}>
                {t.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
              </button>
            </span>
          </>
        )}
      </div>
    )
  }

  /** 「移到项目」子菜单：侧栏里的全部项目，再加上任务原来所在的分组 */
  const moveItems = (ts: TaskListItem[]): CtxItem[] => {
    const keys = [...projOrder]
    for (const t of ts) if (t.home && !keys.includes(t.home) && !proj.hidden.includes(t.home)) keys.push(t.home)
    const list = keys.filter((k) => !ts.every((t) => t.group === k))
    const dup = new Map<string, number>()
    for (const k of list) dup.set(projName(k), (dup.get(projName(k)) ?? 0) + 1)
    if (!list.length) return [{ value: 'none', label: '没有其他项目', disabled: true }]
    return list.map((k) => ({
      value: k,
      label: projName(k),
      hint: dup.get(projName(k))! > 1 ? homeShort(k, app.home) : undefined,
      icon: pinnedProj.has(k) ? <Pin size={13} /> : <Folder size={13} />,
      tag: ts.length === 1 && ts[0].project && ts[0].home === k ? <span className="pop-tag">原来所在</span> : undefined,
      onClick: () => void moveTo(ts, k)
    }))
  }

  /** 选中操作栏里的「移到」：直接列出项目 */
  const moveOnlyItems = (ts: TaskListItem[]): CtxItem[] => {
    const moved = ts.filter((t) => t.project)
    return [
      { value: 'head', label: `把 ${ts.length} 个任务移到…`, disabled: true },
      ...moveItems(ts),
      ...(moved.length ? [{ value: 'd', label: '', divider: true }, { value: 'out', label: `移出项目（${moved.length} 个）`, hint: '各自回到原来所在的项目', icon: <FolderOutput size={14} />, onClick: () => void moveOut(moved) }] : [])
    ]
  }

  const menuItems = (ts: TaskListItem[]): CtxItem[] => {
    const moved = ts.filter((t) => t.project)
    const outItem: CtxItem[] = moved.length
      ? [
          ts.length === 1
            ? { value: 'out', label: `从「${projName(ts[0].group)}」移出`, hint: `回到「${projName(ts[0].home)}」`, icon: <FolderOutput size={14} />, onClick: () => void moveOut(ts) }
            : { value: 'out', label: `移出项目（${moved.length} 个）`, hint: '各自回到原来所在的项目', icon: <FolderOutput size={14} />, onClick: () => void moveOut(moved) }
        ]
      : []
    const moveItem: CtxItem = { value: 'move', label: '移到项目', icon: <FolderInput size={14} />, children: moveItems(ts) }
    if (ts.length > 1) {
      const allPinned = ts.every((t) => t.pinned)
      const allArch = ts.every((t) => t.archived)
      return [
        { value: 'head', label: `已选 ${ts.length} 个任务`, disabled: true },
        { value: 'd0', label: '', divider: true },
        moveItem,
        ...outItem,
        { value: 'pin', label: allPinned ? '取消置顶' : '置顶', icon: allPinned ? <PinOff size={14} /> : <Pin size={14} />, onClick: () => patchMany(ts, { pinned: !allPinned }) },
        { value: 'arch', label: allArch ? '取消归档' : '归档', icon: allArch ? <ArchiveRestore size={14} /> : <Archive size={14} />, onClick: () => patchMany(ts, { archived: !allArch }) },
        { value: 'd2', label: '', divider: true },
        { value: 'del', label: `删除 ${ts.length} 个任务…`, icon: <Trash2 size={14} />, danger: true, onClick: () => setDelTasks(ts) }
      ]
    }
    const t = ts[0]
    return [
      { value: 'rename', label: '重命名', icon: <Pencil size={14} />, onClick: () => setRenaming(t.id) },
      { value: 'pin', label: t.pinned ? '取消置顶' : '置顶', icon: t.pinned ? <PinOff size={14} /> : <Pin size={14} />, onClick: () => void api.tasks.patch(t.id, { pinned: !t.pinned }).then(refresh) },
      { value: 'arch', label: t.archived ? '取消归档' : '归档', icon: t.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />, onClick: () => void api.tasks.patch(t.id, { archived: !t.archived }).then(refresh) },
      moveItem,
      ...outItem,
      { value: 'd1', label: '', divider: true },
      ...sessionMenuItems(t.id),
      { value: 'dsession', label: '', divider: true },
      { value: 'term', label: '在终端中继续', hint: t.sessionPending ? '新会话尚未写入，暂不可恢复' : undefined, disabled: !!t.sessionPending || !!operations[t.id], icon: <SquareTerminal size={14} />, onClick: () => void api.env.openTerminal(resumeCommand(app.platform, t.cwd, t.activeSessionId || t.id)) },
      { value: 'copy', label: '复制终端恢复命令', disabled: !!t.sessionPending || !!operations[t.id], icon: <Copy size={14} />, onClick: () => { void navigator.clipboard.writeText(resumeCommand(app.platform, t.cwd, t.activeSessionId || t.id)).then(() => toast('已复制当前会话恢复命令'), () => toast('复制失败，请重试')) } },
      { value: 'reveal', label: app.platform === 'darwin' ? '在访达中显示所在文件夹' : '在资源管理器中显示所在文件夹', icon: <FolderOpen size={14} />, onClick: () => void api.projects.reveal(t.cwd) },
      { value: 'd2', label: '', divider: true },
      { value: 'del', label: '删除任务…', icon: <Trash2 size={14} />, danger: true, onClick: () => setDelTasks([t]) }
    ]
  }

  const projMenuItems = (cwd: string): CtxItem[] => {
    const missing = isMissing(cwd)
    const live = tasks.filter((t) => t.group === cwd && !t.archived).length
    const isPin = pinnedProj.has(cwd)
    return [
      ...(missing ? [{ value: 'relocate', label: '找到改名后的文件夹…', icon: <FolderSearch size={14} />, onClick: () => void relocate(cwd) }, { value: 'd0', label: '', divider: true }] : []),
      ...(missing ? [] : [{ value: 'new', label: '在此项目新建任务', icon: <Plus size={14} />, onClick: () => openNew(cwd) }]),
      { value: 'pin', label: isPin ? '取消置顶项目' : '置顶项目', icon: isPin ? <PinOff size={14} /> : <Pin size={14} />, onClick: () => void useStore.getState().pinProject(cwd, !isPin) },
      ...(missing ? [] : [{ value: 'note', label: '项目说明（CLAUDE.md）…', icon: <FileText size={14} />, onClick: () => setNoteFor(cwd) }]),
      ...(missing ? [] : [{ value: 'prefs', label: '任务与记忆设置…', icon: <SlidersHorizontal size={14} />, onClick: () => useStore.getState().openPrefs(cwd) }]),
      ...(organizePlan.has(cwd) || organizeLast.has(cwd) ? [{ value: 'organize', label: organizePlan.has(cwd) ? '整理任务文件夹…' : '整理记录与撤销…', icon: <FolderTree size={14} />, onClick: () => useStore.getState().openOrganize(cwd) }] : []),
      ...(live ? [{ value: 'archall', label: '归档全部任务…', icon: <Archive size={14} />, onClick: () => setArchAll(cwd) }] : []),
      { value: 'd1', label: '', divider: true },
      ...(missing
        ? []
        : [
            { value: 'reveal', label: app.platform === 'darwin' ? '在访达中显示' : '在资源管理器中显示', icon: <FolderOpen size={14} />, onClick: () => void api.projects.reveal(cwd) },
            { value: 'term', label: '在终端中打开', icon: <SquareTerminal size={14} />, onClick: () => void api.env.openTerminal(cdCommand(app.platform, cwd)) }
          ]),
      { value: 'copy', label: '复制路径', icon: <Copy size={14} />, onClick: () => (copyText(cwd), toast('已复制路径')) },
      { value: 'd2', label: '', divider: true },
      { value: 'rename', label: '重命名…', icon: <Pencil size={14} />, onClick: () => setRenamingProj(cwd) },
      { value: 'remove', label: '从列表中移除…', icon: <FolderMinus size={14} />, danger: true, onClick: () => setRmProj(cwd) }
    ]
  }
  const rmTasks = rmProj ? tasks.filter((t) => t.group === rmProj) : []
  // 从别的项目移进来的任务：移除后回到原来的项目，不跟着隐藏
  const rmBack = rmTasks.filter((t) => t.project === rmProj).length
  const rmBusy = rmTasks.filter((t) => t.state === 'running' || t.state === 'waiting').length
  const archList = archAll ? tasks.filter((t) => t.group === archAll && !t.archived) : []
  const archBusy = archList.filter((t) => t.state === 'running' || t.state === 'waiting').length

  /** 拖动项目调整顺序：把 from 放到 to 的前面 / 后面 */
  const reorder = (from: string, to: string, after: boolean) => {
    const list = projOrder.filter((k) => k !== from)
    const i = list.indexOf(to)
    if (i < 0) return
    list.splice(after ? i + 1 : i, 0, from)
    if (list.join('\n') === projOrder.join('\n')) return
    void useStore.getState().reorderProjects(list)
  }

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

  const selAllArch = selTasks.length > 0 && selTasks.every((t) => t.archived)

  return (
    <aside className="sidebar" style={{ width: w ?? width }}>
      <div className="sidebar-top drag" />
      <div className="side-section">
        <button className={cx('new-btn', view === 'new' && 'on')} data-tip={`创建新任务（${modKey()}N）`} onClick={() => openNew()}>
          <Plus size={16} /> 新任务
        </button>
        <div className="search">
          <Search size={14} />
          <input
            placeholder="搜索任务、对话内容…"
            aria-label="筛选任务，按 Enter 搜索全部对话历史"
            value={q}
            onChange={(e) => changeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter') (e.preventDefault(), useStore.getState().openSearch(q.trim()))
              else if (e.key === 'Escape') changeQuery('')
            }}
          />
          <button className="kbd" data-tip={`搜索全部任务与对话历史（${modKey()}K）`} aria-label="打开全局历史搜索" onClick={() => useStore.getState().openSearch(q.trim())}>{modKey()}K</button>
        </div>
        {sel.length > 0 ? (
          <div className="sel-bar">
            <span className="sel-count">已选 {sel.length} 个</span>
            <button
              className="sel-btn"
              data-tip="更改所选任务的项目分组；原文件夹存在时仍在原位置运行"
              aria-haspopup="menu"
              onClick={(e) => {
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
                setMenu({ x: r.left, y: r.bottom + 4, ts: selTasks, move: true })
              }}
            >
              <FolderInput size={13} /> 移到
            </button>
            <button className="sel-btn" data-tip={selAllArch ? `恢复所选 ${sel.length} 个任务到列表` : '归档所选任务，保留对话记录，不会停止运行'} onClick={() => patchMany(selTasks, { archived: !selAllArch })}>
              {selAllArch ? <ArchiveRestore size={13} /> : <Archive size={13} />} {selAllArch ? '取消归档' : '归档'}
            </button>
            <button className="sel-btn danger" data-tip={`确认后永久删除所选 ${sel.length} 个任务的会话记录`} aria-label={`删除所选 ${sel.length} 个任务`} onClick={() => setDelTasks(selTasks)}>
              <Trash2 size={13} />
            </button>
            <button className="icon-btn sm" data-tip="取消任务多选（Esc）" aria-label="取消任务多选" onClick={clearSel}>
              <X size={13} />
            </button>
          </div>
        ) : (
          <div className="filters">
            <button className={cx(filter === 'all' && 'on')} aria-pressed={filter === 'all'} onClick={() => changeFilter('all')}>全部</button>
            <button className={cx(filter === 'active' && 'on')} aria-pressed={filter === 'active'} data-tip="只看正在执行、等待确认或有服务运行的未归档任务" onClick={() => changeFilter('active')}>进行中{counts.active > 0 && <i>{counts.active}</i>}</button>
            <button className={cx(filter === 'todo' && 'on')} aria-pressed={filter === 'todo'} data-tip="只看待确认、出错或有未读结果的未归档任务" onClick={() => changeFilter('todo')}>待我处理{counts.todo > 0 && <i className="hot">{counts.todo}</i>}</button>
          </div>
        )}
      </div>

      <OrganizeBanner />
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
        {(groups.length > 0 || !empty) && (
          <div className="section-head">
            <span>项目</span>
            <button className="icon-btn sm" data-tip={`新建项目文件夹或添加已有文件夹（${modKey()}Shift+N）`} aria-label="新建或添加项目" onClick={() => openProjectDialog()}>
              <FolderPlus size={14} />
            </button>
          </div>
        )}
        {groups.map((g) => {
          const isCol = !isProjectOpen(g.cwd)
          const lim = more[g.cwd] ? 999 : 8
          const isRen = renamingProj === g.cwd
          const isPin = pinnedProj.has(g.cwd)
          const hint = serviceHint(byProject.get(projectKey(g.cwd)))
          const count = executing.get(g.cwd)
          const working = count ? `${count} 个任务正在执行` : undefined
          return (
            <div
              className={cx('group', dropOn === g.cwd && 'drop-on', pdrop?.cwd === g.cwd && (pdrop.after ? 'drop-after' : 'drop-before'))}
              key={g.cwd}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes(DND_PROJ)) {
                  const from = pdrag.current
                  // 置顶的和没置顶的各排各的
                  if (!from || from === g.cwd || pinnedProj.has(from) !== isPin) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  const r = e.currentTarget.getBoundingClientRect()
                  const after = e.clientY > r.top + r.height / 2
                  if (pdrop?.cwd !== g.cwd || pdrop.after !== after) setPdrop({ cwd: g.cwd, after })
                  return
                }
                if (!e.dataTransfer.types.includes(DND_TASK) || (dragging.current ?? []).every((t) => t.group === g.cwd)) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                window.clearTimeout(leaveTimer.current)
                if (dropOn !== g.cwd) setDropOn(g.cwd)
              }}
              onDragLeave={(e) => {
                if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget as Node)) return
                window.clearTimeout(leaveTimer.current)
                leaveTimer.current = window.setTimeout(() => {
                  setDropOn((d) => (d === g.cwd ? null : d))
                  setPdrop((d) => (d?.cwd === g.cwd ? null : d))
                }, 120)
              }}
              onDrop={(e) => {
                window.clearTimeout(leaveTimer.current)
                if (e.dataTransfer.types.includes(DND_PROJ)) {
                  const from = pdrag.current
                  const at = pdrop
                  setPdrop(null)
                  if (!from || !at || at.cwd !== g.cwd) return
                  e.preventDefault()
                  return reorder(from, g.cwd, at.after)
                }
                const ids = e.dataTransfer.getData(DND_TASK).split(',').filter(Boolean)
                const ts = dragging.current ?? tasks.filter((x) => ids.includes(x.id))
                setDropOn(null)
                if (!ts.length) return
                e.preventDefault()
                void moveTo(ts, g.cwd)
              }}
            >
              <div
                className={cx('group-head', pmenu?.cwd === g.cwd && 'menu-on')}
                role="button"
                tabIndex={isRen ? -1 : 0}
                aria-label={`项目：${projName(g.cwd)}`}
                aria-description={[working, hint].filter(Boolean).join('；') || undefined}
                aria-expanded={!isCol}
                draggable={!isRen}
                onDragStart={(e) => {
                  pdrag.current = g.cwd
                  e.dataTransfer.setData(DND_PROJ, g.cwd)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragEnd={() => {
                  pdrag.current = null
                  setPdrop(null)
                }}
                onClick={() => !isRen && changeProjectOpen(g.cwd, 'toggle')}
                onKeyDown={(e) => {
                  if (isRen || e.target !== e.currentTarget || e.nativeEvent.isComposing) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    changeProjectOpen(g.cwd, 'toggle')
                  }
                }}
                onContextMenu={(e) => (e.preventDefault(), setPmenu({ x: e.clientX, y: e.clientY, cwd: g.cwd }))}
                data-tip={isRen ? undefined : `${isCol ? '展开' : '收起'}此项目的任务列表；拖动可调整项目顺序`}
              >
                {isCol ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                {isRen ? (
                  <RenameInput
                    initial={projName(g.cwd)}
                    onDone={(v) => {
                      setRenamingProj(null)
                      if (v !== null && v !== projName(g.cwd)) void useStore.getState().renameProject(g.cwd, v)
                    }}
                  />
                ) : (
                  <span className="group-name" title={homeShort(g.cwd, app.home)}>{projName(g.cwd)}</span>
                )}
                {working && <span className="sidebar-executing-dot" data-tip={working} aria-hidden="true" />}
                <ServiceDot hint={hint} />
                {!isRen && isPin && (
                  <span className="group-pin" title="置顶的项目" aria-label="已置顶项目">
                    <Pin size={11} />
                  </span>
                )}
                {g.missing && (
                  <span className="group-warn" data-tip={`文件夹可能在${app.platform === 'darwin' ? '访达' : '资源管理器'}中被改名、移动或删除；可从项目菜单定位新位置`} aria-label="项目文件夹不见了">
                    <AlertTriangle size={12} />
                  </span>
                )}
                {!isRen && g.list.length > 0 && <span className="group-count">{g.list.length}</span>}
                {!isRen && (
                  <>
                    <button
                      className="icon-btn sm group-add"
                      data-tip={g.missing ? '打开项目菜单，定位文件夹或管理项目' : '打开项目菜单，编辑说明、设置记忆或管理任务'}
                      aria-label={`项目「${projName(g.cwd)}」的操作菜单`}
                      aria-haspopup="menu"
                      aria-expanded={pmenu?.cwd === g.cwd}
                      onClick={(e) => {
                        e.stopPropagation()
                        const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
                        setPmenu({ x: r.left, y: r.bottom + 4, cwd: g.cwd })
                      }}
                    >
                      <MoreHorizontal size={13} />
                    </button>
                    {!g.missing && (
                      <button className="icon-btn sm group-add" data-tip={`在「${projName(g.cwd)}」中创建新任务`} aria-label={`在项目「${projName(g.cwd)}」中新建任务`} onClick={(e) => (e.stopPropagation(), openNew(g.cwd))}>
                        <Plus size={13} />
                      </button>
                    )}
                  </>
                )}
              </div>
              {!isCol && g.list.slice(0, lim).map(row)}
              {!isCol && g.list.length === 0 &&
                (g.missing ? (
                  <div className="proj-empty warn">
                    文件夹不见了 · <b role="button" tabIndex={0} data-tip="选择项目文件夹的新位置，恢复项目关联" onClick={() => void relocate(g.cwd)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void relocate(g.cwd) } }}>找到改名后的文件夹</b> · <b role="button" tabIndex={0} data-tip="从侧栏隐藏项目，不删除磁盘文件或会话记录" onClick={() => setRmProj(g.cwd)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setRmProj(g.cwd) } }}>移除</b>
                  </div>
                ) : (
                  <button className={cx('proj-empty', view === 'new' && draftCwd === g.cwd && 'on')} onClick={() => openNew(g.cwd)}>
                    还没有任务 · <b>新建任务</b>
                  </button>
                ))}
              {!isCol && g.list.length > lim && (
                <button className="more-btn" onClick={() => setMore((m) => ({ ...m, [g.cwd]: true }))}>显示更多（{g.list.length - lim}）</button>
              )}
            </div>
          )
        })}
        {empty && (
          <div className="side-empty">
            还没有项目。新建一个项目文件夹，或把电脑上已有的文件夹加为项目；在终端里用过的 Claude 会话也会自动出现在这里。
            <div className="side-empty-actions">
              <button className="btn primary solid" onClick={() => openProjectDialog('new')}><FolderPlus size={14} /> 新建项目</button>
              <button className="btn" onClick={() => openProjectDialog('existing')}><FolderOpen size={14} /> 使用已有文件夹</button>
            </div>
          </div>
        )}
        {!empty && !pinned.length && !groups.length && !archived.length && <div className="side-empty">没有符合条件的任务</div>}
        {archived.length > 0 && (
          <div className="group">
            <div className="group-head" role="button" tabIndex={0} aria-expanded={showArchived} data-tip={showArchived ? '收起已归档任务' : '展开已归档任务，可继续对话或取消归档'} onClick={() => setShowArchived((v) => !v)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setShowArchived((v) => !v) } }}>
              {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <Archive size={12} /> <span className="group-name">已归档</span>
              <span className="group-count">{archived.length}</span>
            </div>
            {showArchived && archived.map(row)}
          </div>
        )}
      </div>

      <div className="side-foot">
        <button className={cx('foot-btn', view === 'inbox' && 'on')} onClick={() => setView('inbox')} data-tip={badge > 0 ? `查看站内信与任务提醒，有 ${badge} 项未读或待处理` : '查看站内信与任务提醒'} aria-label="站内信" aria-pressed={view === 'inbox'}>
          <Bell size={16} />
          {badge > 0 && <i className={cx('badge', strongPending > 0 && 'hot')}>{badge > 99 ? '99+' : badge}</i>}
        </button>
        <button className={cx('foot-btn', view === 'oplog' && 'on')} onClick={() => setView('oplog')} data-tip="查看你的操作、Claude 工具调用与系统事件记录" aria-label="操作记录" aria-pressed={view === 'oplog'}>
          <ScrollText size={16} />
        </button>
        <button className="foot-btn" onClick={() => (useStore.setState({ envOpen: true }), void checkEnv())} data-tip="检测 Claude Code、Git 与登录状态，安装缺少的组件" aria-label="环境检测">
          <Cpu size={16} />
        </button>
        <button className="foot-btn" onClick={() => useStore.getState().openSettings()} data-tip={`设置主题、通知、Claude Code 与更新（${modKey()},）`} aria-label="设置">
          <Settings size={16} />
        </button>
        <span className="foot-spacer" />
        {perms.length > 0 && <span className="foot-hint hot">{perms.length} 项待确认</span>}
        <VersionChip />
      </div>
      <div className="resizer" role="separator" aria-orientation="vertical" aria-label="侧栏宽度" data-tip="左右拖动调整侧栏宽度" onMouseDown={startDrag} />

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.move ? moveOnlyItems(menu.ts) : menuItems(menu.ts)} onClose={() => setMenu(null)} />}
      {pmenu && <ContextMenu x={pmenu.x} y={pmenu.y} items={projMenuItems(pmenu.cwd)} onClose={() => setPmenu(null)} />}
      {noteFor && <ProjectNote cwd={noteFor} name={projName(noteFor)} onClose={() => setNoteFor(null)} />}
      {archAll && (
        <Modal
          title={`归档「${projName(archAll)}」的全部任务`}
          width={440}
          onClose={() => setArchAll(null)}
          footer={
            <>
              <button className="btn" onClick={() => setArchAll(null)}>取消</button>
              <button
                className="btn primary solid"
                onClick={() => {
                  const list = archList
                  setArchAll(null)
                  void api.tasks.patch(list.map((t) => t.id), { archived: true }).then(refresh)
                  toast(`已归档 ${list.length} 个任务`)
                }}
              >
                归档 {archList.length} 个任务
              </button>
            </>
          }
        >
          <p>
            这个项目里的 {archList.length} 个任务会移到侧栏底部的「已归档」。对话记录都会保留，随时可以取消归档；项目本身仍留在列表里。
            {archBusy > 0 && <>其中 {archBusy} 个正在运行或等待你确认，归档后会继续运行。</>}
          </p>
        </Modal>
      )}
      {rmProj && (
        <Modal
          title={rmBusy ? '暂时不能移除' : `从列表中移除「${projName(rmProj)}」`}
          width={460}
          onClose={() => setRmProj(null)}
          footer={
            rmBusy ? (
              <button className="btn primary solid" onClick={() => setRmProj(null)}>知道了</button>
            ) : (
              <>
                <button className="btn" onClick={() => setRmProj(null)}>取消</button>
                <button
                  className="btn danger solid"
                  data-tip="只隐藏项目及其任务，不删除磁盘文件或会话记录"
                  onClick={() => {
                    const p = rmProj
                    setRmProj(null)
                    void useStore.getState().removeProject(p).then(() => toast(`已从列表中移除「${projName(p)}」`))
                  }}
                >
                  移除
                </button>
              </>
            )
          }
        >
          {rmBusy ? (
            <p>这个项目里有 {rmBusy} 个任务正在运行或等待你确认。请先停止或处理完，再从列表中移除。</p>
          ) : (
            <>
              <div className="trust-path">{homeShort(rmProj, app.home)}</div>
              <p>
                只是不在 DeskCode 里显示，<b>不会删除</b>磁盘上的文件夹和文件，也不会删除 Claude 的会话记录。
                {rmTasks.length - rmBack > 0 && <>这个项目下的 {rmTasks.length - rmBack} 个任务会一起隐藏。</>}
                {rmBack > 0 && <>从其他项目移进来的 {rmBack} 个任务会回到原来的项目。</>}
              </p>
              <p className="muted">以后在「新建项目 → 使用已有文件夹」里重新选择这个文件夹，或在它里面开始新任务，这个项目{rmTasks.length - rmBack > 0 ? '和它的任务' : ''}就会恢复显示。</p>
            </>
          )}
        </Modal>
      )}
      {delTasks && (
        <Modal
          title={delTasks.length > 1 ? `删除 ${delTasks.length} 个任务` : '删除任务'}
          width={420}
          onClose={() => setDelTasks(null)}
          footer={
            <>
              <button className="btn" onClick={() => setDelTasks(null)}>取消</button>
              <button
                className="btn danger solid"
                data-tip={delTasks.some((t) => t.state === 'running' || t.state === 'waiting') ? '先停止正在运行的任务，再永久删除会话记录，无法撤销' : '永久删除会话记录，终端也无法再恢复；无法撤销'}
                onClick={() => {
                  const ids = delTasks.map((t) => t.id)
                  setDelTasks(null)
                  clearSel()
                  void api.tasks.delete(ids).then(() => {
                    if (ids.includes(useStore.getState().activeId ?? '')) openNew()
                    void refresh()
                  })
                }}
              >
                删除
              </button>
            </>
          }
        >
          {delTasks.length > 1 ? (
            <p>将永久删除选中的 {delTasks.length} 个任务的会话记录（<code>~/.claude/projects</code> 下对应的 .jsonl）及 DeskCode 独立聊天存档，终端里的 <code>claude --resume</code> 也将无法再恢复它们。此操作不可撤销。</p>
          ) : (
            <p>将永久删除「{delTasks[0].title}」的会话记录（<code>~/.claude/projects</code> 下对应的 .jsonl）及 DeskCode 独立聊天存档，终端里的 <code>claude --resume</code> 也将无法再恢复它。此操作不可撤销。</p>
          )}
          {delTasks.some((t) => t.state === 'running' || t.state === 'waiting') && <p className="muted">其中有正在运行的任务，删除时会先停止它。</p>}
        </Modal>
      )}
    </aside>
  )
}
