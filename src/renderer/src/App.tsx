import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, ArrowUpRight, Bell, ChevronDown, ChevronRight, CircleHelp, Folder, FolderPlus, Home, LoaderCircle, MessageSquare, MoreHorizontal, PanelRight, Pencil, Plus, RefreshCw, Search, Settings, SquareTerminal, Trash2, X } from 'lucide-react'
import { ExtrasPanel } from './ExtrasPanel'
import { ChatPane, isAdapterOccupied, phaseLabels } from './ChatPane'
import { TooltipLayer } from './components/TooltipLayer'
import { DirectoryImportDialog } from './DirectoryImportDialog'
import { TerminalPane } from './TerminalPane'
import { TerminalRegistry } from './terminal'
import { errorText, recoverableMessage, type ChatAttention, type ChatDetection, type ChatSettings, type ChatState, type DeskList, type Project, type Task } from './desk'

type Dialog = { kind: 'new'; projectId: string } | { kind: 'rename'; task: Task } | { kind: 'remove-task'; task: Task } | { kind: 'remove-project'; project: Project } | { kind: 'help' } | { kind: 'settings' } | null
const empty: DeskList = { projects: [], tasks: [], version: '0.4.0' }
const manualStorage = 'deskcode.manual-tool-task-ids.v1'
function storedManualIds(): Set<string> {
  try { const value: unknown = JSON.parse(localStorage.getItem(manualStorage) ?? '[]'); return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []) } catch { return new Set() }
}
function taskTitle() { return `快速对话 ${new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}` }

