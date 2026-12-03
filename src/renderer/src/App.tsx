import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderPlus, Home, MoreHorizontal, Plus, Search, MessageSquare, X, ArrowUpRight, CircleHelp, RefreshCw, Pencil, Trash2, Settings, Play, SquareTerminal, PanelRight } from 'lucide-react'
import { ExtrasPanel } from './ExtrasPanel'
import { ChatPane } from './ChatPane'
import { TooltipLayer } from './components/TooltipLayer'
import { TerminalPane } from './TerminalPane'
import { TerminalRegistry } from './terminal'
import { errorText, type ChatSettings, type ChatState, type DeskList, type Project, type Task } from './desk'

type Dialog = { kind: 'new'; projectId: string } | { kind: 'rename'; task: Task } | { kind: 'remove-task'; task: Task } | { kind: 'remove-project'; project: Project } | { kind: 'help' } | { kind: 'settings' } | null
const empty: DeskList = { projects: [], tasks: [], version: '0.4.0' }

export default function App() {
  const [data, setData] = useState<DeskList>(empty)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [openedIds, setOpenedIds] = useState<string[]>([])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Array<{ id: string; text: string }>>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchText, setSearchText] = useState('')
  const [dialog, setDialog] = useState<Dialog>(null)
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
  const [chatError, setChatError] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const [checkIds, setCheckIds] = useState<Set<string>>(new Set())
  const searchRef = useRef<HTMLInputElement>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const refreshSeq = useRef(0)
  const activeRef = useRef<string | null>(activeId)
  const operations = useRef(new Set<string>())
  activeRef.current = activeId
  const notify = useCallback((message: string) => { clearTimeout(toastTimer.current); setToast(message); toastTimer.current = setTimeout(() => setToast(''), 6500) }, [])
  const bridge = window.desk
  const chat = bridge?.chat
  const registry = useMemo(() => bridge ? new TerminalRegistry(bridge, notify) : null, [bridge, notify])
  const configured = !!settings?.executable.trim()
  const refreshSettings = useCallback(async () => {
    try {
      if (!chat) throw new Error('聊天接口未连接，请使用新版 DeskCode 桌面应用。')
      setSettings(await chat.settings()); setSettingsError('')
    } catch (error) { setSettingsError(errorText(error)) }
  }, [chat])
  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current
    try {
      if (!bridge) throw new Error('未连接桌面接口，请在 DeskCode 桌面应用中打开此页面。')
      const result = await bridge.list()
      if (seq !== refreshSeq.current) return
      setData(result); setLoadError(''); setReady(true)
    } catch (error) { if (seq === refreshSeq.current) { setLoadError(errorText(error)); setReady(true) } }
  }, [bridge])
  useEffect(() => {
    registry?.listen(); void refresh(); void refreshSettings()
    const focus = () => { void refresh(); void refreshSettings() }
    window.addEventListener('focus', focus)
    return () => { ++refreshSeq.current; registry?.dispose(); clearTimeout(toastTimer.current); window.removeEventListener('focus', focus) }
  }, [registry, refresh, refreshSettings])
  const saveState = useCallback((id: string, value: ChatState) => setChatStates(previous => {
    const last = previous[id]
    // The fixed chat API is the only source for transcript entries; raw PTY output stays in xterm.
    if (last && JSON.stringify(last) === JSON.stringify(value)) return previous
    return { ...previous, [id]: value }
  }), [])
  const readState = useCallback(async (id: string) => {
    if (!chat) return
    try { const value = await chat.state(id); saveState(id, value); if (activeRef.current === id) setChatError('') }
    catch (error) { if (activeRef.current === id) setChatError(errorText(error)) }
  }, [chat, saveState])
  useEffect(() => {
    if (!activeId || !chat) return
    const id = activeId
    let alive = true, polling = false
    setChatLoading(true); setChatError('')
    void chat.select(id).then(value => { if (alive) saveState(id, value) }).catch(error => { if (alive) setChatError(errorText(error)) }).finally(() => { if (alive) setChatLoading(false) })
    const poll = async () => {
      if (!alive || polling || document.hidden) return
      polling = true
      try { const value = await chat.state(id); if (alive) { saveState(id, value); setChatError('') } }
      catch (error) { if (alive) setChatError(errorText(error)) }
      finally { polling = false }
    }
    const timer = setInterval(() => void poll(), 650)
    return () => { alive = false; clearInterval(timer) }
  }, [activeId, chat, saveState])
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
  const currentState = active ? chatStates[active.id] ?? null : null
  const busy = !!active && busyIds.has(active.id)
  const showNew = useCallback((id?: string) => {
    const selected = id ?? active?.projectId ?? projectId ?? data.projects[0]?.id
    if (!selected) { notify('先添加一个项目文件夹，再创建任务'); return }
    setDialog({ kind: 'new', projectId: selected }); setMenu(null)
  }, [active?.projectId, projectId, data.projects, notify])
  const addProject = useCallback(async () => {
    if (!bridge || adding) return
    setAdding(true)
    try { await bridge.addProject(); await refresh() } catch (error) { notify(errorText(error)) } finally { setAdding(false) }
  }, [bridge, adding, refresh, notify])
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || (!event.ctrlKey && !event.metaKey) || event.altKey || dialog) return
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
  }, [addProject, showNew, dialog])
  function selectTask(task: Task, hit = '') {
    setActiveId(task.id); setProjectId(task.projectId); setMenu(null); setNativeOpen(false); setExpanded(false); setChatError(''); setSearchText(hit)
  }
  function selectProject(item: Project) { setProjectId(item.id); setActiveId(null); setNativeOpen(false); setExpanded(false); setMenu(null) }
  function home() { setActiveId(null); setProjectId(null); setNativeOpen(false); setExpanded(false); setMenu(null) }
  function openNative(id = activeId) {
    if (!id || !registry || !chatStates[id]?.running) return
    registry.get(id)
    setOpenedIds(ids => ids.includes(id) ? ids : [...ids, id])
    if (activeRef.current === id) setNativeOpen(true)
  }
  async function chatAction(send: boolean) {
    if (!active || operations.current.has(active.id)) return
    if (!configured || !chat) { setDialog({ kind: 'settings' }); return }
    const id = active.id, text = drafts[id] ?? ''
    if (send && !text.trim()) return
    if (checkIds.has(id) && send) { openNative(id); notify('请先在原生交互中完成登录或信任检查，再点击“我已检查，可以发送”。草稿仍保留。'); return }
    operations.current.add(id); setBusyIds(ids => new Set(ids).add(id)); setChatError('')
    try {
      const state = await chat.state(id)
      saveState(id, state)
      if (!state.running) {
        const started = await chat.start(id); saveState(id, started)
        if (!started.running) throw new Error('本机工具没有成功启动。请检查可执行程序、参数和任务目录。')
        setCheckIds(ids => new Set(ids).add(id))
        if (activeRef.current === id) {
          registry?.get(id)
          setOpenedIds(ids => ids.includes(id) ? ids : [...ids, id]); setNativeOpen(true)
          await registry?.peek(id)?.open()
        }
        notify('工具已启动，草稿未发送。请在原生交互中检查登录、信任和输入状态，检查完成后再发送。')
        return
      }
      if (!send) { openNative(id); return }
      await chat.send(id, text)
      setDrafts(previous => previous[id] === text ? { ...previous, [id]: '' } : previous)
      await readState(id)
    } catch (error) { if (activeRef.current === id) setChatError(errorText(error)); else notify(errorText(error)) }
    finally { operations.current.delete(id); setBusyIds(ids => { const next = new Set(ids); next.delete(id); return next }) }
  }
  const normalized = query.trim().toLocaleLowerCase()
  const groups = data.projects.map(item => {
    const all = data.tasks.filter(task => task.projectId === item.id)
    const projectMatches = `${item.name} ${item.path}`.toLocaleLowerCase().includes(normalized)
    const tasks = !normalized || projectMatches ? all : all.filter(task => `${task.title} ${task.cwd}`.toLocaleLowerCase().includes(normalized))
    return { project: item, all, tasks }
  }).filter(group => !normalized || group.tasks.length || `${group.project.name} ${group.project.path}`.toLocaleLowerCase().includes(normalized))
  function actionMenu(key: string, item: Project | Task, isTask: boolean) {
    return <div className="menu-anchor" data-menu-root><button className="icon-btn sm row-menu" aria-label={isTask ? '任务操作' : '项目操作'} aria-expanded={menu === key} data-testid={isTask ? 'task-menu' : 'project-menu'} data-tip="改名与移除仅处理任务记录，不删除工作文件" onClick={event => { event.stopPropagation(); setMenu(menu === key ? null : key) }}><MoreHorizontal size={16} /></button>{menu === key && <div className="action-menu" role="menu">{isTask ? <><button role="menuitem" data-testid="task-rename" onClick={() => { setDialog({ kind: 'rename', task: item as Task }); setMenu(null) }}><Pencil size={14} />重命名任务</button><button role="menuitem" className="danger" data-testid="task-remove" onClick={() => { setDialog({ kind: 'remove-task', task: item as Task }); setMenu(null) }}><Trash2 size={14} />从列表移除</button></> : <><button role="menuitem" onClick={() => showNew(item.id)}><Plus size={14} />在此项目新建任务</button><button role="menuitem" className="danger" data-testid="project-remove" onClick={() => { setDialog({ kind: 'remove-project', project: item as Project }); setMenu(null) }}><Trash2 size={14} />从列表移除项目</button></>}</div>}</div>
  }
  return <div className={`app ${expanded && nativeOpen && active ? 'terminal-focused' : ''}`} data-testid="desk-app">
    <aside className="sidebar" data-testid="sidebar">
      <div className="sidebar-titlebar drag"><span className="brand-mark"><MessageSquare size={16} /></span><strong>DeskCode</strong></div>
      <div className="side-section"><button className="new-btn" data-testid="new-task" data-tip="新建任务 · ⌘N / Ctrl+N；默认使用独立任务目录" onClick={() => showNew()} disabled={!ready}><Plus size={16} />新建任务<span className="shortcut">⌘ / Ctrl N</span></button>
      <label className="search"><Search size={14} /><input ref={searchRef} aria-label="搜索任务与历史" data-testid="task-search" placeholder="搜索任务与历史…" value={query} onChange={event => setQuery(event.target.value)} data-tip="搜索项目、任务和已保存对话 · ⌘K / Ctrl+K" />{query && <button aria-label="清空搜索" onClick={() => setQuery('')}><X size={13} /></button>}</label><button className={`home-link ${!active && !project ? 'on' : ''}`} data-testid="home" data-tip="回到首页，后台程序继续运行" onClick={home}><Home size={15} />首页</button></div>
      <div className="side-list-heading"><span>项目与任务</span><button className="icon-btn sm" data-testid="add-project" data-tip="添加已有本机文件夹 · ⌘⇧N / Ctrl+Shift+N" aria-label="添加项目" disabled={adding || !ready} onClick={() => void addProject()}><FolderPlus size={15} /></button></div>
      <div className="task-scroll">{!ready && <div className="side-empty">正在读取项目…</div>}{ready && !data.projects.length && <div className="side-empty">添加本机文件夹为项目，<br />再创建第一个任务。</div>}{ready && normalized && !groups.length && <div className="side-empty">没有匹配的项目或任务</div>}
      {groups.map(group => { const item = group.project, folded = collapsed.has(item.id) && !normalized
        return <div className="project-group" key={item.id} data-project-id={item.id} data-testid="project-group"><div className={`project-row ${project?.id === item.id ? 'selected' : ''}`}><button className="fold-button" data-tip={folded ? '展开项目任务' : '收起项目任务'} aria-label={folded ? '展开项目任务' : '收起项目任务'} aria-expanded={!folded} onClick={() => setCollapsed(previous => { const next = new Set(previous); next.has(item.id) ? next.delete(item.id) : next.add(item.id); return next })}>{folded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</button><button className="project-select" data-testid="project-select" title={item.path} onClick={() => selectProject(item)}><Folder size={14} /><span>{item.name}</span><small>{group.all.length}</small></button>{actionMenu(`project:${item.id}`, item, false)}</div>{!folded && <div className="project-tasks">{group.tasks.map(task => <div className={`task-row ${task.id === activeId ? 'on' : ''}`} key={task.id} data-task-id={task.id}><button className="task-select" data-testid="task-select" title={task.cwd} aria-current={task.id === activeId ? 'page' : undefined} onClick={() => selectTask(task)}><span className={`task-dot ${chatStates[task.id]?.running ? 'running' : 'waiting'}`} title={chatStates[task.id]?.running ? '本机工具运行中' : '查看任务'} /><span>{task.title}</span></button>{actionMenu(`task:${task.id}`, task, true)}</div>)}{!group.tasks.length && !normalized && <button className="project-empty" onClick={() => showNew(item.id)}>＋ 创建第一个任务</button>}</div>}</div>
      })}
      {normalized && <section className="history-results" data-testid="history-results" aria-label="历史搜索结果"><div className="history-heading">对话历史{searching && <small>搜索中…</small>}</div>{results.map((result, index) => { const task = data.tasks.find(item => item.id === result.id); return <button className="history-result" data-testid="history-result" key={`${result.id}-${index}`} disabled={!task} onClick={() => { if (task) selectTask(task, query.trim()) }}><strong>{task?.title ?? '任务记录'}</strong><span>{result.text}</span></button> })}{!searching && !results.length && !searchError && <div className="side-empty">没有匹配的对话记录</div>}{searchError && <div className="history-error" role="alert">{searchError}</div>}</section>}
      </div><div className="side-foot"><div><strong>DeskCode</strong><span data-testid="app-version">v{data.version}</span></div><div className="side-foot-actions"><button className="icon-btn" aria-label="设置" data-testid="settings-open" data-tip="本机工具设置 · 程序和参数分开填写 · ⌘, / Ctrl+," onClick={() => setDialog({ kind: 'settings' })}><Settings size={16} /></button><button className="icon-btn" aria-label="使用提示" data-testid="keyboard-help" data-tip="快捷键、原生交互和上下文说明" onClick={() => setDialog({ kind: 'help' })}><CircleHelp size={16} /></button></div></div>
    </aside>
    <main className="main"><header className="topbar drag"><div className="breadcrumbs">{active ? <><span>{project?.name ?? '项目'}</span><ChevronRight size={13} /><h1>{active.title}</h1></> : <><span>{project ? '项目' : '工作空间'}</span><ChevronRight size={13} /><h1>{project?.name ?? '首页'}</h1></>}</div><div className="topbar-actions">{active && <><span className={`chat-status ${currentState?.running ? 'running' : ''}`} data-testid="chat-status">{chatLoading ? '读取中' : currentState?.running ? '工具运行中' : '未启动'}</span><button className="btn sm ghost" data-testid="chat-start" disabled={busy || chatLoading || !!currentState?.running} data-tip="手动启动已设置的本机工具；不会自动发送草稿或恢复模型上下文" onClick={() => void chatAction(false)}><Play size={12} />开始</button><button className={`btn sm ghost ${nativeOpen ? 'active' : ''}`} data-testid="native-toggle" disabled={!currentState?.running && !nativeOpen} data-tip="登录、信任、授权和全屏界面都在真实原生交互里操作；关闭抽屉不停止程序" onClick={() => { if (nativeOpen) { setNativeOpen(false); setExpanded(false) } else openNative() }}><SquareTerminal size={14} />原生交互</button></>}<button className="icon-btn sm" data-testid="right-toggle" aria-label={rightOpen ? '收起文件与服务' : '显示文件与服务'} aria-expanded={rightOpen} data-tip="切换文件变更、预览与常驻服务面板" onClick={() => setRightOpen(value => !value)}><PanelRight size={15} /></button></div></header>
      {loadError && <div className="load-error" role="alert" data-testid="load-error"><span>{loadError}</span><button className="btn sm" onClick={() => void refresh()}><RefreshCw size={13} />重试</button></div>}
      {settingsError && <div className="load-error" role="alert" data-testid="settings-error"><span>{settingsError}</span><button className="btn sm" onClick={() => void refreshSettings()}>重试连接</button></div>}
      <div className="workspace-content">
      {!active && <div className="welcome" data-testid="home-view"><div className="welcome-main"><div className="welcome-symbol"><MessageSquare size={30} strokeWidth={1.5} /></div><div className="eyebrow">DESKCODE · 本机图形工作台</div><h2>{project ? project.name : '把想法，变成作品。'}</h2><p>左侧整理项目与任务，中间交流需求，<br />右侧查看生成文件、预览和服务。</p>{project && <div className="welcome-path" title={project.path}>{project.path}</div>}
      {!configured && <div className="setup-card" data-testid="setup-required"><strong>① 连接已有本机工具 · 只需设置一次</strong><p>填写你已安装的工具可执行程序，参数另填。无需在终端手写启动命令；没有可执行程序时，不会发送任何需求。</p><button className="btn primary" data-testid="setup-open" onClick={() => setDialog({ kind: 'settings' })}><Settings size={14} />设置本机工具</button></div>}
      <div className="welcome-actions"><button className="btn primary" data-testid="home-new-task" disabled={!ready} onClick={() => showNew()}><Plus size={15} />{configured ? '新建任务' : '② 新建任务'}</button><button className="btn" disabled={adding || !ready} onClick={() => void addProject()}><FolderPlus size={15} />添加项目</button></div><div className="welcome-notice" data-testid="home-no-autostart"><span className="notice-dot" /><div><strong>启动由你决定，切换任务不停止后台程序</strong><span>创建或查看任务不会自动执行。首次发送只启动工具并保留草稿，先检查登录或信任界面，再显式发送。历史不会自动重放；重启进程不等于恢复模型上下文。</span></div></div></div>
      {project && <div className="project-overview"><div className="overview-head"><span>项目任务</span><small>{data.tasks.filter(task => task.projectId === project.id).length} 个</small></div>{data.tasks.filter(task => task.projectId === project.id).map(task => <button key={task.id} className="overview-task" onClick={() => selectTask(task)}><MessageSquare size={15} /><span>{task.title}<small>{task.cwd}</small></span><ArrowUpRight size={14} /></button>)}{!data.tasks.some(task => task.projectId === project.id) && <div className="panel-empty">还没有任务，创建一个开始工作。</div>}</div>}<div className="welcome-bottom"><span>中文对话与历史搜索</span><span>已有本机工具，无模型绑定</span><span>授权始终由你确认</span></div></div>}
      {active && !(expanded && nativeOpen) && <ChatPane key={active.id} task={active} state={currentState} loading={chatLoading} error={chatError} configured={configured} busy={busy} draft={drafts[active.id] ?? ''} onDraft={text => setDrafts(previous => ({ ...previous, [active.id]: text }))} onSend={() => void chatAction(true)} onStart={() => void chatAction(false)} onConfigure={() => setDialog({ kind: 'settings' })} onNative={() => openNative()} onRetry={() => void readState(active.id)} searchText={searchText} needsCheck={checkIds.has(active.id)} onChecked={() => setCheckIds(ids => { const next = new Set(ids); next.delete(active.id); return next })} />}
      <div className={`native-drawer ${expanded ? 'expanded' : ''}`} hidden={!nativeOpen || !active} data-testid="native-drawer" aria-label="原生交互抽屉">{openedIds.map(id => { const task = data.tasks.find(item => item.id === id), session = registry?.peek(id); return task && session ? <TerminalPane key={id} task={task} session={session} active={nativeOpen && id === activeId} expanded={expanded} onExpand={() => setExpanded(value => !value)} onClose={() => { setNativeOpen(false); setExpanded(false) }} onStarted={() => { setCheckIds(ids => new Set(ids).add(id)); void readState(id); notify("新进程已启动；请检查原生输入状态。不会自动恢复上下文或发送草稿。") }} onError={notify} /> : null })}</div>
      </div>
      {active && <div className="cwd-strip" title={active.cwd} data-testid="task-cwd"><Folder size={12} /><span>{active.cwd}</span><button className="icon-btn sm" aria-label="打开任务目录" data-testid="chat-reveal" data-tip="打开实际工作目录；独立目录不自动复制项目文件，也不是安全沙箱" onClick={() => void Promise.resolve(bridge.reveal(active.id)).catch(error => notify(errorText(error)))}><FolderPlus size={12} /></button><span className="cwd-note">{project?.path === active.cwd ? '项目根目录 · 共用文件' : '独立任务目录 · 非安全沙箱'}</span></div>}
    </main>
    <aside className="extras-rail" hidden={!rightOpen} data-testid="extras-panel" aria-label="本次文件、预览与服务"><ExtrasPanel taskId={active?.id ?? null} projectPath={project?.path ?? null} cwd={active?.cwd ?? null} /></aside>
    {dialog && <AppDialog key={dialog.kind + ('task' in dialog ? dialog.task.id : 'projectId' in dialog ? dialog.projectId : '')} dialog={dialog} projects={data.projects} tasks={data.tasks} registry={registry} chatStates={chatStates} settings={settings} onConfigured={refreshSettings} onClose={() => setDialog(null)} onNew={async id => { await refresh(); const result = await bridge.list(); setData(result); const task = result.tasks.find(item => item.id === id); if (task) selectTask(task) }} onRemoved={async ids => { ids.forEach(id => registry?.remove(id)); setOpenedIds(previous => previous.filter(id => !ids.includes(id))); if (activeId && ids.includes(activeId)) { setActiveId(null); setNativeOpen(false); setExpanded(false) } await refresh() }} onRefresh={refresh} />}
    {toast && <div className="toast" role="status" data-testid="toast">{toast}</div>}<TooltipLayer />
  </div>
}

