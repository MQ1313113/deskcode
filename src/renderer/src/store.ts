import { create } from 'zustand'
import { TimelineBuilder, type TItem } from '@shared/timeline'
import {
  DEFAULT_SETTINGS,
  type AppNotification,
  type DirMode,
  type EnvLogLine,
  type EnvReport,
  type ImageAttachment,
  type MemoryMode,
  type OrganizeState,
  type OutputFile,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequestInfo,
  type ProjectInfo,
  type ProjectPrefs,
  type ProjectsState,
  type SearchKind,
  type Settings,
  type SlashCommandInfo,
  type TaskListItem,
  type TaskSetup,
  type UpdateState,
  type ModelList
} from '@shared/types'
import type { FileAttachment } from '@shared/attachments'
import { FALLBACK_MODELS } from '@shared/models'
import { api, errMsg, type AppInfo, type SettingsPatch } from './api'
import { STATUS_LABEL, projectKey, type BgTaskView, type ServiceView } from '@shared/services'
import { beep, baseName } from './utils'

export type View = 'new' | 'task' | 'inbox' | 'oplog'
export type RightTab = 'services' | 'changes' | 'files' | 'plan' | 'activity'

/** 服务的添加 / 编辑对话框 */
export interface SvcEditState {
  id?: string // 有 id 为编辑
  initial?: Partial<{ name: string; command: string; cwd: string; envText: string; readyKind: 'port' | 'log' | 'delay' | 'none'; port: string; pattern: string; delay: string }>
  origin?: 'user' | 'detected'
  project: string
}

/** 右侧预览窗格：list 为可用「上一个 / 下一个」切换的文件 */
export interface PreviewState {
  taskId: string
  path: string
  title?: string
  list?: string[]
}

/** 从历史搜索跳到某个任务里的某条消息 */
export interface JumpTarget {
  taskId: string
  id?: string
  q: string
  kind: SearchKind
  seq: number
}

export interface TaskInfo {
  model?: string
  commands: SlashCommandInfo[]
  tools?: string[]
}

/** 新建项目对话框 */
export interface ProjectDialogState {
  tab: 'new' | 'existing'
  /** 使用已有文件夹：预先选好的目录 */
  path?: string
}

export interface StartParams {
  cwd: string
  /** 固定草稿身份；信任续发、失败重试不能借用另一个草稿的授权。 */
  draftId?: string
  text: string
  images: (ImageAttachment & { preview?: string })[]
  files: FileAttachment[]
  mode: PermissionMode
  fullAccessConfirmed?: boolean
  model: string
  /** 这次新建任务时选的工作文件夹方式 / 记忆方式（没选 = 用项目里设好的默认） */
  setup?: TaskSetup
}

interface State {
  ready: boolean
  app: AppInfo
  settings: Settings
  env: EnvReport | null
  envBusy: boolean
  envLogs: EnvLogLine[]
  envOpen: boolean
  settingsOpen: boolean
  update: UpdateState | null
  updateOpen: boolean
  updateBannerHidden: string // 已被用户关掉横幅的版本号

  tasks: TaskListItem[]
  view: View
  activeId: string | null
  timelines: Record<string, TItem[]>
  loadingHistory: Record<string, boolean>
  info: Record<string, TaskInfo>
  perms: PermissionRequestInfo[]
  notifs: AppNotification[]
  projects: ProjectInfo[]
  /** 我新建 / 添加的项目、已移除的项目、自定义名称 */
  proj: ProjectsState
  projectDialog: ProjectDialogState | null
  git: Record<string, { branch: string; dirty: number } | null>

  draft: { id: string; cwd: string; mode: PermissionMode; fullAccessConfirmed?: boolean; model: string; dir?: DirMode; memory?: MemoryMode }
  modeChanging: Record<string, boolean>
  fullAccessPrompt: { key: number; cwd: string; title: string; isDraft: boolean; onOk: () => Promise<void> } | null
  rightOpen: boolean
  rightTab: RightTab
  trustPrompt: { key: number; cwd: string; onOk: () => Promise<void> } | null
  toastMsg: string | null
  commands: SlashCommandInfo[]

  preview: PreviewState | null
  previewFull: boolean
  outputs: Record<string, OutputFile[]>
  paletteOpen: boolean
  paletteQ: string
  findOpen: boolean
  jump: JumpTarget | null
  changelogOpen: boolean
  settingsSection: string | null

  services: ServiceView[]
  bgTasks: BgTaskView[]
  svcSel: string | null // 服务页里展开控制台的服务（bg: 开头为 Claude 的后台命令）
  svcEdit: SvcEditState | null
  svcDetect: string | null // 正在识别服务的项目目录
  models: ModelList // Claude Code 当前可用的模型（与 /model 一致）
  /** 一键整理：哪些项目里的任务共用同一个文件夹 */
  organize: OrganizeState | null
  /** 一键整理对话框（only：只整理这个项目） */
  organizeOpen: { only?: string } | null
  /** 「任务与记忆设置」对话框：项目路径 */
  prefsFor: string | null
  /** 「记忆」面板：任务 id */
  memoryFor: string | null
  modelsLoading: boolean