export default function App() {
  const [data, setData] = useState<DeskList>(empty)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [openedIds, setOpenedIds] = useState<string[]>([])
  const [manualIds, setManualIds] = useState(storedManualIds)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Array<{ id: string; text: string }>>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchText, setSearchText] = useState('')
  const [dialog, setDialog] = useState<Dialog>(null)
  const closeDialog = useCallback(() => setDialog(null), [])
  const [importOpen, setImportOpen] = useState(false)
  const closeImport = useCallback(() => setImportOpen(false), [])
  const importOpener = useRef<HTMLElement | null>(null)
  const [menu, setMenu] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [nativeOpen, setNativeOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(true)
  const [toast, setToast] = useState('')
  const [adding, setAdding] = useState(false)
  const [settings, setSettings] = useState<ChatSettings | null>(null)
  const [settingsError, setSettingsError] = useState('')
  const [chatStates, setChatStates] = useState<Record<string, ChatState>>({})
  const [chatLoading, setChatLoading] = useState(false)
  const [chatErrors, setChatErrors] = useState<Record<string, string>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [actionKeys, setActionKeys] = useState<Set<string>>(new Set())
  const [detection, setDetection] = useState<ChatDetection | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [attention, setAttention] = useState<ChatAttention[]>([])
  const [attentionError, setAttentionError] = useState('')
  const [quickDrafts, setQuickDrafts] = useState<Record<string, string>>({})
  const [quickBusy, setQuickBusy] = useState(false)
  const [quickError, setQuickError] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const quickInput = useRef<HTMLTextAreaElement>(null)
  const quickLock = useRef(false)
  const quickCreated = useRef<{ id: string; context: string; text: string } | null>(null)
  const detectLock = useRef(false)
  const attentionLock = useRef(false)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const refreshSeq = useRef(0)
  const activeRef = useRef<string | null>(activeId)
  const operations = useRef(new Set<string>())
  const stateReads = useRef(new Map<string, number>())
  const statesRef = useRef<Record<string, ChatState>>({})
  const draftVersions = useRef<Record<string, number>>({})
  const userClearedDrafts = useRef(new Set<string>())
  const recoveredTurns = useRef(new Map<string, Set<string>>())
  activeRef.current = activeId
  const notify = useCallback((message: string) => { clearTimeout(toastTimer.current); setToast(message); toastTimer.current = setTimeout(() => setToast(''), 6500) }, [])
  const bridge = window.desk
  const chat = bridge?.chat
  const registry = useMemo(() => bridge ? new TerminalRegistry(bridge, notify) : null, [bridge, notify])
  const configured = !!settings?.executable.trim()
  const refreshSettings = useCallback(async () => {
    try { if (!chat) throw new Error('高级工具接口未连接'); setSettings(await chat.settings()); setSettingsError('') }
    catch (error) { setSettingsError(errorText(error)) }
  }, [chat])
  const detect = useCallback(async () => {
    if (detectLock.current) return
    detectLock.current = true; setDetecting(true)
    try {
      if (!chat?.detect) throw new Error('自动模块接口未连接，请使用支持自动对话的桌面版本。')
      setDetection(await chat.detect())
    } catch (error) { setDetection({ available: false, message: errorText(error) }) }
    finally { detectLock.current = false; setDetecting(false) }
  }, [chat])
  const refreshAttention = useCallback(async () => {
    if (attentionLock.current || !chat?.attention) return
    attentionLock.current = true
    try { setAttention(await chat.attention()); setAttentionError('') }
    catch (error) { setAttentionError(errorText(error)) }
    finally { attentionLock.current = false }
  }, [chat])
  const refresh = useCallback(async (): Promise<DeskList | null> => {
    const seq = ++refreshSeq.current
    try {
      if (!bridge) throw new Error('未连接桌面接口，请在 DeskCode 桌面应用中打开此页面。')
      const result = await bridge.list()
      if (seq === refreshSeq.current) { setData(result); setLoadError(''); setReady(true) }
      return result
    } catch (error) { if (seq === refreshSeq.current) { setLoadError(errorText(error)); setReady(true) } return null }
  }, [bridge])
  useEffect(() => {
    registry?.listen(); void refresh(); void detect(); void refreshAttention()
    const focus = () => { void refresh(); void refreshAttention() }
    const timer = setInterval(() => void refreshAttention(), 900)
    window.addEventListener('focus', focus)
    return () => { ++refreshSeq.current; registry?.dispose(); clearTimeout(toastTimer.current); clearInterval(timer); window.removeEventListener('focus', focus) }
  }, [registry, refresh, detect, refreshAttention])
  useEffect(() => { if (dialog?.kind === 'settings') void refreshSettings() }, [dialog?.kind, refreshSettings])
  const saveState = useCallback((id: string, value: ChatState) => {
    statesRef.current[id] = value
    setChatStates(previous => {
      const last = previous[id]
      if (last && JSON.stringify(last) === JSON.stringify(value)) return previous
      return { ...previous, [id]: value }
    })
  }, [])
  const setTaskError = useCallback((id: string, message: string) => setChatErrors(previous => ({ ...previous, [id]: message })), [])
  const invalidateState = useCallback((id: string) => {
    const seq = (stateReads.current.get(id) ?? 0) + 1
    stateReads.current.set(id, seq)
    return seq
  }, [])
  const readState = useCallback(async (id: string, clearError = false, select = false, alive: () => boolean = () => true) => {
    if (!chat) return
    const seq = invalidateState(id)
    const current = () => alive() && seq === stateReads.current.get(id)
    try {
      const value = await (select ? chat.select(id) : chat.state(id))
      if (!current()) return
      saveState(id, value)
      if (clearError) setTaskError(id, '')
    } catch (error) { if (current()) setTaskError(id, errorText(error)) }
  }, [chat, invalidateState, saveState, setTaskError])
  useEffect(() => {
    if (!activeId || !chat) return
    const id = activeId
    let alive = true, polling = false
    setChatLoading(true)
    void readState(id, false, true, () => alive).finally(() => { if (alive) setChatLoading(false) })
    const poll = async () => {
      if (!alive || polling || document.hidden) return
      polling = true
      try { await readState(id, false, false, () => alive) }
      finally { polling = false }
    }
    const timer = setInterval(() => void poll(), 650)
    return () => { alive = false; clearInterval(timer) }
  }, [activeId, chat, readState])
  useEffect(() => {
    for (const [id, state] of Object.entries(chatStates)) {
      const recovery = recoverableMessage(state)
      if (!recovery || busyIds.has(id) || recoverableMessage(statesRef.current[id] ?? null)?.id !== recovery.id) continue
      const recovered = recoveredTurns.current.get(id) ?? new Set<string>()
      if (recovered.has(recovery.id)) continue
      recovered.add(recovery.id); recoveredTurns.current.set(id, recovered)
      // Consider a failed turn once, including when a newer draft or an intentional clear prevents autofill.
      if (drafts[id]?.length || userClearedDrafts.current.has(id)) continue
      const version = draftVersions.current[id] ?? 0
      setDrafts(previous => (draftVersions.current[id] ?? 0) === version && !previous[id]?.length && !userClearedDrafts.current.has(id) ? { ...previous, [id]: recovery.text } : previous)
    }
  }, [chatStates, drafts, busyIds])
  useEffect(() => {
    const q = query.trim()
    setResults([]); setSearchError('')
    if (!q || !chat) { setSearching(false); return }
    let alive = true
    setSearching(true)
    const timer = setTimeout(() => { void chat.search(q).then(values => { if (alive) setResults(values) }).catch(error => { if (alive) setSearchError(errorText(error)) }).finally(() => { if (alive) setSearching(false) }) }, 220)
    return () => { alive = false; clearTimeout(timer) }
  }, [query, chat])
  useEffect(() => {
    if (!menu) return
    const close = (event: PointerEvent) => { if (!(event.target instanceof Element) || !event.target.closest('[data-menu-root]')) setMenu(null) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null) }
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key) }
  }, [menu])
  const active = data.tasks.find(task => task.id === activeId) ?? null
  const project = data.projects.find(item => item.id === (active?.projectId ?? projectId)) ?? null
  const manual = !!active && manualIds.has(active.id)
  const currentState = active ? chatStates[active.id] ?? null : null
  const busy = !!active && busyIds.has(active.id)
  const available = !!detection?.available && !detecting
  const quickContext = project?.id ?? '__home__'
  const quickDraft = quickDrafts[quickContext] ?? ''
  const showNew = useCallback((id?: string) => {
    if (importOpen) return
    const selected = id ?? active?.projectId ?? projectId ?? data.projects[0]?.id
    if (!selected) { setActiveId(null); setProjectId(null); setTimeout(() => quickInput.current?.focus(), 0); return }
    setDialog({ kind: 'new', projectId: selected }); setMenu(null)
  }, [active?.projectId, projectId, data.projects, importOpen])
  const addProject = useCallback(async () => {
    if (!bridge || adding || importOpen) return
    setAdding(true)
    try { await bridge.addProject(); await refresh() } catch (error) { notify(errorText(error)) } finally { setAdding(false) }
  }, [bridge, adding, importOpen, refresh, notify])
  const openImport = useCallback(() => {
    if (dialog || adding) return
    importOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setMenu(null); setImportOpen(true)
  }, [dialog, adding])
  const refreshImported = useCallback(async () => !!await refresh(), [refresh])
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || (!event.ctrlKey && !event.metaKey) || event.altKey || dialog || importOpen) return
      if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return
      if (event.target instanceof Element && event.target.closest('.xterm') && event.ctrlKey && !event.metaKey && !event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 'k' && !event.shiftKey) { event.preventDefault(); searchRef.current?.focus(); searchRef.current?.select() }
      else if (key === 'n') { event.preventDefault(); if (event.shiftKey) void addProject(); else showNew() }
      else if (key === ',') { event.preventDefault(); setDialog({ kind: 'settings' }) }
      else if (key === '/' && event.shiftKey) { event.preventDefault(); setDialog({ kind: 'help' }) }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [addProject, showNew, dialog, importOpen])
  function selectTask(task: Task, hit = '') {
    setActiveId(task.id); setProjectId(task.projectId); setMenu(null); setNativeOpen(false); setExpanded(false); setSearchText(hit)
  }
  function selectProject(item: Project) { setProjectId(item.id); setActiveId(null); setNativeOpen(false); setExpanded(false); setMenu(null); setQuickError('') }
  function home() { setActiveId(null); setProjectId(null); setNativeOpen(false); setExpanded(false); setMenu(null); setQuickError('') }
  async function focusAttention(id: string) {
    const task = data.tasks.find(item => item.id === id) ?? (await refresh())?.tasks.find(item => item.id === id)
    if (task) { setQuery(''); setCollapsed(previous => { const next = new Set(previous); next.delete(task.projectId); return next }); selectTask(task) }
    else notify('暂未找到这个任务，请刷新项目列表。')
  }
  function changeDraft(id: string, text: string) {
    draftVersions.current[id] = (draftVersions.current[id] ?? 0) + 1
    if (text.length) userClearedDrafts.current.delete(id)
    else userClearedDrafts.current.add(id)
    setDrafts(previous => ({ ...previous, [id]: text }))
  }
  function restoreMessage(id: string, turnId: string) {
    const recovery = recoverableMessage(statesRef.current[id] ?? null)
    if (!recovery || recovery.id !== turnId || operations.current.has(id)) return
    // Even whitespace or an edit made while a submit was pending is a new draft, never disposable.
    draftVersions.current[id] = (draftVersions.current[id] ?? 0) + 1
    userClearedDrafts.current.delete(id)
    setDrafts(previous => previous[id]?.length ? previous : { ...previous, [id]: recovery.text })
  }
  async function submitTask(id: string, text: string) {
    if (!chat || manualIds.has(id) || !text.trim() || operations.current.has(id) || isAdapterOccupied(statesRef.current[id] ?? null)) return
    const draftVersion = draftVersions.current[id] ?? 0
    invalidateState(id)
    operations.current.add(id); setBusyIds(ids => new Set(ids).add(id)); setTaskError(id, '')
    try {
      if (!chat.submit) throw new Error('自动发送接口未连接，请重新检测；消息未发送到原生工具。')
      await chat.submit(id, text)
      if ((draftVersions.current[id] ?? 0) === draftVersion) userClearedDrafts.current.delete(id)
      setDrafts(previous => (draftVersions.current[id] ?? 0) === draftVersion && previous[id] === text ? { ...previous, [id]: '' } : previous)
      await readState(id); void refreshAttention()
      } catch (error) { setTaskError(id, errorText(error)); await readState(id); void refreshAttention() }
    finally { operations.current.delete(id); setBusyIds(ids => { const next = new Set(ids); next.delete(id); return next }) }
  }
  async function sendQuick() {
    const text = quickDraft
    if (!text.trim() || quickLock.current || !available || !chat) return
    quickLock.current = true; setQuickBusy(true); setQuickError('')
    let createdId: string | null = null
    try {
      const previous = quickCreated.current
      const created = previous && previous.context === quickContext && previous.text === text ? previous : {
        ...(project ? await bridge.newTask(project.id, taskTitle(), true) : await chat.quickTask(taskTitle())), context: quickContext, text
      }
      quickCreated.current = created; createdId = created.id
      setDrafts(values => ({ ...values, [created.id]: text }))
      const list = await refresh()
      const task = list?.tasks.find(item => item.id === created.id)
      if (!task) throw new Error('任务已创建，但列表暂未刷新。点击发送重试只会刷新该任务，不会重复创建。')
      selectTask(task)
      // The single submit below owns this first message. Selecting/refreshing never sends or starts it.
      await submitTask(created.id, text)
      quickCreated.current = null
      setQuickDrafts(values => values[quickContext] === text ? { ...values, [quickContext]: '' } : values)
    } catch (error) {
      setQuickError(errorText(error)); if (createdId) setTaskError(createdId, errorText(error))
    } finally { quickLock.current = false; setQuickBusy(false) }
  }
  async function adapterAction(id: string, key: string, action: () => Promise<unknown>) {
    const operation = `${id}:${key}`
    if (operations.current.has(operation) || manualIds.has(id)) return
    invalidateState(id)
    operations.current.add(operation); setActionKeys(keys => new Set(keys).add(operation)); setTaskError(id, '')
    try { await action(); await readState(id); await refreshAttention() }
    catch (error) { setTaskError(id, errorText(error)); await readState(id); if (activeRef.current !== id) notify(errorText(error)) }
    finally { operations.current.delete(operation); setActionKeys(keys => { const next = new Set(keys); next.delete(operation); return next }) }
  }
  function openNative(id = activeId) {
    if (!id || !manualIds.has(id) || !registry || !chatStates[id]?.running) return
    registry.get(id); setOpenedIds(ids => ids.includes(id) ? ids : [...ids, id])
    if (activeRef.current === id) setNativeOpen(true)
  }
  async function startManual() {
    if (!active || !manualIds.has(active.id) || !chat || operations.current.has(active.id)) return
    const id = active.id
    operations.current.add(id); setBusyIds(ids => new Set(ids).add(id)); setTaskError(id, '')
    try {
      if (!configured) { setDialog({ kind: 'settings' }); return }
      const state = await chat.start(id); saveState(id, state)
      if (!state.running) throw new Error('自定义工具未启动，请在高级设置检查程序与参数。')
      if (activeRef.current === id) { registry?.get(id); setOpenedIds(ids => ids.includes(id) ? ids : [...ids, id]); setNativeOpen(true) }
    } catch (error) { setTaskError(id, errorText(error)) }
    finally { operations.current.delete(id); setBusyIds(ids => { const next = new Set(ids); next.delete(id); return next }) }
  }
  async function newManualTask(id: string) {
    const result = await bridge.newTask(id, '手动工具 · 独立终端', true)
    const next = new Set(manualIds).add(result.id)
    localStorage.setItem(manualStorage, JSON.stringify([...next])); setManualIds(next)
    const list = await refresh(), task = list?.tasks.find(item => item.id === result.id)
    if (task) selectTask(task)
  }
  const normalized = query.trim().toLocaleLowerCase()
  const groups = data.projects.map(item => {
    const all = data.tasks.filter(task => task.projectId === item.id)
    const projectMatches = `${item.name} ${item.path}`.toLocaleLowerCase().includes(normalized)
    const tasks = !normalized || projectMatches ? all : all.filter(task => `${task.title} ${task.cwd}`.toLocaleLowerCase().includes(normalized))
    return { project: item, all, tasks }
  }).filter(group => !normalized || group.tasks.length || `${group.project.name} ${group.project.path}`.toLocaleLowerCase().includes(normalized))
  const alerts = attention.filter(item => item.count > 0 && !manualIds.has(item.id))
  function actionMenu(key: string, item: Project | Task, isTask: boolean) {
    return <div className="menu-anchor" data-menu-root><button className="icon-btn sm row-menu" aria-label={isTask ? '任务操作' : '项目操作'} aria-expanded={menu === key} data-testid={isTask ? 'task-menu' : 'project-menu'} onClick={event => { event.stopPropagation(); setMenu(menu === key ? null : key) }}><MoreHorizontal size={16} /></button>{menu === key && <div className="action-menu" role="menu">{isTask ? <><button role="menuitem" data-testid="task-rename" onClick={() => { setDialog({ kind: 'rename', task: item as Task }); setMenu(null) }}><Pencil size={14} />重命名任务</button><button role="menuitem" className="danger" data-testid="task-remove" onClick={() => { setDialog({ kind: 'remove-task', task: item as Task }); setMenu(null) }}><Trash2 size={14} />从列表移除</button></> : <><button role="menuitem" onClick={() => showNew(item.id)}><Plus size={14} />在此项目新建任务</button><button role="menuitem" className="danger" data-testid="project-remove" onClick={() => { setDialog({ kind: 'remove-project', project: item as Project }); setMenu(null) }}><Trash2 size={14} />从列表移除项目</button></>}</div>}</div>
  }
  const deciding = new Set(currentState?.adapter?.pending.filter(request => actionKeys.has(`${activeId}:decide:${request.id}`)).map(request => request.id) ?? [])
  return <div className={`app ${expanded && nativeOpen && manual ? 'terminal-focused' : ''}`} data-testid="desk-app">
    <aside className="sidebar" data-testid="sidebar" inert={importOpen}>
      <div className="sidebar-titlebar drag"><span className="brand-mark"><MessageSquare size={16} /></span><strong>DeskCode</strong></div>
      <div className="side-section"><button className="new-btn" data-testid="new-task" data-tip="主动新建任务 · ⌘N / Ctrl+N；也可在首页直接发送" onClick={() => showNew()} disabled={!ready}><Plus size={16} />新建任务<span className="shortcut">⌘ / Ctrl N</span></button>
      <label className="search"><Search size={14} /><input ref={searchRef} aria-label="搜索任务与历史" data-testid="task-search" placeholder="搜索任务与历史…" value={query} onChange={event => setQuery(event.target.value)} /><button aria-label="清空搜索" hidden={!query} onClick={() => setQuery('')}><X size={13} /></button></label><button className={`home-link ${!active && !project ? 'on' : ''}`} data-testid="home" onClick={home}><Home size={15} />首页</button></div>
      {(alerts.length > 0 || attentionError) && <section className="attention-list" aria-label="后台任务待处理" data-testid="attention-list"><div className="attention-heading"><Bell size={12} />待你处理 <span>{alerts.reduce((sum, item) => sum + item.count, 0)}</span></div>{alerts.map(item => <button className="attention-item" data-testid="attention" data-task-id={item.id} data-kind={item.kind} key={`${item.id}:${item.kind}`} onClick={() => void focusAttention(item.id)}><span className="attention-dot" /><span><strong>{data.tasks.find(task => task.id === item.id)?.title ?? '后台任务'}</strong><small>{item.kind === 'permission' ? `等待授权 · ${item.count}` : '需要登录'}</small></span><ChevronRight size={12} /></button>)}{attentionError && <button className="attention-failure" data-testid="attention-retry" title={attentionError} onClick={() => void refreshAttention()}>提醒读取失败，点击重试</button>}</section>}
      <div className="side-list-heading"><span>项目与任务</span><button className="icon-btn sm" data-testid="add-project" aria-label="添加项目" disabled={adding || !ready} onClick={() => void addProject()}><FolderPlus size={15} /></button></div>
      <button className="sidebar-import-open" data-testid="import-open" data-source="sidebar" disabled={adding || !!dialog} onClick={openImport}><FolderPlus size={14} />从已有目录导入</button>
      <div className="task-scroll">{!ready && <div className="side-empty">正在读取项目…</div>}{ready && !data.projects.length && <div className="side-empty">直接在右侧描述需求，<br />自动创建第一个任务。<br /><button className="project-empty" onClick={() => void addProject()}>或添加已有项目文件夹</button></div>}{ready && normalized && !groups.length && <div className="side-empty">没有匹配的项目或任务</div>}
      {groups.map(group => { const item = group.project, folded = collapsed.has(item.id) && !normalized
        return <div className="project-group" key={item.id} data-project-id={item.id} data-testid="project-group"><div className={`project-row ${project?.id === item.id ? 'selected' : ''}`}><button className="fold-button" aria-label={folded ? '展开项目任务' : '收起项目任务'} aria-expanded={!folded} onClick={() => setCollapsed(previous => { const next = new Set(previous); next.has(item.id) ? next.delete(item.id) : next.add(item.id); return next })}>{folded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</button><button className="project-select" data-testid="project-select" title={item.path} onClick={() => selectProject(item)}><Folder size={14} /><span>{item.name}</span><small>{group.all.length}</small></button>{actionMenu(`project:${item.id}`, item, false)}</div>{!folded && <div className="project-tasks">{group.tasks.map(task => { const count = alerts.filter(item => item.id === task.id).reduce((sum, item) => sum + item.count, 0); return <div className={`task-row ${task.id === activeId ? 'on' : ''}`} key={task.id} data-task-id={task.id}><button className="task-select" data-testid="task-select" title={task.cwd} aria-current={task.id === activeId ? 'page' : undefined} onClick={() => selectTask(task)}><span className={`task-dot ${chatStates[task.id]?.running ? 'running' : 'waiting'}`} /><span className="task-label">{manualIds.has(task.id) && <SquareTerminal size={11} />}{task.title}</span>{count > 0 && <span className="task-attention" data-testid="task-attention" aria-label={`${count} 项待处理`}>{count}</span>}</button>{actionMenu(`task:${task.id}`, task, true)}</div> })}{!group.tasks.length && !normalized && <button className="project-empty" onClick={() => showNew(item.id)}>＋ 创建第一个任务</button>}</div>}</div>
      })}
      {normalized && <section className="history-results" data-testid="history-results" aria-label="历史搜索结果"><div className="history-heading">对话历史{searching && <small>搜索中…</small>}</div>{results.map((result, index) => { const task = data.tasks.find(item => item.id === result.id); return <button className="history-result" data-testid="history-result" key={`${result.id}-${index}`} disabled={!task} onClick={() => { if (task) selectTask(task, query.trim()) }}><strong>{task?.title ?? '任务记录'}</strong><span>{result.text}</span></button> })}{!searching && !results.length && !searchError && <div className="side-empty">没有匹配的对话记录</div>}{searchError && <div className="history-error" role="alert">{searchError}</div>}</section>}
      </div><div className="side-foot"><div><strong>DeskCode</strong><span data-testid="app-version">v{data.version}</span></div><div className="side-foot-actions"><button className="icon-btn" aria-label="高级设置" data-testid="settings-open" data-tip="高级设置：独立手动工具，不影响自动对话" onClick={() => setDialog({ kind: 'settings' })}><Settings size={16} /></button><button className="icon-btn" aria-label="使用提示" data-testid="keyboard-help" onClick={() => setDialog({ kind: 'help' })}><CircleHelp size={16} /></button></div></div>
    </aside>
    <main className="main" inert={importOpen}><header className="topbar drag"><div className="breadcrumbs">{active ? <><span>{project?.name ?? '项目'}</span><ChevronRight size={13} /><h1>{active.title}</h1></> : <><span>{project ? '项目' : '工作空间'}</span><ChevronRight size={13} /><h1>{project?.name ?? '首页'}</h1></>}</div><div className="topbar-actions">{active && <span className={`chat-status ${currentState?.running ? 'running' : ''}`} data-testid="chat-status">{chatLoading ? '读取中' : manual ? '独立手动工具' : currentState?.adapter ? phaseLabels[currentState.adapter.phase] : '自动模式'}</span>}{manual && <button className="btn sm ghost" data-testid="native-toggle" disabled={!currentState?.running} onClick={() => { if (nativeOpen) { setNativeOpen(false); setExpanded(false) } else openNative() }}><SquareTerminal size={14} />手动终端</button>}<button className="icon-btn sm" data-testid="right-toggle" aria-label={rightOpen ? '收起文件与服务' : '显示文件与服务'} aria-expanded={rightOpen} onClick={() => setRightOpen(value => !value)}><PanelRight size={15} /></button></div></header>
      {loadError && <div className="load-error" role="alert" data-testid="load-error"><span>{loadError}</span><button className="btn sm" onClick={() => void refresh()}><RefreshCw size={13} />重试</button></div>}
      {!manual && <div className={`adapter-detection ${detection?.available ? 'available' : 'unavailable'}`} data-testid="adapter-detection" role="status">{detecting ? <LoaderCircle size={13} className="spin" /> : <span className="detection-dot" />}<span>{detecting ? '正在检测本机自动模块…' : detection?.available ? '自动模式已就绪 · 无需配置' : detection?.message || '正在准备自动模式…'}</span><button data-testid="adapter-redetect" disabled={detecting} onClick={() => void detect()}><RefreshCw size={12} />重新检测</button></div>}
      <div className="workspace-content">
      {!active && <div className="welcome" data-testid="home-view"><div className="welcome-main"><div className="welcome-symbol"><MessageSquare size={30} strokeWidth={1.5} /></div><div className="eyebrow">DESKCODE · 自动对话工作台</div><h2>{project ? `在${project.name}中，开始工作。` : '把想法，变成作品。'}</h2><p>{project ? '在此项目下创建独立任务；不会自动复制已有文件。' : '直接描述想完成的事，自动创建任务并开始。'}<br />登录、授权和结果，都会在对话中呈现。</p>{project && <><div className="welcome-path" title={project.path}>{project.path}</div><p className="project-directory-hint">要修改已有文件，请点击“手动创建任务”并选择“项目根目录”。</p></>}
      <div className="home-quick-composer chat-composer"><textarea ref={quickInput} autoFocus data-testid="home-quick-input" aria-label={project ? '项目新任务需求' : '新任务需求'} placeholder="例如：帮我做一个简洁的个人作品集页面…" rows={4} value={quickDraft} onChange={event => setQuickDrafts(values => ({ ...values, [quickContext]: event.target.value }))} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void sendQuick() } }} /><div className="composer-bottom"><span>{quickBusy ? '正在创建并提交…' : 'Enter 发送 · Shift+Enter 换行'}</span><button className="home-send" data-testid="home-quick-send" aria-label="创建任务并发送" disabled={!quickDraft.trim() || quickBusy || !available} onClick={() => void sendQuick()}>{quickBusy ? <LoaderCircle size={15} className="spin" /> : <ArrowUp size={15} />}<span>{quickBusy ? '处理中' : '发送'}</span></button></div></div>
      {quickError && <div className="form-error" data-testid="home-quick-error" role="alert">{quickError}</div>}
      <div className="welcome-actions"><button className="btn ghost" data-testid="home-new-task" disabled={!ready} onClick={() => showNew()}><Plus size={15} />手动创建任务</button><button className="btn ghost" disabled={adding || !ready} onClick={() => void addProject()}><FolderPlus size={15} />添加已有项目</button><button className="btn ghost" data-testid="import-open" data-source="home" disabled={adding || !!dialog} onClick={openImport}><FolderPlus size={15} />从已有目录导入</button></div><div className="welcome-notice"><span className="notice-dot" /><div><strong>发送一次，自动开始；授权始终由你决定</strong><span>无需命名、配置或原生检查。切换任务不停止后台工作，待处理事项会显示在左侧。不会自动重放历史消息。</span></div></div></div>
      {project && <div className="project-overview"><div className="overview-head"><span>项目任务</span><small>{data.tasks.filter(task => task.projectId === project.id).length} 个</small></div>{data.tasks.filter(task => task.projectId === project.id).map(task => <button key={task.id} className="overview-task" onClick={() => selectTask(task)}><MessageSquare size={15} /><span>{task.title}<small>{task.cwd}</small></span><ArrowUpRight size={14} /></button>)}{!data.tasks.some(task => task.projectId === project.id) && <div className="panel-empty">输入第一条需求，即可在此项目开始。</div>}</div>}<div className="welcome-bottom"><span>本机工作目录</span><span>图形登录与授权</span><span>无需网络加载界面</span></div></div>}
      {active && !manual && <ChatPane key={active.id} task={active} state={currentState} loading={chatLoading} error={chatErrors[active.id] ?? ''} available={available} busy={busy} draft={drafts[active.id] ?? ''} onDraft={text => changeDraft(active.id, text)} onRestore={turnId => restoreMessage(active.id, turnId)} onSend={() => { if (available && !isAdapterOccupied(currentState)) void submitTask(active.id, drafts[active.id] ?? '') }} onRetry={() => { void readState(active.id, true); void detect(); void refreshAttention() }} onStop={() => void adapterAction(active.id, 'stop', () => Promise.resolve(bridge.stop(active.id)))} stopping={actionKeys.has(`${active.id}:stop`)} onDecide={(requestId, allow) => void adapterAction(active.id, `decide:${requestId}`, () => chat.decide(active.id, requestId, allow))} deciding={deciding} onLogin={() => void adapterAction(active.id, 'login', () => chat.login(active.id))} onCancelLogin={() => void adapterAction(active.id, 'cancel-login', () => chat.cancelLogin(active.id))} loginBusy={actionKeys.has(`${active.id}:login`)} cancelBusy={actionKeys.has(`${active.id}:cancel-login`)} searchText={searchText} />}
      {active && manual && !(expanded && nativeOpen) && <section className="manual-tool-view" data-testid="manual-tool-view"><SquareTerminal size={30} /><h2>独立手动工具</h2><p>这里仅操作高级设置中的自定义程序，与自动对话隔离。<br />输入、登录和授权都在下方原生终端手动完成。</p><button className="btn" data-testid="manual-tool-start" disabled={busy || chatLoading} onClick={() => currentState?.running ? openNative() : void startManual()}>{busy ? '正在启动…' : currentState?.running ? '打开手动终端' : '启动自定义工具'}</button><button className="btn ghost" onClick={home}>返回自动对话首页</button>{chatErrors[active.id] && <div className="form-error" role="alert">{chatErrors[active.id]}</div>}</section>}
      <div className={`native-drawer ${expanded ? 'expanded' : ''}`} hidden={!nativeOpen || !active || !manual} data-testid="native-drawer" aria-label="高级手动工具终端">{openedIds.filter(id => manualIds.has(id)).map(id => { const task = data.tasks.find(item => item.id === id), session = registry?.peek(id); return task && session ? <TerminalPane key={id} task={task} session={session} active={nativeOpen && manual && id === activeId} expanded={expanded} onExpand={() => setExpanded(value => !value)} onClose={() => { setNativeOpen(false); setExpanded(false) }} onStarted={() => { void readState(id); notify('独立手动工具已重新启动，不会发送任何自动对话或草稿。') }} onError={notify} /> : null })}</div>
      </div>
      {active && <div className="cwd-strip" title={active.cwd} data-testid="task-cwd"><Folder size={12} /><span>{active.cwd}</span><button className="icon-btn sm" aria-label="打开任务目录" data-testid="chat-reveal" onClick={() => void Promise.resolve(bridge.reveal(active.id)).catch(error => notify(errorText(error)))}><FolderPlus size={12} /></button><span className="cwd-note">{project?.path === active.cwd ? '项目目录 · 共用文件' : '独立任务目录 · 非安全沙箱'}</span></div>}
    </main>
    <aside className="extras-rail" hidden={!rightOpen} inert={importOpen} data-testid="extras-panel" aria-label="本次文件、预览与服务"><ExtrasPanel taskId={active?.id ?? null} projectPath={project?.path ?? null} cwd={active?.cwd ?? null} /></aside>
    {dialog && <AppDialog key={dialog.kind + ('task' in dialog ? dialog.task.id : 'projectId' in dialog ? dialog.projectId : '')} dialog={dialog} projects={data.projects} tasks={data.tasks} registry={registry} chatStates={chatStates} settings={settings} settingsError={settingsError} onConfigured={refreshSettings} onManual={newManualTask} onClose={closeDialog} onNew={async id => { const result = await refresh(); const task = result?.tasks.find(item => item.id === id); if (task) selectTask(task) }} onRemoved={async ids => { ids.forEach(id => registry?.remove(id)); setOpenedIds(previous => previous.filter(id => !ids.includes(id))); if (activeId && ids.includes(activeId)) { setActiveId(null); setNativeOpen(false); setExpanded(false) } await refresh() }} onRefresh={async () => { await refresh() }} />}
    {importOpen && !dialog && <DirectoryImportDialog projects={data.projects} returnFocus={importOpener.current} onClose={closeImport} onImported={refreshImported} />}
    {toast && <div className="toast" role="status" data-testid="toast">{toast}</div>}<TooltipLayer />
  </div>
}

