import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderPlus, Home, MoreHorizontal, Plus, Search, Terminal as TerminalIcon, X, ArrowUpRight, CircleHelp, RefreshCw, Pencil, Trash2 } from 'lucide-react'
import { ExtrasPanel } from './ExtrasPanel'
import { TooltipLayer } from './components/TooltipLayer'
import { TerminalPane } from './TerminalPane'
import { TerminalRegistry, type TerminalSession } from './terminal'
import { errorText, type DeskList, type Project, type Task } from './desk'

type Dialog = { kind: 'new'; projectId: string } | { kind: 'rename'; task: Task } | { kind: 'remove-task'; task: Task } | { kind: 'remove-project'; project: Project } | { kind: 'help' } | null
const empty: DeskList = { projects: [], tasks: [], version: '0.4.0' }

function LiveDot({ session }: { session: TerminalSession }) {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot)
  return <span className={`task-dot ${state.phase}`} title={state.phase === 'running' ? '终端运行中' : state.phase === 'opening' ? '正在打开' : '终端已停止'} />
}

export default function App() {
  const [data, setData] = useState<DeskList>(empty)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [openedIds, setOpenedIds] = useState<string[]>([])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [menu, setMenu] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [toast, setToast] = useState('')
  const [adding, setAdding] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const refreshSeq = useRef(0)
  const notify = useCallback((message: string) => {
    clearTimeout(toastTimer.current)
    setToast(message)
    toastTimer.current = setTimeout(() => setToast(''), 4800)
  }, [])
  const bridge = window.desk
  const registry = useMemo(() => bridge ? new TerminalRegistry(bridge, notify) : null, [bridge, notify])
  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current
    try {
      if (!bridge) throw new Error('未连接桌面接口，请在 DeskCode 桌面应用中打开此页面。')
      const result = await bridge.list()
      if (seq !== refreshSeq.current) return
      setData(result)
      setLoadError('')
      setReady(true)
    } catch (error) { if (seq === refreshSeq.current) { setLoadError(errorText(error)); setReady(true) } }
  }, [bridge])
  useEffect(() => {
    // Subscribe before the user can select/open a task; no auto-open occurs on boot.
    registry?.listen()
    void refresh()
    const focus = () => void refresh()
    window.addEventListener('focus', focus)
    return () => { ++refreshSeq.current; registry?.dispose(); clearTimeout(toastTimer.current); window.removeEventListener('focus', focus) }
  }, [registry, refresh])
  useEffect(() => {
    if (!menu) return
    const close = (event: PointerEvent) => { if (!(event.target instanceof Element) || !event.target.closest('[data-menu-root]')) setMenu(null) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null) }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key) }
  }, [menu])
  const active = data.tasks.find(task => task.id === activeId) ?? null
  const project = data.projects.find(item => item.id === (active?.projectId ?? projectId)) ?? null
  const showNew = useCallback((id?: string) => {
    const selected = id ?? active?.projectId ?? projectId ?? data.projects[0]?.id
    if (!selected) { notify('先添加一个项目文件夹，再创建任务'); return }
    setDialog({ kind: 'new', projectId: selected })
    setMenu(null)
  }, [active?.projectId, projectId, data.projects, notify])
  const addProject = useCallback(async () => {
    if (!bridge || adding) return
    setAdding(true)
    try { await bridge.addProject(); await refresh() }
    catch (error) { notify(errorText(error)) }
    finally { setAdding(false) }
  }, [bridge, adding, refresh, notify])
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (!event.ctrlKey && !event.metaKey) return
      if (event.altKey || dialog) return
      if (event.target instanceof Element && event.target.closest('[role="dialog"]')) return
      // Ctrl+N/K/F etc are real readline/editor keys. Keep them with the focused PTY;
      // application Ctrl shortcuts remain available from the sidebar or other chrome.
      if (event.target instanceof Element && event.target.closest('.xterm') && event.ctrlKey && !event.metaKey && !event.shiftKey) return
      const key = event.key.toLowerCase()
      if (key === 'k' && !event.shiftKey) { event.preventDefault(); searchRef.current?.focus(); searchRef.current?.select() }
      else if (key === 'n') { event.preventDefault(); if (event.shiftKey) void addProject(); else showNew() }
      else if (key === '/' && event.shiftKey) { event.preventDefault(); setDialog({ kind: 'help' }) }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [addProject, showNew, dialog])

  function selectTask(task: Task) {
    if (!registry) return
    registry.get(task.id)
    setOpenedIds(ids => ids.includes(task.id) ? ids : [...ids, task.id])
    setActiveId(task.id)
    setProjectId(task.projectId)
    setMenu(null)
  }
  function selectProject(item: Project) { setProjectId(item.id); setActiveId(null); setExpanded(false); setMenu(null) }
  function home() { setActiveId(null); setProjectId(null); setExpanded(false); setMenu(null) }
  const normalized = query.trim().toLocaleLowerCase()
  const groups = data.projects.map(item => {
    const all = data.tasks.filter(task => task.projectId === item.id)
    const projectMatches = `${item.name} ${item.path}`.toLocaleLowerCase().includes(normalized)
    const tasks = !normalized || projectMatches ? all : all.filter(task => `${task.title} ${task.cwd}`.toLocaleLowerCase().includes(normalized))
    return { project: item, all, tasks }
  }).filter(group => !normalized || group.tasks.length || `${group.project.name} ${group.project.path}`.toLocaleLowerCase().includes(normalized))

  function actionMenu(key: string, item: Project | Task, isTask: boolean) {
    return <div className="menu-anchor" data-menu-root>
      <button className="icon-btn sm row-menu" aria-label={isTask ? '任务操作' : '项目操作'} aria-expanded={menu === key} data-testid={isTask ? 'task-menu' : 'project-menu'} data-tip={isTask ? '任务改名与移除；不会删除目录中的文件' : '项目操作；移除仅清理列表'} onClick={event => { event.stopPropagation(); setMenu(menu === key ? null : key) }}><MoreHorizontal size={16} /></button>
      {menu === key && <div className="action-menu" role="menu">
        {isTask ? <><button role="menuitem" data-testid="task-rename" onClick={() => { setDialog({ kind: 'rename', task: item as Task }); setMenu(null) }}><Pencil size={14} />重命名任务</button><button role="menuitem" className="danger" data-testid="task-remove" onClick={() => { setDialog({ kind: 'remove-task', task: item as Task }); setMenu(null) }}><Trash2 size={14} />从列表移除</button></> : <><button role="menuitem" onClick={() => showNew(item.id)}><Plus size={14} />在此项目新建任务</button><button role="menuitem" className="danger" data-testid="project-remove" onClick={() => { setDialog({ kind: 'remove-project', project: item as Project }); setMenu(null) }}><Trash2 size={14} />从列表移除项目</button></>}
      </div>}
    </div>
  }

  return <div className={`app ${expanded && active ? 'terminal-focused' : ''}`} data-testid="desk-app">
    <aside className="sidebar" data-testid="sidebar">
      <div className="sidebar-titlebar drag"><span className="brand-mark"><TerminalIcon size={16} /></span><strong>DeskCode</strong></div>
      <div className="side-section">
        <button className="new-btn" data-testid="new-task" data-tip="新建任务 · ⌘N / Ctrl+N；默认使用独立任务目录" onClick={() => showNew()} disabled={!ready}><Plus size={16} />新建任务<span className="shortcut">⌘ / Ctrl N</span></button>
        <label className="search"><Search size={14} /><input ref={searchRef} aria-label="搜索项目或任务" data-testid="task-search" placeholder="搜索项目或任务" value={query} onChange={event => setQuery(event.target.value)} data-tip="按名称或目录筛选项目与任务 · ⌘K / Ctrl+K" />{query && <button aria-label="清空搜索" onClick={() => setQuery('')}><X size={13} /></button>}</label>
        <button className={`home-link ${!active && !project ? 'on' : ''}`} data-testid="home" data-tip="返回首页；运行中的终端不会因此停止" onClick={home}><Home size={15} />首页</button>
      </div>
      <div className="side-list-heading"><span>项目与任务</span><button className="icon-btn sm" data-testid="add-project" data-tip="添加本机项目文件夹 · ⌘⇧N / Ctrl+Shift+N" aria-label="添加项目" disabled={adding || !ready} onClick={() => void addProject()}><FolderPlus size={15} /></button></div>
      <div className="task-scroll">
        {!ready && <div className="side-empty">正在读取项目…</div>}
        {ready && !data.projects.length && <div className="side-empty">把本机文件夹添加为项目，<br />在项目下创建你的终端任务。</div>}
        {ready && normalized && !groups.length && <div className="side-empty">没有匹配的项目或任务</div>}
        {groups.map(group => {
          const item = group.project
          const folded = collapsed.has(item.id) && !normalized
          return <div className="project-group" key={item.id} data-project-id={item.id} data-testid="project-group">
            <div className={`project-row ${project?.id === item.id ? 'selected' : ''}`}>
              <button className="fold-button" data-tip={folded ? '展开项目任务' : '收起项目任务'} aria-label={folded ? '展开项目任务' : '收起项目任务'} aria-expanded={!folded} onClick={() => setCollapsed(previous => { const next = new Set(previous); next.has(item.id) ? next.delete(item.id) : next.add(item.id); return next })}>{folded ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</button>
              <button className="project-select" data-testid="project-select" title={item.path} onClick={() => selectProject(item)}><Folder size={14} /><span>{item.name}</span><small>{group.all.length}</small></button>
              {actionMenu(`project:${item.id}`, item, false)}
            </div>
            {!folded && <div className="project-tasks">{group.tasks.map(task => <div className={`task-row ${task.id === activeId ? 'on' : ''}`} key={task.id} data-task-id={task.id}>
              <button className="task-select" data-testid="task-select" title={task.cwd} aria-current={task.id === activeId ? 'page' : undefined} onClick={() => selectTask(task)}>{registry?.peek(task.id) ? <LiveDot session={registry.peek(task.id)!} /> : <span className="task-dot waiting" />}<span>{task.title}</span></button>
              {actionMenu(`task:${task.id}`, task, true)}
            </div>)}{!group.tasks.length && !normalized && <button className="project-empty" onClick={() => showNew(item.id)}>＋ 创建第一个任务</button>}</div>}
          </div>
        })}
      </div>
      <div className="side-foot"><div><strong>DeskCode</strong><span data-testid="app-version">v{data.version}</span></div><button className="icon-btn" aria-label="键盘与中文输入提示" data-testid="keyboard-help" data-tip="键盘快捷键、中文输入和终端使用说明" onClick={() => setDialog({ kind: 'help' })}><CircleHelp size={16} /></button></div>
    </aside>
    <main className="main">
      <header className="topbar drag"><div className="breadcrumbs">{active ? <><span>{project?.name ?? '项目'}</span><ChevronRight size={13} /><h1>{active.title}</h1></> : <><span>{project ? '项目' : '工作空间'}</span><ChevronRight size={13} /><h1>{project?.name ?? '首页'}</h1></>}</div><div className="topbar-meta">本机终端</div></header>
      {loadError && <div className="load-error" role="alert" data-testid="load-error"><span>{loadError}</span><button className="btn sm" onClick={() => void refresh()}><RefreshCw size={13} />重试</button></div>}
      <div className="workspace-content">
        {!active && <div className="welcome" data-testid="home-view">
          <div className="welcome-main"><div className="welcome-symbol"><TerminalIcon size={30} strokeWidth={1.5} /></div><div className="eyebrow">DESKCODE · 本机工作空间</div><h2>{project ? project.name : '你的项目，本机运行。'}</h2><p>把项目与任务整理在一起。<br />终端里的每一步，都由你自己掌控。</p>{project && <div className="welcome-path" title={project.path}>{project.path}</div>}<div className="welcome-actions"><button className="btn primary" data-testid="home-new-task" disabled={!ready} onClick={() => showNew()}><Plus size={15} />新建终端任务</button><button className="btn" disabled={adding || !ready} onClick={() => void addProject()}><FolderPlus size={15} />添加项目</button></div>
          <div className="welcome-notice" data-testid="home-no-autostart"><span className="notice-dot" /><div><strong>终端只在你主动打开任务时启动</strong><span>不会自动恢复上次终端，不会发送任何预设命令。关闭窗口或重开应用后，请手动打开任务。</span></div></div></div>
          {project && <div className="project-overview"><div className="overview-head"><span>项目任务</span><small>{data.tasks.filter(task => task.projectId === project.id).length} 个</small></div>{data.tasks.filter(task => task.projectId === project.id).map(task => <button key={task.id} className="overview-task" onClick={() => selectTask(task)}><TerminalIcon size={15} /><span>{task.title}<small>{task.cwd}</small></span><ArrowUpRight size={14} /></button>)}{!data.tasks.some(task => task.projectId === project.id) && <div className="panel-empty">还没有任务，新建一个终端开始工作。</div>}</div>}
          <div className="welcome-bottom"><span>切换任务不会结束程序</span><span>支持中文输入与全屏终端应用</span><span>预览与服务由你手动开启</span></div>
        </div>}
        {openedIds.map(id => {
          const task = data.tasks.find(item => item.id === id)
          const session = registry?.peek(id)
          return task && session ? <TerminalPane key={id} task={task} session={session} active={id === activeId} expanded={expanded} onExpand={() => setExpanded(value => !value)} onError={notify} /> : null
        })}
      </div>
      {active && <div className="cwd-strip" title={active.cwd} data-testid="task-cwd"><Folder size={12} /><span>{active.cwd}</span><span className="cwd-note">任务工作目录</span></div>}
    </main>
    <aside className="extras-rail" data-testid="extras-panel" aria-label="手动服务、预览与更新"><ExtrasPanel projectPath={project?.path ?? null} cwd={active?.cwd ?? null} /></aside>
    {dialog && <AppDialog key={dialog.kind + ('task' in dialog ? dialog.task.id : 'projectId' in dialog ? dialog.projectId : '')} dialog={dialog} projects={data.projects} tasks={data.tasks} registry={registry} onClose={() => { setDialog(null); if (activeId) registry?.peek(activeId)?.focus() }} onNew={async id => { await refresh(); const result = await bridge.list(); const task = result.tasks.find(item => item.id === id); setData(result); if (task) selectTask(task) }} onRemoved={async ids => { ids.forEach(id => registry?.remove(id)); setOpenedIds(previous => previous.filter(id => !ids.includes(id))); if (activeId && ids.includes(activeId)) { setActiveId(null); setExpanded(false) } await refresh() }} onRefresh={refresh} />}
    {toast && <div className="toast" role="status" data-testid="toast">{toast}</div>}
    <TooltipLayer />
  </div>
}

