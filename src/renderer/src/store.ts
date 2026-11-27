import { create } from 'zustand'
import { TimelineBuilder, type TItem } from '@shared/timeline'
import {
  DEFAULT_SETTINGS,
  type AppNotification,
  type EnvLogLine,
  type EnvReport,
  type ImageAttachment,
  type OutputFile,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequestInfo,
  type ProjectInfo,
  type SearchKind,
  type Settings,
  type SlashCommandInfo,
  type TaskListItem,
  type UpdateState
} from '@shared/types'
import { api, type AppInfo, type SettingsPatch } from './api'
import { beep, baseName } from './utils'

export type View = 'new' | 'task' | 'inbox' | 'oplog'
export type RightTab = 'changes' | 'files' | 'plan' | 'activity'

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

export interface StartParams {
  cwd: string
  text: string
  images: (ImageAttachment & { preview?: string })[]
  mode: PermissionMode
  model: string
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
  git: Record<string, { branch: string; dirty: number } | null>

  draft: { cwd: string; mode: PermissionMode; model: string }
  rightOpen: boolean
  rightTab: RightTab
  trustPrompt: { cwd: string; onOk: () => void } | null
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

  init(): Promise<void>
  refreshTasks(): Promise<void>
  refreshProjects(): Promise<void>
  refreshGit(cwd: string): Promise<void>
  openTask(id: string): Promise<void>
  openNew(cwd?: string): void
  setView(v: View): void
  startTask(p: StartParams): Promise<void>
  sendMessage(text: string, images: (ImageAttachment & { preview?: string })[]): Promise<void>
  interrupt(): Promise<void>
  respondPerm(requestId: string, d: PermissionDecision): Promise<void>
  setMode(mode: PermissionMode): Promise<void>
  setModel(model: string): Promise<void>
  saveSettings(p: SettingsPatch): Promise<void>
  checkEnv(): Promise<EnvReport>
  runAutoFix(): Promise<void>
  toast(msg: string): void
  patchDraft(p: Partial<State['draft']>): void
  toggleRight(tab?: RightTab): void
  markNotifRead(id: string): Promise<void>
  clearEnvLogs(): void
  openPreview(path: string, opts?: { taskId?: string; list?: string[]; title?: string }): void
  closePreview(): void
  loadOutputs(taskId: string): Promise<void>
  jumpTo(t: Omit<JumpTarget, 'seq'>): Promise<void>
  openSettings(section?: string): void
  openSearch(q?: string): void
}