function AppDialog({ dialog, projects, tasks, registry, chatStates, settings, settingsError, onConfigured, onManual, onClose, onNew, onRemoved, onRefresh }: {
  dialog: NonNullable<Dialog>; projects: Project[]; tasks: Task[]; registry: TerminalRegistry | null; chatStates: Record<string, ChatState>; settings: ChatSettings | null; settingsError: string
  onConfigured: () => Promise<void>; onManual: (projectId: string) => Promise<void>; onClose: () => void; onNew: (id: string) => Promise<void>; onRemoved: (ids: string[]) => Promise<void>; onRefresh: () => Promise<void>
}) {
  const [title, setTitle] = useState(dialog.kind === 'rename' ? dialog.task.title : '')
  const [projectId, setProjectId] = useState(dialog.kind === 'new' ? dialog.projectId : projects[0]?.id ?? '')
  const [isolated, setIsolated] = useState(true)
  const [executable, setExecutable] = useState(settings?.executable ?? '')
  const [argsText, setArgsText] = useState(settings?.args.join('\n') ?? '')
  const [settingsEdited, setSettingsEdited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stopFirst, setStopFirst] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const affected = dialog.kind === 'remove-task' ? [dialog.task] : dialog.kind === 'remove-project' ? tasks.filter(task => task.projectId === dialog.project.id) : []
  const projectHasTasks = dialog.kind === 'remove-project' && affected.length > 0
  const running = dialog.kind === 'remove-task' ? affected.filter(task => chatStates[task.id]?.running || ['running', 'opening'].includes(registry?.peek(task.id)?.getSnapshot().phase ?? '')) : []
  useEffect(() => { if (!settingsEdited && settings) { setExecutable(settings.executable); setArgsText(settings.args.join('\n')) } }, [settings, settingsEdited])
  // 初始定位与还焦仅属于弹窗的打开/关闭；待办轮询、编辑或保存状态都不应移动光标。
  useLayoutEffect(() => {
    const modal = box.current
    if (!modal) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const initial = titleInput.current ?? modal.querySelector<HTMLElement>('input:not([type="radio"]):not(:disabled), select:not(:disabled)') ?? modal.querySelector<HTMLElement>('button:not(:disabled)')
    initial?.focus({ preventScroll: true })
    return () => {
      // 创建成功后的任务输入框可能已接管焦点，不要再将其拉回侧栏。
      if (opener?.isConnected && (modal.contains(document.activeElement) || document.activeElement === document.body)) opener.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() }
      if (event.key === 'Tab') {
        const nodes = Array.from(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])
        const first = nodes[0], last = nodes[nodes.length - 1]
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [busy, onClose])
  async function saveCustom() {
    if (!executable.trim()) throw new Error('请填写自定义工具的程序名称或完整路径，不能只填参数。')
    if (!window.desk?.chat) throw new Error('高级工具接口未连接。')
    await window.desk.chat.configure(executable.trim(), argsText.split(/\r?\n/).filter(value => value.length > 0)); await onConfigured()
  }
  async function createManual() {
    if (busy || !projectId) return
    setBusy(true); setError('')
    try { await saveCustom(); await onManual(projectId); onClose() }
    catch (failure) { setError(errorText(failure)) } finally { setBusy(false) }
  }
  async function submit() {
    if (busy) return
    setError('')
    if ((dialog.kind === 'new' || dialog.kind === 'rename') && !title.trim()) { setError('请填写任务名称'); return }
    if (running.length && !stopFirst) { setError('请先确认停止活动程序，不能静默移除运行中的任务'); return }
    if (projectHasTasks) { setError('请先逐个移除项目下的任务记录，再移除项目；工作目录与文件均保留'); return }
    setBusy(true)
    try {
      if (dialog.kind === 'new') { const result = await window.desk.newTask(projectId, title.trim(), isolated); await onNew(result.id) }
      else if (dialog.kind === 'rename') { await window.desk.renameTask(dialog.task.id, title.trim()); await onRefresh() }
      else if (dialog.kind === 'settings') await saveCustom()
      else if (dialog.kind === 'remove-task' || dialog.kind === 'remove-project') {
        for (const task of running) {
          const session = registry?.peek(task.id)
          if (session?.getSnapshot().phase === 'opening') throw new Error('手动工具正在连接，请等待完成后再移除')
          await window.desk.stop(task.id); session?.exited(null)
        }
        if (dialog.kind === 'remove-task') await window.desk.removeTask(dialog.task.id)
        else await window.desk.removeProject(dialog.project.id)
        await onRemoved(affected.map(task => task.id))
      }
      onClose()
    } catch (failure) { setError(errorText(failure)) } finally { setBusy(false) }
  }
  const heading = dialog.kind === 'new' ? '新建任务' : dialog.kind === 'rename' ? '重命名任务' : dialog.kind === 'remove-task' ? '从列表移除任务' : dialog.kind === 'remove-project' ? '从列表移除项目' : dialog.kind === 'settings' ? '高级设置 · 独立手动工具' : '使用提示'
  return <div className="modal-mask" onPointerDown={event => { if (event.target === event.currentTarget && !busy) onClose() }}><div ref={box} className="modal" role="dialog" aria-modal="true" aria-labelledby="dialog-heading" data-testid={`dialog-${dialog.kind}`}><div className="modal-head"><h2 id="dialog-heading">{heading}</h2><button className="icon-btn" aria-label="关闭对话框" disabled={busy} onClick={onClose}><X size={17} /></button></div><form onSubmit={event => { event.preventDefault(); void submit() }} onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault() }}><div className="modal-body">
    {dialog.kind === 'settings' && <><p className="settings-intro"><strong>自动对话无需这里的配置。</strong>仅供需要自行操作原生终端的高级用户。旧自定义设置保留；不会主动切换，不会将自动消息发送给此程序。</p>{settingsError && <div className="form-error" data-testid="settings-error">{settingsError}</div>}<label className="field-label">自定义可执行程序<input className="input mono" data-testid="settings-executable" aria-label="自定义可执行程序" value={executable} placeholder="my-assistant 或 /path/to/my-assistant" disabled={busy} onChange={event => { setSettingsEdited(true); setExecutable(event.target.value) }} /></label><p className="field-hint">仅填写已安装的程序名称或完整路径，不填写整行 shell 命令。保存不代表安装或登录成功。</p><label className="field-label">启动参数 <span className="optional">可选 · 每行一个参数</span><textarea className="input mono settings-args" data-testid="settings-args" aria-label="启动参数，每行一个" value={argsText} placeholder={'--option\nvalue'} rows={3} disabled={busy} onChange={event => { setSettingsEdited(true); setArgsText(event.target.value) }} /></label><div className="settings-steps"><strong>与自动对话隔离</strong><p>自定义程序只在新建的独立手动任务内运行。创建后仍须点击“启动自定义工具”，所有输入由你在原生终端手动完成。</p>{projects.length > 0 ? <><label className="field-label">手动工具所属项目<select className="input" data-testid="manual-tool-project" value={projectId} disabled={busy} onChange={event => setProjectId(event.target.value)}>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label><button type="button" className="btn" data-testid="manual-tool-create" disabled={busy || !executable.trim() || !projectId} onClick={() => void createManual()}><SquareTerminal size={14} />保存并创建独立手动任务</button></> : <p>请先在侧栏添加项目，或在首页创建自动任务后，再创建独立手动任务。</p>}</div><p className="form-note">保存不会启动程序，也不影响默认自动模块。安装、登录、模型及费用由工具自身管理；DeskCode 不自动同意授权。</p></>}
    {dialog.kind === 'new' && <label className="field-label">所属项目<select className="input" data-testid="new-task-project" value={projectId} disabled={busy} onChange={event => setProjectId(event.target.value)}>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>}
    {(dialog.kind === 'new' || dialog.kind === 'rename') && <label className="field-label">任务名称<input ref={titleInput} className="input" data-testid="task-title-input" value={title} placeholder="例如：做一个产品页面" maxLength={100} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>}
    {dialog.kind === 'new' && <><div className="field-label">工作目录</div><div className="directory-options"><label className={isolated ? 'on' : ''}><input type="radio" name="directory-mode" checked={isolated} data-testid="new-task-isolated" disabled={busy} onChange={() => setIsolated(true)} /><span><strong>独立任务目录 <small>默认</small></strong><span>项目内单独的新文件夹，不自动复制已有文件</span></span></label><label className={!isolated ? 'on' : ''}><input type="radio" name="directory-mode" checked={!isolated} data-testid="new-task-root" disabled={busy} onChange={() => setIsolated(false)} /><span><strong>项目根目录</strong><span>修改已有项目时显式选择；直接操作共用文件</span></span></label></div><p className="form-note">创建后直接对话，发送时自动启动。目录隔离用于整理文件，不是安全沙箱。要修改已有项目文件，请选择“项目根目录”。</p></>}
    {(dialog.kind === 'remove-task' || dialog.kind === 'remove-project') && <><p>确定移除“{dialog.kind === 'remove-task' ? dialog.task.title : dialog.project.name}”？</p><div className="remove-warning"><strong>仅从 DeskCode 列表移除，不删除任何文件。</strong><span>{dialog.kind === 'remove-project' ? affected.length ? `项目下还有 ${affected.length} 个任务，请先逐个移除任务记录。` : '项目已无任务，可安全移除列表记录。' : '以后可以重新添加项目或创建任务。'}</span></div>{running.length > 0 && <label className="stop-confirm"><input type="checkbox" data-testid="remove-stop-confirm" checked={stopFirst} disabled={busy} onChange={event => setStopFirst(event.target.checked)} /><span>我确认先停止 {running.length} 个活动程序，再从列表移除</span></label>}<p className="form-note">如果提示仍在运行，请先打开任务并停止。</p></>}
    {dialog.kind === 'help' && <div className="help-content"><p>在首页直接描述需求，点击一次发送，即会创建独立任务并提交。无需配置、命名或先打开原生界面。自动模块不可用时可点击“重新检测”；不会悄悄发送到旧工具或普通 shell。</p><p>登录与权限仅由结构化任务状态生成图形卡片；普通消息文字不代表授权请求。可以允许、拒绝、取消登录或停止任务；密码和密钥不应发到对话中。后台任务等待处理时，左侧会持续显示可点击提醒。</p><dl><dt>⌘N / Ctrl+N</dt><dd>主动新建任务</dd><dt>⌘⇧N / Ctrl+Shift+N</dt><dd>添加项目</dd><dt>⌘K / Ctrl+K</dt><dd>搜索任务与历史</dd><dt>⌘, / Ctrl+,</dt><dd>高级设置</dd><dt>Enter / Shift+Enter</dt><dd>发送 / 换行</dd></dl><p>首页任务使用默认工作区。项目主页快捷输入会在该项目下创建独立任务目录；要修改现有项目文件，请主动新建任务并明确选择“项目根目录”。独立目录不复制项目文件，也不是安全沙箱。</p><p>切换任务、返回首页不会停止后台工作。旧可读历史保留，但不代表自动模式回复；重开应用不自动启动历史任务，不会自动重放旧需求。自定义工具保留在高级设置，仅用于独立手动任务。</p></div>}
    {error && <div className="form-error" role="alert" data-testid="dialog-error">{error}</div>}
    </div><div className="modal-foot"><button type="button" className="btn" disabled={busy} onClick={onClose}>{dialog.kind === 'help' ? '知道了' : '取消'}</button>{dialog.kind !== 'help' && <button type="submit" className={`btn ${dialog.kind.startsWith('remove') ? 'danger' : 'primary'}`} data-testid="dialog-submit" disabled={busy || projectHasTasks || (running.length > 0 && !stopFirst)}>{busy ? '处理中…' : dialog.kind === 'new' ? '创建任务' : dialog.kind === 'rename' ? '保存名称' : dialog.kind === 'settings' ? '仅保存手动工具设置' : running.length ? '停止并移除' : '从列表移除'}</button>}</div></form></div></div>
}