function AppDialog({ dialog, projects, tasks, registry, onClose, onNew, onRemoved, onRefresh }: {
  dialog: NonNullable<Dialog>; projects: Project[]; tasks: Task[]; registry: TerminalRegistry | null
  onClose: () => void; onNew: (id: string) => Promise<void>; onRemoved: (ids: string[]) => Promise<void>; onRefresh: () => Promise<void>
}) {
  const [title, setTitle] = useState(dialog.kind === 'rename' ? dialog.task.title : '')
  const [projectId, setProjectId] = useState(dialog.kind === 'new' ? dialog.projectId : '')
  const [isolated, setIsolated] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [stopFirst, setStopFirst] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const affected = dialog.kind === 'remove-task' ? [dialog.task] : dialog.kind === 'remove-project' ? tasks.filter(task => task.projectId === dialog.project.id) : []
  const projectHasTasks = dialog.kind === 'remove-project' && affected.length > 0
  const running = dialog.kind === 'remove-task' ? affected.filter(task => ['running', 'opening'].includes(registry?.peek(task.id)?.getSnapshot().phase ?? '')) : []
  useEffect(() => {
    const target = box.current?.querySelector<HTMLElement>('input:not([type="radio"]), select') ?? box.current?.querySelector<HTMLElement>('button')
    target?.focus()
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() }
      if (event.key === 'Tab') {
        const nodes = Array.from(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])
        const first = nodes[0], last = nodes[nodes.length - 1]
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [busy, onClose])
  async function submit() {
    if (busy) return
    setError('')
    if ((dialog.kind === 'new' || dialog.kind === 'rename') && !title.trim()) { setError('请填写任务名称'); return }
    if (running.length && !stopFirst) { setError('请先确认停止活动终端，不能静默移除运行中的任务'); return }
    if (projectHasTasks) { setError('请先逐个移除项目下的任务记录，再移除项目；工作目录与文件均保留'); return }
    setBusy(true)
    try {
      if (dialog.kind === 'new') { const result = await window.desk.newTask(projectId, title.trim(), isolated); await onNew(result.id) }
      else if (dialog.kind === 'rename') { await window.desk.renameTask(dialog.task.id, title.trim()); await onRefresh() }
      else if (dialog.kind === 'remove-task' || dialog.kind === 'remove-project') {
        // A metadata remove cannot silently become a stop: user explicitly opts in above.
        for (const task of running) {
          const session = registry?.peek(task.id)
          if (session?.getSnapshot().phase === 'opening') throw new Error('终端正在打开，请等待完成后再移除')
          await window.desk.stop(task.id)
          session?.exited(null)
        }
        if (dialog.kind === 'remove-task') await window.desk.removeTask(dialog.task.id)
        else await window.desk.removeProject(dialog.project.id)
        await onRemoved(affected.map(task => task.id))
      }
      onClose()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  const heading = dialog.kind === 'new' ? '新建终端任务' : dialog.kind === 'rename' ? '重命名任务' : dialog.kind === 'remove-task' ? '从列表移除任务' : dialog.kind === 'remove-project' ? '从列表移除项目' : '终端使用提示'
  return <div className="modal-mask" onPointerDown={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
    <div ref={box} className="modal" role="dialog" aria-modal="true" aria-labelledby="dialog-heading" data-testid={`dialog-${dialog.kind}`}>
      <div className="modal-head"><h2 id="dialog-heading">{heading}</h2><button className="icon-btn" aria-label="关闭对话框" disabled={busy} onClick={onClose}><X size={17} /></button></div>
      <form onSubmit={event => { event.preventDefault(); void submit() }} onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault() }}>
        <div className="modal-body">
          {dialog.kind === 'new' && <><label className="field-label">所属项目<select className="input" data-testid="new-task-project" value={projectId} disabled={busy} onChange={event => setProjectId(event.target.value)}>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label></>}
          {(dialog.kind === 'new' || dialog.kind === 'rename') && <label className="field-label">任务名称<input className="input" data-testid="task-title-input" value={title} placeholder="例如：界面调试" maxLength={100} autoFocus disabled={busy} onChange={event => setTitle(event.target.value)} /></label>}
          {dialog.kind === 'new' && <><div className="field-label">工作目录</div><div className="directory-options"><label className={isolated ? 'on' : ''}><input type="radio" name="directory-mode" checked={isolated} data-testid="new-task-isolated" disabled={busy} onChange={() => setIsolated(true)} /><span><strong>独立任务目录 <small>默认</small></strong><span>为这个任务创建单独的工作文件夹</span></span></label><label className={!isolated ? 'on' : ''}><input type="radio" name="directory-mode" checked={!isolated} data-testid="new-task-root" disabled={busy} onChange={() => setIsolated(false)} /><span><strong>项目根目录</strong><span>直接在项目文件夹中操作，共用项目文件</span></span></label></div><p className="form-note">创建后只打开本机终端，不会自动运行任何命令。目录隔离用于整理文件，不是安全沙箱。</p></>}
          {(dialog.kind === 'remove-task' || dialog.kind === 'remove-project') && <><p>确定移除“{dialog.kind === 'remove-task' ? dialog.task.title : dialog.project.name}”？</p><div className="remove-warning"><strong>仅从 DeskCode 列表移除，不删除任何文件。</strong><span>{dialog.kind === 'remove-project' ? affected.length ? `项目下还有 ${affected.length} 个任务，请先逐个移除任务记录，再移除项目。` : '项目已无任务，可安全移除列表记录。' : '以后可以重新添加项目或创建任务。'}</span></div>{running.length > 0 && <label className="stop-confirm"><input type="checkbox" data-testid="remove-stop-confirm" checked={stopFirst} disabled={busy} onChange={event => setStopFirst(event.target.checked)} /><span>我确认先停止 {running.length} 个活动终端及其运行程序，再从列表移除</span></label>}<p className="form-note">其他窗口中的活动终端也不会被静默移除；如果提示仍在运行，请先打开任务并停止。</p></>}
          {dialog.kind === 'help' && <div className="help-content"><p>点击终端后直接输入。中文请使用系统输入法；选词阶段不会作为命令提交。</p><dl><dt>⌘N / Ctrl+N</dt><dd>新建任务</dd><dt>⌘⇧N / Ctrl+Shift+N</dt><dd>添加项目</dd><dt>⌘K / Ctrl+K</dt><dd>搜索项目与任务</dd><dt>⌘C / Ctrl+Shift+C</dt><dd>复制终端选中文字</dd><dt>⌘V / Ctrl+Shift+V</dt><dd>原样粘贴；多行或控制字符会先确认</dd><dt>Ctrl+C / 输入 exit</dt><dd>中断程序 / 退出当前 shell</dd></dl><p>方向键、Tab、Escape 等交给终端程序，支持全屏终端应用。切换任务只隐藏终端，程序继续运行；停止与重新打开需要手动操作。</p><p>关闭或重开应用后不会自动启动上次终端。预览、服务与更新由右侧工具面板手动开启；不要将不信任的内容粘贴到终端。</p></div>}
          {error && <div className="form-error" role="alert" data-testid="dialog-error">{error}</div>}
        </div>
        <div className="modal-foot"><button type="button" className="btn" disabled={busy} onClick={onClose}>{dialog.kind === 'help' ? '知道了' : '取消'}</button>{dialog.kind !== 'help' && <button type="submit" className={`btn ${dialog.kind.startsWith('remove') ? 'danger' : 'primary'}`} data-testid="dialog-submit" disabled={busy || projectHasTasks || (running.length > 0 && !stopFirst)}>{busy ? '处理中…' : dialog.kind === 'new' ? '创建并打开终端' : dialog.kind === 'rename' ? '保存名称' : running.length ? '停止并移除' : '从列表移除'}</button>}</div>
      </form>
    </div>
  </div>
}