  init(): Promise<void>
  refreshTasks(): Promise<void>
  refreshProjects(): Promise<void>
  refreshOrganize(): Promise<void>
  openOrganize(only?: string): void
  openPrefs(path: string): void
  openMemory(taskId: string): void
  setProjectPrefs(path: string, patch: Partial<ProjectPrefs>): Promise<boolean>
  openProjectDialog(tab?: ProjectDialogState['tab'], path?: string): void
  /** 选择一个已有文件夹直接加入项目列表并选中（新建任务页用） */
  addExistingProject(): Promise<string | null>
  /** 项目创建 / 添加完成：刷新列表，跳到新建任务并选中它 */
  projectReady(path: string): Promise<void>
  removeProject(path: string): Promise<void>
  renameProject(path: string, name: string): Promise<void>
  /** 项目文件夹被手动改名、没能自动认出：选择改名后的文件夹 */
  relocateProject(path: string): Promise<void>
  /** 把任务放进另一个项目分组（只改归属，任务仍在原来的文件夹里运行）；可一次移动多个，返回实际移动的个数 */
  moveTasks(ids: string[], group: string): Promise<number>
  pinProject(path: string, on: boolean): Promise<void>
  /** 拖动调整项目顺序：侧栏里全部项目的新顺序 */
  reorderProjects(list: string[]): Promise<void>
  refreshGit(cwd: string): Promise<void>
  openTask(id: string): Promise<void>
  openNew(cwd?: string): void
  setView(v: View): void
  startTask(p: StartParams, signal?: AbortSignal): Promise<boolean>
  sendMessage(text: string, images: (ImageAttachment & { preview?: string })[], files?: FileAttachment[], taskId?: string, signal?: AbortSignal): Promise<boolean>
  loadModels(cwd?: string, force?: boolean): Promise<void>
  interrupt(): Promise<void>
  respondPerm(requestId: string, d: PermissionDecision): Promise<void>
  setMode(mode: PermissionMode, taskId?: string): Promise<void>
  setDraftMode(mode: PermissionMode): void
  setModel(model: string): Promise<void>
  saveSettings(p: SettingsPatch): Promise<void>
  checkEnv(): Promise<EnvReport>
  runAutoFix(): Promise<void>
  toast(msg: string): void
  patchDraft(p: Partial<Omit<State['draft'], 'id' | 'fullAccessConfirmed'>>): void
  toggleRight(tab?: RightTab): void
  markNotifRead(id: string): Promise<void>
  clearEnvLogs(): void
  openPreview(path: string, opts?: { taskId?: string; list?: string[]; title?: string }): void
  closePreview(): void
  loadOutputs(taskId: string): Promise<void>
  jumpTo(t: Omit<JumpTarget, 'seq'>): Promise<void>
  openSettings(section?: string): void
  openSearch(q?: string): void
  openServices(id?: string | null): void
  svcAction(id: string, act: 'start' | 'stop' | 'restart'): Promise<void>
  askClaudeAboutService(id: string, opts?: { errorsOnly?: boolean; taskId?: string }): Promise<void>
}

// 时间线构建器放在 store 之外（体量大、更新频繁），仅把 items 同步进 store
const builders = new Map<string, TimelineBuilder>()
const loaded = new Set<string>()
const dirty = new Set<string>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let listTimer: ReturnType<typeof setTimeout> | null = null
let orgTimer: ReturnType<typeof setTimeout> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let inited = false
let jumpSeq = 0
// 在第一次 await 之前上锁；组件重挂载或连续点击也不能重复派发。
const dispatching = new Set<string>()
let contextSeq = 0
let promptSeq = 0

function safeDefault(mode: PermissionMode): PermissionMode {
  return mode === 'bypassPermissions' ? 'default' : mode
}

function newDraft(cwd: string, settings: Settings): State['draft'] {
  return { id: crypto.randomUUID(), cwd, mode: safeDefault(settings.defaultPermissionMode), model: settings.defaultModel }
}

function offerTrust(cwd: string, proceed: () => Promise<boolean>, valid: () => boolean) {
  let used = false
  const prompt: NonNullable<State['trustPrompt']> = { key: ++promptSeq, cwd, onOk: async () => {
    if (used || useStore.getState().trustPrompt !== prompt || !valid()) return
    // 信任失败不关闭提示、不消费续发；重试仍使用这次派发捕获的目标和草稿。
    if (!await api.projects.trust(cwd)) throw new Error('信任未成功，请重试；任务尚未发送')
    if (useStore.getState().trustPrompt !== prompt || !valid()) return
    used = true
    useStore.setState({ trustPrompt: null })
    void useStore.getState().refreshProjects().catch(() => undefined)
    await proceed()
  } }
  useStore.setState({ trustPrompt: prompt })
}

async function applyTaskMode(id: string, mode: PermissionMode, fullAccessConfirmed = false): Promise<boolean> {
  const s = useStore.getState()
  if (s.modeChanging[id] || !s.tasks.some(t => t.id === id)) return false
  useStore.setState(s => ({ modeChanging: { ...s.modeChanging, [id]: true } }))
  try {
    const r = await api.tasks.setMode(id, mode, fullAccessConfirmed)
    if (r && !r.ok) throw new Error(r.error || '权限切换被拒绝')
    // 不乐观写入权限或确认标记：以主进程返回的持久任务元数据为准。
    const tasks = await api.tasks.list()
    useStore.setState({ tasks })
    const actual = tasks.find(t => t.id === id)
    if (!actual || actual.permissionMode !== mode || (mode === 'bypassPermissions' && actual.fullAccessConfirmed !== true)) {
      throw new Error('权限设置未生效，请重试')
    }
    return true
  } catch (e) {
    useStore.getState().toast(`权限切换失败：${errMsg(e)}；以当前显示的任务权限为准`)
    return false
  } finally {
    useStore.setState(s => ({ modeChanging: { ...s.modeChanging, [id]: false } }))
  }
}