function AppDialog({ dialog, projects, tasks, registry, chatStates, settings, onConfigured, onClose, onNew, onRemoved, onRefresh }: {
  dialog: NonNullable<Dialog>; projects: Project[]; tasks: Task[]; registry: TerminalRegistry | null; chatStates: Record<string, ChatState>; settings: ChatSettings | null
  onConfigured: () => Promise<void>; onClose: () => void; onNew: (id: string) => Promise<void>; onRemoved: (ids: string[]) => Promise<void>; onRefresh: () => Promise<void>
}) {
  const [title, setTitle] = useState(dialog.kind === 'rename' ? dialog.task.title : '')
  const [projectId, setProjectId] = useState(dialog.kind === 'new' ? dialog.projectId : '')
  const [isolated, setIsolated] = useState(true)
  const [executable, setExecutable] = useState(settings?.executable ?? '')
  const [argsText, setArgsText] = useState(settings?.args.join('\n') ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stopFirst, setStopFirst] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const affected = dialog.kind === 'remove-task' ? [dialog.task] : dialog.kind === 'remove-project' ? tasks.filter(task => task.projectId === dialog.project.id) : []
  const projectHasTasks = dialog.kind === 'remove-project' && affected.length > 0
  const running = dialog.kind === 'remove-task' ? affected.filter(task => chatStates[task.id]?.running || ['running', 'opening'].includes(registry?.peek(task.id)?.getSnapshot().phase ?? '')) : []
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const target = box.current?.querySelector<HTMLElement>('input:not([type="radio"]), select') ?? box.current?.querySelector<HTMLElement>('button'); target?.focus()
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() }
      if (event.key === 'Tab') {
        const nodes = Array.from(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])
        const first = nodes[0], last = nodes[nodes.length - 1]
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      }
    }
    document.addEventListener('keydown', handler)
    return () => { document.removeEventListener('keydown', handler); if (previous?.isConnected) previous.focus() }
  }, [busy, onClose])
  async function submit() {
    if (busy) return
    setError('')
    if ((dialog.kind === 'new' || dialog.kind === 'rename') && !title.trim()) { setError('请填写任务名称'); return }
    if (dialog.kind === 'settings' && !executable.trim()) { setError('请填写已安装工具的可执行程序名称或完整路径，不能只填参数。'); return }
    if (running.length && !stopFirst) { setError('请先确认停止活动程序，不能静默移除运行中的任务'); return }
    if (projectHasTasks) { setError('请先逐个移除项目下的任务记录，再移除项目；工作目录与文件均保留'); return }
    setBusy(true)
    try {
      if (dialog.kind === 'new') { const result = await window.desk.newTask(projectId, title.trim(), isolated); await onNew(result.id) }
      else if (dialog.kind === 'rename') { await window.desk.renameTask(dialog.task.id, title.trim()); await onRefresh() }
      else if (dialog.kind === 'settings') {
        if (!window.desk?.chat) throw new Error('聊天接口未连接，请在新版桌面应用中设置。')
        const args = argsText.split(/\r?\n/).filter(value => value.length > 0)
        await window.desk.chat.configure(executable.trim(), args); await onConfigured()
      } else if (dialog.kind === 'remove-task' || dialog.kind === 'remove-project') {
        for (const task of running) {
          const session = registry?.peek(task.id)
          if (session?.getSnapshot().phase === 'opening') throw new Error('原生交互正在连接，请等待完成后再移除')
          await window.desk.stop(task.id); session?.exited(null)
        }
        if (dialog.kind === 'remove-task') await window.desk.removeTask(dialog.task.id)
        else await window.desk.removeProject(dialog.project.id)
        await onRemoved(affected.map(task => task.id))
      }
      onClose()
    } catch (failure) { setError(errorText(failure)) } finally { setBusy(false) }
  }
  const heading = dialog.kind === 'new' ? '新建任务' : dialog.kind === 'rename' ? '重命名任务' : dialog.kind === 'remove-task' ? '从列表移除任务' : dialog.kind === 'remove-project' ? '从列表移除项目' : dialog.kind === 'settings' ? '连接你的本机工具' : '使用提示'
  return <div className="modal-mask" onPointerDown={event => { if (event.target === event.currentTarget && !busy) onClose() }}><div ref={box} className="modal" role="dialog" aria-modal="true" aria-labelledby="dialog-heading" data-testid={`dialog-${dialog.kind}`}><div className="modal-head"><h2 id="dialog-heading">{heading}</h2><button className="icon-btn" aria-label="关闭对话框" disabled={busy} onClick={onClose}><X size={17} /></button></div><form onSubmit={event => { event.preventDefault(); void submit() }} onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault() }}><div className="modal-body">
    {dialog.kind === 'settings' && <><p className="settings-intro">使用你已经安装、可以在本机运行的交互式工具。<strong>程序和参数分开填，只需设置一次。</strong></p><label className="field-label">可执行程序<input className="input mono" data-testid="settings-executable" aria-label="可执行程序" value={executable} placeholder="my-assistant 或 /path/to/my-assistant" disabled={busy} onChange={event => setExecutable(event.target.value)} /></label><p className="field-hint">只填写程序名称或完整路径，不要填写一整行 shell 命令。路径含空格时无需加引号；也可填写已安装的 claude 等工具名称。</p><label className="field-label">启动参数 <span className="optional">可选 · 每行一个参数</span><textarea className="input mono settings-args" data-testid="settings-args" aria-label="启动参数，每行一个" value={argsText} placeholder={'--option\nvalue'} rows={3} disabled={busy} onChange={event => setArgsText(event.target.value)} /></label><p className="field-hint">没有参数就留空。每一行原样作为一个参数，含空格也不必加引号；不会交给 shell 拼接执行。</p><div className="settings-steps"><strong>接下来</strong><ol><li>保存设置，添加项目并新建任务。</li><li>点击开始，或首次发送来启动工具；草稿不会自动发送。</li><li>在原生交互中亲自完成登录／信任检查，再显式发送需求。</li></ol></div><p className="form-note">保存不会启动程序。已有进程继续使用原设置，新设置从下次启动生效。工具的安装、登录、模型与费用由它自身管理；DeskCode 不自动同意授权。</p></>}
    {dialog.kind === 'new' && <label className="field-label">所属项目<select className="input" data-testid="new-task-project" value={projectId} disabled={busy} onChange={event => setProjectId(event.target.value)}>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>}
    {(dialog.kind === 'new' || dialog.kind === 'rename') && <label className="field-label">任务名称<input className="input" data-testid="task-title-input" value={title} placeholder="例如：做一个产品页面" maxLength={100} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>}
    {dialog.kind === 'new' && <><div className="field-label">工作目录</div><div className="directory-options"><label className={isolated ? 'on' : ''}><input type="radio" name="directory-mode" checked={isolated} data-testid="new-task-isolated" disabled={busy} onChange={() => setIsolated(true)} /><span><strong>独立任务目录 <small>默认</small></strong><span>单独的新文件夹，不自动复制项目文件</span></span></label><label className={!isolated ? 'on' : ''}><input type="radio" name="directory-mode" checked={!isolated} data-testid="new-task-root" disabled={busy} onChange={() => setIsolated(false)} /><span><strong>项目根目录</strong><span>修改已有项目时选择；直接操作共用文件</span></span></label></div><p className="form-note">创建后进入对话，不自动运行程序。目录隔离只用于整理文件，不是安全沙箱。需要修改已有项目时，请选择项目根目录。</p></>}
    {(dialog.kind === 'remove-task' || dialog.kind === 'remove-project') && <><p>确定移除“{dialog.kind === 'remove-task' ? dialog.task.title : dialog.project.name}”？</p><div className="remove-warning"><strong>仅从 DeskCode 列表移除，不删除任何文件。</strong><span>{dialog.kind === 'remove-project' ? affected.length ? `项目下还有 ${affected.length} 个任务，请先逐个移除任务记录。` : '项目已无任务，可安全移除列表记录。' : '以后可以重新添加项目或创建任务。'}</span></div>{running.length > 0 && <label className="stop-confirm"><input type="checkbox" data-testid="remove-stop-confirm" checked={stopFirst} disabled={busy} onChange={event => setStopFirst(event.target.checked)} /><span>我确认先停止 {running.length} 个活动程序，再从列表移除</span></label>}<p className="form-note">其他窗口中的活动程序也不会被静默移除；如果提示仍在运行，请先打开任务并停止。</p></>}
    {dialog.kind === 'help' && <div className="help-content"><p>在中间用中文描述需求；本机工具回复来自聊天接口。原始滚屏、全屏界面与交互提示留在原生交互抽屉，不会按输出关键词猜测授权，也不会自动同意。</p><dl><dt>⌘N / Ctrl+N</dt><dd>新建任务</dd><dt>⌘⇧N / Ctrl+Shift+N</dt><dd>添加项目</dd><dt>⌘K / Ctrl+K</dt><dd>搜索任务与对话历史</dd><dt>⌘, / Ctrl+,</dt><dd>设置本机工具</dd><dt>Enter / Shift+Enter</dt><dd>发送消息 / 换行</dd><dt>Ctrl+C（原生交互）</dt><dd>中断当前程序</dd></dl><p>首次发送只启动工具，草稿仍保留。先在真实原生界面检查登录、信任和输入状态，确认检查完成后再显式发送。方向键、Tab、Escape 与系统中文输入法都可在原生交互中使用。</p><p>切换任务或收起抽屉不停止后台程序。重开应用不自动启动历史任务；重启进程不等于恢复模型上下文，DeskCode 不会自动重放旧需求。需要恢复时，请自行使用工具支持的恢复参数。</p><p>右侧展示本次生成／变更的真实文件，支持静态预览和手动常驻服务。独立任务目录不复制项目文件，也不是安全沙箱。</p></div>}
    {error && <div className="form-error" role="alert" data-testid="dialog-error">{error}</div>}
    </div><div className="modal-foot"><button type="button" className="btn" disabled={busy} onClick={onClose}>{dialog.kind === 'help' ? '知道了' : '取消'}</button>{dialog.kind !== 'help' && <button type="submit" className={`btn ${dialog.kind.startsWith('remove') ? 'danger' : 'primary'}`} data-testid="dialog-submit" disabled={busy || projectHasTasks || (running.length > 0 && !stopFirst)}>{busy ? '处理中…' : dialog.kind === 'new' ? '创建任务' : dialog.kind === 'rename' ? '保存名称' : dialog.kind === 'settings' ? '保存设置' : running.length ? '停止并移除' : '从列表移除'}</button>}</div></form></div></div>
}