// 时间线构建器放在 store 之外（体量大、更新频繁），仅把 items 同步进 store
const builders = new Map<string, TimelineBuilder>()
const loaded = new Set<string>()
const dirty = new Set<string>()
let flushTimer: ReturnType<typeof setTimeout> | null = null
let listTimer: ReturnType<typeof setTimeout> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let inited = false
let jumpSeq = 0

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
  git: {},

  draft: { cwd: '', mode: 'default', model: '' },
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

  async init() {
    if (inited) return
    inited = true
    const [app, settings] = await Promise.all([api.app.info(), api.settings.get()])
    document.documentElement.dataset.platform = app.platform
    set({ app, settings, draft: { cwd: '', mode: settings.defaultPermissionMode, model: settings.defaultModel } })

    // ---- 事件接线 ----
    api.on('task:event', ({ taskId, msg }) => {
      const b = builderFor(taskId)
      let changed = false
      if (msg?.type === 'deskcode_error') {
        b.addNotice('error', `任务异常中断：${msg.error}`)
        changed = true
      } else changed = b.apply(msg)
      if (changed) scheduleFlush(taskId)
    })
    api.on('task:state', ({ taskId, state, pendingCount }) => {
      const exists = get().tasks.some((t) => t.id === taskId)
      if (exists) patchTask(taskId, { state, pendingCount })
      else void get().refreshTasks()
    })
    api.on('task:init', (p) => {
      set((s) => ({ info: { ...s.info, [p.taskId]: { model: p.model, commands: p.commands, tools: p.tools } }, commands: p.commands.length ? p.commands : s.commands }))
    })
    api.on('tasks:changed', () => {
      if (listTimer) clearTimeout(listTimer)
      listTimer = setTimeout(() => {
        void get().refreshTasks()
        const id = get().activeId
        if (id && get().view === 'task' && document.hasFocus()) void api.ui.setActiveTask(id)
      }, 250)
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
      else if (taskId) void get().openTask(taskId)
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
      else if (cmd === 'search') s.openSearch()
      else if (cmd === 'find' && s.view === 'task') set({ findOpen: true })
    })

    // ---- 初始数据 ----
    const [perms, notifs, commands] = await Promise.all([api.tasks.pending(), api.notify.list(), api.tasks.commands()])
    set({ perms, notifs: notifs.slice().sort((a, b) => b.ts - a.ts), commands })
    await Promise.all([get().refreshTasks(), get().refreshProjects()])
    const proj = get().projects
    if (proj.length && !get().draft.cwd) set((s) => ({ draft: { ...s.draft, cwd: proj[0].path } }))
    set({ ready: true })

    // 首次启动或环境不完整时打开向导
    void get()
      .checkEnv()
      .then((r) => {
        if (!get().settings.setupDone || !r.ready) set({ envOpen: true })
      })
  },

  async refreshTasks() {
    const tasks = await api.tasks.list()
    set({ tasks })
  },

  async refreshProjects() {
    const projects = await api.projects.recent()
    set({ projects })
  },

  async refreshGit(cwd) {
    if (!cwd) return
    const g = await api.git.info(cwd)
    set((s) => ({ git: { ...s.git, [cwd]: g } }))
  },

  async openTask(id) {
    set((s) => ({ view: 'task', activeId: id, findOpen: s.activeId === id ? s.findOpen : false, ...(s.preview && s.preview.taskId !== id ? { preview: null, previewFull: false } : {}) }))
    void api.ui.setActiveTask(id)
    const t = get().tasks.find((x) => x.id === id)
    if (t?.cwd) void get().refreshGit(t.cwd)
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
    void api.ui.setActiveTask(null)
    // 目录沿用上次；权限模式 / 模型每次回到默认值，避免「完全放行」之类的高风险选择被带到下一个任务
    set((s) => ({ view: 'new', activeId: null, draft: { cwd: cwd ?? s.draft.cwd, mode: s.settings.defaultPermissionMode, model: s.settings.defaultModel } }))
  },

  setView(v) {
    if (v !== 'task') void api.ui.setActiveTask(null)
    set({ view: v })
  },

  async startTask(p) {
    if (!p.cwd) return get().toast('请先选择工作目录')
    if (!(await api.projects.isTrusted(p.cwd))) {
      set({ trustPrompt: { cwd: p.cwd, onOk: () => void get().startTask(p) } })
      return
    }
    const id = crypto.randomUUID()
    const b = new TimelineBuilder()
    b.addUser(p.text, p.images.map((i) => i.preview ?? `data:${i.mediaType};base64,${i.data}`))
    builders.set(id, b)
    loaded.add(id)
    scheduleFlush(id)
    const now = Date.now()
    const item: TaskListItem = {
      id,
      cwd: p.cwd,
      title: p.text.replace(/\s+/g, ' ').trim().slice(0, 60) || '图片任务',
      pinned: false,
      archived: false,
      createdAt: now,
      updatedAt: now,
      permissionMode: p.mode,
      model: p.model,
      source: 'desk',
      unread: false,
      state: 'running',
      pendingCount: 0
    }
    set((s) => ({ tasks: [item, ...s.tasks], view: 'task', activeId: id }))
    void api.ui.setActiveTask(id)
    void get().refreshGit(p.cwd)
    const r = await api.tasks.create({ id, cwd: p.cwd, text: p.text, images: p.images.map(({ mediaType, data, name }) => ({ mediaType, data, name })), permissionMode: p.mode, model: p.model })
    if (!r.ok) {
      b.addNotice('error', r.error === 'UNTRUSTED' ? '该目录尚未被信任' : r.error)
      scheduleFlush(id)
      patchTask(id, { state: 'error' })
    }
    void get().refreshTasks()
    void get().refreshProjects()
  },

  async sendMessage(text, images) {
    const id = get().activeId
    if (!id) return
    const t = get().tasks.find((x) => x.id === id)
    if (!t) return
    if (t.cwd && !(await api.projects.isTrusted(t.cwd))) {
      set({ trustPrompt: { cwd: t.cwd, onOk: () => void get().sendMessage(text, images) } })
      return
    }
    const b = builderFor(id)
    b.addUser(text, images.map((i) => i.preview ?? `data:${i.mediaType};base64,${i.data}`))
    scheduleFlush(id)
    patchTask(id, { state: 'running', updatedAt: Date.now(), unread: false })
    const r = await api.tasks.send(id, text, images.map(({ mediaType, data, name }) => ({ mediaType, data, name })))
    if (!r.ok) {
      b.addNotice('error', r.error === 'UNTRUSTED' ? '该目录尚未被信任' : (r.error ?? '发送失败'))
      scheduleFlush(id)
      patchTask(id, { state: 'error' })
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

  async setMode(mode) {
    const id = get().activeId
    if (!id) return
    patchTask(id, { permissionMode: mode })
    await api.tasks.setMode(id, mode)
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
    set((s) => ({ draft: { ...s.draft, ...p } }))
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
  }
}))

// ---------- 选择器 ----------
export const selectActiveTask = (s: State) => s.tasks.find((t) => t.id === s.activeId) ?? null
export const projectNameOf = (cwd: string) => baseName(cwd)
export const EMPTY_ITEMS: TItem[] = []