function revokeDraftAccess(id: string) {
  useStore.setState(s => s.draft.id === id && s.draft.mode === 'bypassPermissions'
    ? { draft: { ...s.draft, mode: safeDefault(s.settings.defaultPermissionMode), fullAccessConfirmed: undefined } }
    : {})
}

function builderFor(id: string): TimelineBuilder {
  let b = builders.get(id)
  if (!b) {
    b = new TimelineBuilder()
    builders.set(id, b)
  }
  return b
}

function scheduleFlush(id: string) {
  dirty.add(id)
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    const next = { ...useStore.getState().timelines }
    for (const d of dirty) {
      const b = builders.get(d)
      if (b) next[d] = b.items
    }
    dirty.clear()
    useStore.setState({ timelines: next })
  }, 40)
}

function patchTask(id: string, p: Partial<TaskListItem>) {
  useStore.setState((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...p } : t)) }))
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  app: { version: '', platform: 'darwin', arch: '', userData: '', home: '' },
  settings: DEFAULT_SETTINGS,
  env: null,
  envBusy: false,
  envLogs: [],
  envOpen: false,
  settingsOpen: false,
  update: null,
  updateOpen: false,
  updateBannerHidden: '',

  tasks: [],
  view: 'new',
  activeId: null,
  timelines: {},
  loadingHistory: {},
  info: {},
  perms: [],
  notifs: [],
  projects: [],
  proj: { mine: [], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false },
  projectDialog: null,
  git: {},

  draft: newDraft('', DEFAULT_SETTINGS),
  modeChanging: {},
  fullAccessPrompt: null,
  rightOpen: false,
  rightTab: 'changes',
  trustPrompt: null,
  toastMsg: null,
  commands: [],

  preview: null,
  previewFull: false,
  outputs: {},
  paletteOpen: false,
  paletteQ: '',
  findOpen: false,
  jump: null,
  changelogOpen: false,
  settingsSection: null,

  services: [],
  bgTasks: [],
  svcSel: null,
  svcEdit: null,
  svcDetect: null,
  models: { models: FALLBACK_MODELS, source: 'fallback', updatedAt: 0 },
  modelsLoading: false,
  organize: null,
  organizeOpen: null,
  prefsFor: null,
  memoryFor: null,

  async init() {
    if (inited) return
    inited = true
    const [app, settings] = await Promise.all([api.app.info(), api.settings.get()])
    document.documentElement.dataset.platform = app.platform
    set({ app, settings, draft: newDraft('', settings) })

    // ---- 事件接线 ----
    api.on('task:event', ({ taskId, msg }) => {
      const b = builderFor(taskId)
      if (b.apply(msg)) scheduleFlush(taskId)
    })
    api.on('task:state', ({ taskId, state, pendingCount }) => {
      const exists = get().tasks.some((t) => t.id === taskId)
      if (exists) patchTask(taskId, { state, pendingCount })
      else void get().refreshTasks()
    })
    api.on('task:init', (p) => {
      set((s) => ({ info: { ...s.info, [p.taskId]: { model: p.model, commands: p.commands, tools: p.tools } }, commands: p.commands.length ? p.commands : s.commands }))
    })
    // 项目文件夹在访达 / 资源管理器里被改了名：列表、正在编辑的新任务都换到新位置
    api.on('projects:moved', ({ from, to, manual }) => {
      const sub = (p: string) => {
        if (!p) return null
        const a = p.replace(/[\\/]+$/, '')
        const b = from.replace(/[\\/]+$/, '')
        const win = /^[A-Za-z]:/.test(b)
        const eq = (x: string, y: string) => (win ? x.toLowerCase() === y.toLowerCase() : x === y)
        if (eq(a, b)) return to
        const head = a.slice(0, b.length)
        return eq(head, b) && /^[\\/]/.test(a.slice(b.length)) ? to.replace(/[\\/]+$/, '') + a.slice(b.length) : null
      }
      const nc = sub(get().draft.cwd)
      if (nc) set((s) => ({ draft: { ...s.draft, cwd: nc } }))
      void get().refreshProjects()
      void get().refreshTasks()
      const t = get().tasks.find((x) => x.id === get().activeId)
      const ac = t && sub(t.cwd)
      if (ac) void get().refreshGit(ac)
      get().toast(manual ? `已改用文件夹「${baseName(to)}」（原来是「${baseName(from)}」），左侧列表和历史任务已更新` : `检测到项目文件夹改名：「${baseName(from)}」→「${baseName(to)}」，左侧列表已更新`)
    })
    // 有项目文件夹不见了 / 又回来了：刷新侧栏上的提示
    api.on('projects:changed', () => void get().refreshProjects())
    api.on('tasks:changed', () => {
      if (listTimer) clearTimeout(listTimer)
      listTimer = setTimeout(() => {
        void get().refreshTasks()
        const id = get().activeId
        if (id && get().view === 'task' && document.hasFocus()) void api.ui.setActiveTask(id)
      }, 250)
      if (orgTimer) clearTimeout(orgTimer)
      orgTimer = setTimeout(() => void get().refreshOrganize(), 1500)
    })
    api.on('perm:request', (p) => set((s) => ({ perms: [...s.perms.filter((x) => x.requestId !== p.requestId), p] })))
    api.on('perm:resolved', ({ requestId }) => set((s) => ({ perms: s.perms.filter((x) => x.requestId !== requestId) })))
    api.on('notify:new', (n) => {
      set((s) => ({ notifs: [n, ...s.notifs.filter((x) => x.id !== n.id)] }))
      if (n.level === 'strong' && get().settings.notifySound) beep(true)
    })
    api.on('notify:changed', () => void api.notify.list().then((notifs) => set({ notifs: notifs.slice().sort((a, b) => b.ts - a.ts) })))
    api.on('notify:open', ({ taskId, id }) => {
      const n = get().notifs.find((x) => x.id === id)
      if (n?.ref?.startsWith('update:')) set({ updateOpen: true })
      else if (n?.ref?.startsWith('service:')) {
        const sid = n.ref.slice(8)
        void (taskId ? get().openTask(taskId) : Promise.resolve()).then(() => get().openServices(sid))
      } else if (taskId) void get().openTask(taskId)
      else get().setView('inbox')
    })
    // 版本校验与更新
    api.on('update:state', (u) => set({ update: u }))
    void api.update.state().then((u) => set({ update: u }))
    api.on('env:log', (l) => {
      if (l.text === '__DONE__') return void get().checkEnv()
      set((s) => ({ envLogs: [...s.envLogs.slice(-400), l] }))
    })
    // 产出文件 / Claude 主动展示文件
    api.on('outputs:changed', ({ taskId }) => {
      if (get().outputs[taskId] || get().activeId === taskId) void get().loadOutputs(taskId)
    })
    // Claude 连续展示多个文件时（同一轮里几秒内），停留在第一个，其余的用「上一个 / 下一个」切换
    let lastShow = { taskId: '', at: 0 }
    api.on('preview:show', ({ taskId, path, title }) => {
      const s = get()
      if (s.view !== 'task' || s.activeId !== taskId) return
      const now = Date.now()
      const burst = lastShow.taskId === taskId && now - lastShow.at < 4000 && s.preview?.taskId === taskId
      lastShow = { taskId, at: now }
      if (!burst) s.openPreview(path, { taskId, title })
    })
    // 应用菜单
    api.on('ui:menu', (cmd) => {
      const s = get()
      if (cmd === 'checkUpdate') {
        set({ updateOpen: true })
        void api.update.check()
      } else if (cmd === 'settings') s.openSettings()
      else if (cmd === 'newTask') s.openNew()
      else if (cmd === 'newProject') s.openProjectDialog()
      else if (cmd === 'search') s.openSearch()
      else if (cmd === 'find' && s.view === 'task') set({ findOpen: true })
    })

    // 服务面板
    api.on('services:changed', ({ services, bg }) => set({ services, bgTasks: bg }))
    // 模型列表（换了 Key / 环境变量后由主进程推送）
    api.on('models:update', (m) => set({ models: m }))

    // ---- 初始数据 ----
    const [perms, notifs, commands, svc] = await Promise.all([api.tasks.pending(), api.notify.list(), api.tasks.commands(), api.services.list()])
    set({ perms, notifs: notifs.slice().sort((a, b) => b.ts - a.ts), commands, services: svc.services, bgTasks: svc.bg })
    await Promise.all([get().refreshTasks(), get().refreshProjects()])
    void get().refreshOrganize()
    const proj = get().projects
    if (proj.length && !get().draft.cwd) set((s) => ({ draft: { ...s.draft, cwd: proj[0].path } }))
    set({ ready: true })
    void get().loadModels(get().draft.cwd)

    // 已装好 CLI 时直接使用经典首页；只有缺失必需环境才打开向导。
    void get()
      .checkEnv()
      .then((r) => {
        if (!r.ready) set({ envOpen: true })
      })
  },

  async refreshTasks() {
    const tasks = await api.tasks.list()
    set({ tasks })
  },

  async refreshProjects() {
    const [projects, proj] = await Promise.all([api.projects.recent(), api.projects.state()])
    set({ projects, proj })
  },
  async refreshOrganize() {
    try {
      set({ organize: await api.organize.state() })
    } catch {
      /* 没有就不提示 */
    }
  },
  openOrganize(only) {
    void get().refreshOrganize()
    set({ organizeOpen: { only } })
  },
  openPrefs(path) {
    set({ prefsFor: path })
  },
  openMemory(taskId) {
    set({ memoryFor: taskId })
  },
  async setProjectPrefs(path, patch) {
    const r = await api.projects.setPrefs(path, patch)
    if (!r.ok) {
      get().toast(r.error || '没能保存')
      return false
    }
    await get().refreshProjects()
    return true
  },
  openProjectDialog(tab = 'new', path) {
    set({ projectDialog: { tab, path } })
  },
  async addExistingProject() {
    const p = await api.projects.pickExisting()
    if (!p) return null
    const r = await api.projects.create({ mode: 'existing', path: p })
    if (!r.ok || !r.path) {
      get().toast(r.error || '添加失败')
      return null
    }
    await get().refreshProjects()
    get().patchDraft({ cwd: r.path })
    const shown = get().proj.names[r.path] || baseName(r.path)
    get().toast(r.already ? `「${shown}」已在项目列表中` : `已添加项目「${shown}」`)
    return r.path
  },
  async projectReady(path) {
    await get().refreshProjects()
    get().openNew(path)
    void get().loadModels(path)
  },
  async removeProject(path) {
    await api.projects.remove(path)
    await Promise.all([get().refreshProjects(), get().refreshTasks()])
    const s = get()
    const active = s.tasks.find((t) => t.id === s.activeId)
    if (s.view === 'task' && active?.cwd === path) s.openNew(s.projects[0]?.path ?? '')
    else if (s.draft.cwd === path) get().patchDraft({ cwd: s.projects[0]?.path ?? '' })
  },
  async renameProject(path, name) {
    await api.projects.rename(path, name)
    await get().refreshProjects()
  },
  async relocateProject(path) {
    const r = await api.projects.relocate(path)
    if (r.canceled) return
    // 成功后主进程会推送 projects:moved（刷新列表并提示）
    if (!r.ok) get().toast(r.error || '没能更新项目文件夹')
  },
  async moveTasks(ids, group) {
    const want = new Set(get().tasks.filter((x) => ids.includes(x.id) && x.group !== group).map((x) => x.id))
    if (!want.size) return 0
    // 先在界面上挪过去，再让主进程记下
    set((s) => ({ tasks: s.tasks.map((x) => (want.has(x.id) ? { ...x, group, project: group === x.home ? undefined : group } : x)) }))
    const r = await api.tasks.move([...want], group)
    if (!r.ok) get().toast(r.error || '移动失败')
    await get().refreshTasks()
    return r.ok ? (r.moved ?? want.size) : 0
  },
  async pinProject(path, on) {
    set((s) => ({ proj: { ...s.proj, pinned: on ? [...s.proj.pinned.filter((p) => p !== path), path] : s.proj.pinned.filter((p) => p !== path) } }))
    await api.projects.pin(path, on)
    await get().refreshProjects()
  },
  async reorderProjects(list) {
    set((s) => ({ proj: { ...s.proj, order: list } }))
    await api.projects.reorder(list)
    await get().refreshProjects()
  },

  async refreshGit(cwd) {
    if (!cwd) return
    const g = await api.git.info(cwd)
    set((s) => ({ git: { ...s.git, [cwd]: g } }))
  },

  async openTask(id) {
    if (get().view !== 'task' || get().activeId !== id) contextSeq++
    set({ fullAccessPrompt: null, trustPrompt: null })
    set((s) => ({ view: 'task', activeId: id, findOpen: s.activeId === id ? s.findOpen : false, ...(s.preview && s.preview.taskId !== id ? { preview: null, previewFull: false } : {}) }))
    void api.ui.setActiveTask(id)
    const t = get().tasks.find((x) => x.id === id)
    if (t?.cwd) void get().refreshGit(t.cwd)
    if (t?.cwd) void get().loadModels(t.cwd)
    void get().loadOutputs(id)
    if (!loaded.has(id)) {
      set((s) => ({ loadingHistory: { ...s.loadingHistory, [id]: true } }))
      try {
        const msgs = await api.tasks.history(id)
        const b = new TimelineBuilder({ history: true })
        for (const m of msgs) b.apply(m)
        b.setHistoryMode(false)
        // 加载期间如已有实时事件，则放弃（极少发生）
        builders.set(id, b)
        loaded.add(id)
        scheduleFlush(id)
      } finally {
        set((s) => ({ loadingHistory: { ...s.loadingHistory, [id]: false } }))
      }
    }
    if (t?.unread) patchTask(id, { unread: false })
  },

  openNew(cwd) {
    contextSeq++
    void api.ui.setActiveTask(null)
    // 目录沿用上次；权限模式 / 模型每次回到默认值，避免「完全放行」之类的高风险选择被带到下一个任务
    set((s) => ({ view: 'new', activeId: null, fullAccessPrompt: null, trustPrompt: null, draft: newDraft(cwd ?? s.draft.cwd, s.settings) }))
  },

  setView(v) {
    if (get().view !== v) contextSeq++
    if (v !== 'task') void api.ui.setActiveTask(null)
    set({ view: v, fullAccessPrompt: null, trustPrompt: null })
  },

  async startTask(p, signal) {
    if (dispatching.has('__new') || signal?.aborted) return false
    const draftId = p.draftId ?? get().draft.id
    const context = contextSeq
    const confirmed = p.mode === 'bypassPermissions' && p.fullAccessConfirmed === true
    if (p.mode === 'bypassPermissions' && (!confirmed || get().draft.id !== draftId || get().draft.fullAccessConfirmed !== true)) {
      get().toast('请先明确确认「完全允许（当前任务）」；任务尚未发送')
      return false
    }
    dispatching.add('__new')
    let cwd = p.cwd
    const valid = () => !signal?.aborted && contextSeq === context && get().view === 'new'
      && get().draft.id === draftId && get().draft.cwd === cwd && get().draft.mode === p.mode
      && (p.mode !== 'bypassPermissions' || get().draft.fullAccessConfirmed === true)
    try {
      if (!valid()) return false
      if (!cwd) {
        const workspace = await api.app.quickWorkspace()
        if (!valid()) return false
        cwd = workspace
        p = { ...p, cwd, setup: { ...p.setup, dir: 'folder', memory: 'task' } }
        set(s => ({ draft: { ...s.draft, cwd } }))
      }
      const trusted = await api.projects.isTrusted(cwd)
      if (!valid()) return false
      if (!trusted) {
        offerTrust(cwd, () => get().startTask({ ...p, draftId }, signal), valid)
        return false
      }
      const id = draftId
      const b = builderFor(id)
      b.addUser(p.text, p.images.map((i) => i.preview ?? `data:${i.mediaType};base64,${i.data}`), p.files)
      // 创建成功再离开首页；失败时原输入器和取回按钮仍可使用。
      const r = await api.tasks.create({ id, cwd, text: p.text, images: p.images.map(({ mediaType, data, name }) => ({ mediaType, data, name })), files: p.files, permissionMode: p.mode, fullAccessConfirmed: confirmed || undefined, model: p.model, setup: p.setup })
      if (!r.ok) {
        builders.delete(id)
        if (r.error === 'UNTRUSTED' && valid()) {
          offerTrust(cwd, () => get().startTask({ ...p, draftId }, signal), valid)
          return false
        }
        revokeDraftAccess(draftId)
        get().toast(`${r.error === 'UNTRUSTED' ? '该目录尚未被信任' : r.error}；可取回上条草稿，未自动重发`)
        return false
      }
      if (r.warning) {
        b.addNotice('warn', r.warning)
        get().toast(r.warning)
      }
      loaded.add(id)
      scheduleFlush(id)
      const show = valid()
      set((s) => ({ tasks: [r.task, ...s.tasks.filter(t => t.id !== id)],
        ...(s.draft.id === draftId ? { draft: newDraft(s.draft.cwd, s.settings) } : {}),
        ...(show ? { view: 'task' as const, activeId: id, fullAccessPrompt: null, trustPrompt: null } : {}) }))
      if (get().activeId === id && get().view === 'task') void api.ui.setActiveTask(id)
      void get().refreshGit(cwd)
      void get().refreshTasks()
      void get().refreshProjects()
      return true
    } catch (e) {
      builders.delete(draftId)
      revokeDraftAccess(draftId)
      get().toast(`${errMsg(e)}；可取回上条草稿，未自动重发`)
      return false
    } finally {
      dispatching.delete('__new')
    }
  },

  async sendMessage(text, images, files = [], taskId, signal) {
    const id = taskId ?? get().activeId
    if (!id || dispatching.has(id) || signal?.aborted) return false
    const t = get().tasks.find((x) => x.id === id)
    if (!t) return false
    if (get().modeChanging[id]) {
      get().toast('正在保存任务权限，请稍后发送')
      return false
    }
    if (t.permissionMode === 'bypassPermissions' && t.fullAccessConfirmed !== true) {
      await get().setMode('bypassPermissions', id)
      get().toast('此任务的完全允许尚未确认；确认后可取回草稿再发送')
      return false
    }
    const context = contextSeq
    const valid = () => !signal?.aborted && contextSeq === context && get().view === 'task' && get().activeId === id
      && !get().modeChanging[id] && get().tasks.some(x => x.id === id && x.permissionMode === t.permissionMode && x.fullAccessConfirmed === t.fullAccessConfirmed)
    dispatching.add(id)
    try {
      if (!valid()) return false
      // 固定发送目标；等待运行目录/信任期间切换任务不能错发。
      const dir = await api.tasks.runDir(id)
      if (!valid()) return false
      if (!dir) throw new Error('工作文件夹不可用')
      const trusted = await api.projects.isTrusted(dir)
      if (!valid()) return false
      if (!trusted) {
        offerTrust(dir, () => get().sendMessage(text, images, files, id, signal), valid)
        return false
      }
      const r = await api.tasks.send(id, text, images.map(({ mediaType, data, name }) => ({ mediaType, data, name })), files)
      if (!r.ok) {
        if (r.error === 'UNTRUSTED' && valid()) {
          offerTrust(dir, () => get().sendMessage(text, images, files, id, signal), valid)
          return false
        }
        throw new Error(r.error ?? '发送失败')
      }
      const b = builderFor(id)
      b.addUser(text, images.map((i) => i.preview ?? `data:${i.mediaType};base64,${i.data}`), files)
      scheduleFlush(id)
      patchTask(id, { state: 'running', updatedAt: Date.now(), unread: false })
      return true
    } catch (e) {
      builderFor(id).addNotice('error', `${errMsg(e)}；可取回上条草稿，未自动重发`)
      scheduleFlush(id)
      patchTask(id, { state: 'error' })
      get().toast('发送失败，可取回上条草稿；未自动重发')
      return false
    } finally {
      dispatching.delete(id)
    }
  },

  async loadModels(cwd, force) {
    set({ modelsLoading: true })
    try {
      const m = await api.models.list(cwd || undefined, force)
      // 读取失败时保留已有的真实列表，只在还没有任何列表时用内置列表
      if (m.source === 'cli' || get().models.source !== 'cli') set({ models: m })
      else set((s) => ({ models: { ...s.models, error: m.error } }))
    } catch {
      /* 保持原样 */
    } finally {
      set({ modelsLoading: false })
    }
  },

  async interrupt() {
    const id = get().activeId
    if (!id) return
    await api.tasks.interrupt(id)
    builderFor(id).addNotice('info', '你中断了当前任务')
    scheduleFlush(id)
  },

  async respondPerm(requestId, d) {
    set((s) => ({ perms: s.perms.filter((x) => x.requestId !== requestId) }))
    await api.perm.respond(requestId, d)
  },

  async setMode(mode, taskId) {
    const id = taskId ?? get().activeId
    const t = get().tasks.find(t => t.id === id)
    if (!id || !t || get().view !== 'task' || get().activeId !== id || get().modeChanging[id]) return
    if (mode === 'bypassPermissions' && !(t.permissionMode === mode && t.fullAccessConfirmed === true)) {
      const context = contextSeq
      const prompt: NonNullable<State['fullAccessPrompt']> = { key: ++promptSeq, cwd: t.cwd, title: t.title, isDraft: false, onOk: async () => {
        if (get().fullAccessPrompt !== prompt || contextSeq !== context || get().view !== 'task' || get().activeId !== id) return
        set({ fullAccessPrompt: null, trustPrompt: null })
        await applyTaskMode(id, mode, true)
      } }
      set({ fullAccessPrompt: prompt })
      return
    }
    set({ fullAccessPrompt: null, trustPrompt: null })
    if (t.permissionMode !== mode) await applyTaskMode(id, mode)
  },

  setDraftMode(mode) {
    if (get().view !== 'new') return
    const draft = get().draft
    if (mode !== 'bypassPermissions') {
      get().patchDraft({ mode })
      return
    }
    if (draft.mode === mode && draft.fullAccessConfirmed === true) return
    const context = contextSeq
    const prompt: NonNullable<State['fullAccessPrompt']> = { key: ++promptSeq, cwd: draft.cwd, title: '当前新任务草稿', isDraft: true, onOk: async () => {
      if (get().fullAccessPrompt !== prompt || contextSeq !== context || get().view !== 'new' || get().draft.id !== draft.id || get().draft.cwd !== draft.cwd) return
      set(s => ({ fullAccessPrompt: null, trustPrompt: null, draft: { ...s.draft, mode, fullAccessConfirmed: true } }))
    } }
    set({ fullAccessPrompt: prompt })
  },

  async setModel(model) {
    const id = get().activeId
    if (!id) return
    patchTask(id, { model })
    await api.tasks.setModel(id, model)
  },

  async saveSettings(p) {
    const settings = await api.settings.set(p)
    set({ settings })
  },

  async checkEnv() {
    set({ envBusy: true })
    try {
      const env = await api.env.check()
      set({ env })
      return env
    } finally {
      set({ envBusy: false })
    }
  },

  /** 一键检测并安装：缺什么装什么，最后重新检测 */
  async runAutoFix() {
    set({ envBusy: true, envLogs: [] })
    const log = (text: string) => set((s) => ({ envLogs: [...s.envLogs, { stepId: 'app', stream: 'info', text }] }))
    try {
      log('开始检测环境…')
      let env = await api.env.check()
      set({ env })
      const need = (id: string) => env.items.find((i) => i.id === id && (i.status === 'missing' || i.status === 'error'))
      if (need('claude')) {
        log('未检测到 Claude Code，开始自动安装…')
        const ok = await api.env.installClaude()
        log(ok ? 'Claude Code 安装完成' : 'Claude Code 安装失败，请查看上方日志，或点击「在终端中安装」')
        env = await api.env.check()
        set({ env })
      }
      const gitItem = env.items.find((i) => i.id === 'git')
      if (gitItem && (gitItem.status === 'missing' || gitItem.status === 'warn') && gitItem.fixable) {
        log('开始安装 Git…')
        const ok = await api.env.installGit()
        log(ok ? 'Git 安装完成' : 'Git 安装未完成')
        env = await api.env.check()
        set({ env })
      }
      log(env.ready ? '检测完成：环境已就绪' : '检测完成：仍有未通过的必需项，请按提示处理')
    } finally {
      set({ envBusy: false })
    }
  },

  toast(msg) {
    set({ toastMsg: msg })
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => set({ toastMsg: null }), 2200)
  },

  patchDraft(p) {
    // 授权只能经确认写入。换项目或降级都取消待确认/信任续发，不把 A 的授权带到 B。
    if (p.mode === 'bypassPermissions') {
      const { mode: _mode, ...rest } = p
      if (Object.keys(rest).length) get().patchDraft(rest)
      get().setDraftMode('bypassPermissions')
      return
    }
    const changedCwd = p.cwd !== undefined && p.cwd !== get().draft.cwd
    if (changedCwd || p.mode !== undefined) contextSeq++
    set((s) => ({ draft: { ...s.draft, ...p,
      ...(changedCwd ? { dir: undefined, memory: undefined, mode: p.mode ?? safeDefault(s.settings.defaultPermissionMode) } : {}),
      ...(changedCwd || p.mode !== undefined ? { fullAccessConfirmed: undefined } : {}) },
      ...(changedCwd || p.mode !== undefined ? { fullAccessPrompt: null, trustPrompt: null } : {}) }))
  },

  toggleRight(tab) {
    set((s) => {
      // 预览占着右侧时：带页签 → 关掉预览并显示该页；侧栏开关 → 直接收起右侧
      if (s.preview) return tab ? { preview: null, previewFull: false, rightOpen: true, rightTab: tab } : { preview: null, previewFull: false, rightOpen: false }
      return tab && (!s.rightOpen || s.rightTab !== tab) ? { rightOpen: true, rightTab: tab } : { rightOpen: !s.rightOpen }
    })
  },

  async markNotifRead(id) {
    set((s) => ({ notifs: s.notifs.map((n) => (n.id === id ? { ...n, read: true } : n)) }))
    await api.notify.read(id)
  },

  clearEnvLogs() {
    set({ envLogs: [] })
  },

  openPreview(path, opts) {
    const taskId = opts?.taskId ?? get().activeId
    if (!taskId) return
    set({ preview: { taskId, path, title: opts?.title, list: opts?.list } })
  },

  closePreview() {
    set({ preview: null, previewFull: false })
  },

  async loadOutputs(taskId) {
    const list = await api.files.outputs(taskId)
    set((s) => ({ outputs: { ...s.outputs, [taskId]: list } }))
  },

  async jumpTo(t) {
    set({ paletteOpen: false })
    if (!get().tasks.some((x) => x.id === t.taskId)) await get().refreshTasks()
    if (!get().tasks.some((x) => x.id === t.taskId)) return get().toast('这个会话已无法打开（可能已被删除）')
    await get().openTask(t.taskId)
    set({ jump: { ...t, seq: ++jumpSeq } })
  },

  openSettings(section) {
    set({ settingsOpen: true, settingsSection: section ?? null })
  },

  openSearch(q) {
    set({ paletteOpen: true, paletteQ: q ?? '' })
  },

  openServices(id) {
    set((s) => ({ preview: null, previewFull: false, rightOpen: true, rightTab: 'services', svcSel: id === undefined ? s.svcSel : id }))
  },

  async svcAction(id, act) {
    const taskId = get().activeId ?? undefined
    try {
      if (act === 'start') await api.services.start(id, taskId)
      else if (act === 'stop') await api.services.stop(id, taskId)
      else await api.services.restart(id, taskId)
    } catch (e) {
      get().toast(errMsg(e))
    }
  },

  /** 把服务最近的输出发到会话里，让 Claude 分析 */
  async askClaudeAboutService(id, opts) {
    const s = get()
    const isBg = id.startsWith('bg:')
    const svc = isBg ? undefined : s.services.find((x) => x.id === id)
    const bg = isBg ? s.bgTasks.find((x) => 'bg:' + x.id === id) : undefined
    if (!svc && !bg) return s.toast('服务不存在')
    // 目标会话：指定的 → 当前打开的同项目会话 → 该项目最近的会话
    const proj = svc?.project ?? bg!.project
    let taskId = opts?.taskId
    const cur = s.view === 'task' ? s.tasks.find((t) => t.id === s.activeId) : undefined
    if (!taskId && cur && projectKey(cur.cwd) === proj) taskId = cur.id
    if (!taskId && bg) taskId = bg.taskId
    if (!taskId) taskId = s.tasks.filter((t) => projectKey(t.cwd) === proj).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id
    if (!taskId) return s.toast('这个项目还没有会话，先新建一个任务再发送')
    const { lines } = await api.services.logs(id)
    const pick = lines.filter((l) => !opts?.errorsOnly || l.lv === 'error' || l.lv === 'warn').slice(opts?.errorsOnly ? -60 : -80)
    const body = pick.map((l) => (l.s === 'in' ? '> ' : l.s === 'sys' ? '# ' : '') + l.text).join('\n')
    let head: string
    if (svc) {
      const r = svc.run
      const st = r.status === 'crashed' || r.status === 'exited' ? `${STATUS_LABEL[r.status]}（${r.signal ? '信号 ' + r.signal : '退出码 ' + (r.exitCode ?? '未知')}）` : STATUS_LABEL[r.status]
      head = `服务「${svc.name}」当前状态：${st}。\n命令：\`${svc.command}\`\n目录：${svc.cwd}`
    } else head = `后台命令：\`${bg!.command || bg!.description}\`（${bg!.status === 'running' ? '运行中' : '已结束'}）`
    const text = `${head}\n\n下面是最近 ${pick.length} 行${opts?.errorsOnly ? '错误 / 警告' : ''}输出，请帮我分析原因，需要的话直接修复：\n\n\`\`\`text\n${body || '（没有输出）'}\n\`\`\``
    if (s.activeId !== taskId || s.view !== 'task') await get().openTask(taskId)
    await get().sendMessage(text, [])
  }
}))

// ---------- 选择器 ----------
export const selectActiveTask = (s: State) => s.tasks.find((t) => t.id === s.activeId) ?? null
export const projectNameOf = (cwd: string) => baseName(cwd)
export const EMPTY_ITEMS: TItem[] = []

/** 当前任务所在项目的服务 */
let legacyFor: unknown = null
let legacyMap = new Map<string, string>()
/** 整理过的任务：整理前共用文件夹里已有的服务也要看得到 */
const legacyOf = (cwd: string): string => {
  const ts = useStore.getState().tasks
  if (ts !== legacyFor) {
    legacyFor = ts
    legacyMap = new Map()
    for (const t of ts) if (t.workDirFrom && t.cwd) legacyMap.set(projectKey(t.cwd), projectKey(t.workDirFrom))
  }
  return legacyMap.get(projectKey(cwd)) ?? ''
}
export const projectServices = (services: ServiceView[], cwd?: string) => {
  if (!cwd) return []
  const k = projectKey(cwd)
  const old = legacyOf(cwd)
  return services.filter((x) => x.project === k || (!!old && x.project === old))
}
