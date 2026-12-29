import { create } from 'zustand'
import { TimelineBuilder, type TItem } from '@shared/timeline'
import type { ContextInfo } from '@shared/context'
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
import { effortLevelsFor, effortModelFor, type TaskEffort } from '@shared/effort'
import { api, errMsg, type AppInfo, type SettingsPatch } from './api'
import { normalizePermissionMode } from '@shared/permissions'
import { STATUS_LABEL, projectKey, type BgTaskView, type ServiceView } from '@shared/services'
import { beep, baseName } from './utils'
import { TaskStateOrder } from './task-state'
import type { HistoryPage, HistoryRequest, HistoryUser } from '@shared/history'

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

export interface HistoryPaging {
  ready: boolean
  full: boolean
  loading: boolean
  revision: string
  before: string | null
  hasMore: boolean
  start: number
  users: HistoryUser[]
  failed?: HistoryRequest
}
const EMPTY_PAGING: HistoryPaging = { ready: false, full: false, loading: false, revision: '', before: null, hasMore: false, start: Infinity, users: [] }

/** 按完整用户轮次切窗；未渲染的已读轮次仍保存在 timelines 中。 */
export function historyWindow(items: TItem[], endId?: string, limit = 60) {
  const starts: number[] = []
  for (let i = 0; i < items.length; i++) if (items[i].kind === 'user') starts.push(i)
  let end = endId ? starts.findIndex((i) => items[i].id === endId) + 1 : starts.length
  if (end <= 0) end = starts.length
  // 工具尚未结束时插入的排队 user 与上一轮不可分；60 轮是软上限。
  while (end < starts.length && itemGroups.get(items[starts[end]]) && itemGroups.get(items[starts[end]]) === itemGroups.get(items[starts[end - 1]])) end++
  let start = Math.max(0, end - limit)
  while (start > 0 && itemGroups.get(items[starts[start]]) && itemGroups.get(items[starts[start]]) === itemGroups.get(items[starts[start - 1]])) start--
  // 实时工具也不能因窗口化被隐藏（实时 user 未必已写入历史组元数据）。
  const activeTool = items.findIndex((item) => item.kind === 'tool' && item.status === 'running')
  if (activeTool >= 0 && activeTool < (starts[start] ?? 0)) {
    while (start > 0 && starts[start] > activeTool) start--
  }
  const from = start > 0 ? starts[start] : 0
  const to = end < starts.length ? starts[end] : items.length
  return { items: items.slice(from, to), start, end, total: starts.length, starts }
}

function hasHistoryTarget(items: TItem[], id: string): boolean {
  return items.some((item) => item.id === id || ((item.kind === 'text' || item.kind === 'thinking') && item.msgId === id) || (item.kind === 'tool' && !!item.children && hasHistoryTarget(item.children, id)))
}

/** 新建项目对话框 */
export interface ProjectDialogState {
  tab: 'new' | 'existing'
  /** 使用已有文件夹：预先选好的目录 */
  path?: string
}

export interface StartParams {
  cwd: string
  text: string
  images: (ImageAttachment & { preview?: string })[]
  files: FileAttachment[]
  mode: PermissionMode
  model: string
  effort?: TaskEffort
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
  followSendSeq: number
  loadingHistory: Record<string, boolean>
  historyIssue: Record<string, { level: 'warn' | 'error'; message: string } | undefined>
  historyPaging: Record<string, HistoryPaging | undefined>
  info: Record<string, TaskInfo>
  context: Record<string, ContextInfo | null | undefined>
  contextFull: Record<string, ContextInfo | null | undefined>
  contextBusy: Record<string, boolean>
  contextError: Record<string, string | undefined>
  taskOperation: Record<string, 'compact' | 'recover' | undefined>
  recoverPrompt: { taskId: string; kind: 'fork' | 'fresh'; sessionId: string } | null
  sessionJump: { taskId: string; sessionId?: string; seq: number } | null
  perms: PermissionRequestInfo[]
  notifs: AppNotification[]
  projects: ProjectInfo[]
  /** 我新建 / 添加的项目、已移除的项目、自定义名称 */
  proj: ProjectsState
  projectDialog: ProjectDialogState | null
  git: Record<string, { branch: string; dirty: number } | null>

  draft: { cwd: string; mode: PermissionMode; model: string; effort?: TaskEffort; dir?: DirMode; memory?: MemoryMode }
  rightOpen: boolean
  rightTab: RightTab
  allFilesTask: string | null
  trustPrompt: { cwd: string; onOk: () => void; onCancel?: () => void } | null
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
  modelsByCwd: Record<string, ModelList>
  taskSettingsBusy: Record<string, boolean>
  taskSettingsError: Record<string, string | undefined>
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
  reloadHistory(id: string): Promise<void>
  historyWindow: typeof historyWindow
  loadHistoryPage(id: string, request?: HistoryRequest): Promise<boolean>
  retryHistory(id: string): Promise<void>
  loadContext(id: string, full?: boolean): Promise<ContextInfo | null>
  compactTask(id: string, focus: string): Promise<boolean>
  requestRecovery(id: string, kind: 'fork' | 'fresh'): void
  recoverTask(id: string, kind: 'fork' | 'fresh', expectedSessionId: string): Promise<boolean>
  showSessions(id: string, sessionId?: string): Promise<void>
  openNew(cwd?: string): void
  setView(v: View): void
  startTask(p: StartParams): Promise<boolean>
  sendMessage(text: string, images: (ImageAttachment & { preview?: string })[], files?: FileAttachment[]): Promise<boolean>
  loadModels(cwd?: string, force?: boolean): Promise<void>
  interrupt(): Promise<void>
  respondPerm(requestId: string, d: PermissionDecision): Promise<void>
  setMode(mode: PermissionMode): Promise<void>
  setModel(model: string, taskId?: string): Promise<void>
  setEffort(effort: TaskEffort, taskId?: string): Promise<void>
  saveSettings(p: SettingsPatch): Promise<void>
  checkEnv(): Promise<EnvReport>
  runAutoFix(): Promise<void>
  toast(msg: string): void
  patchDraft(p: Partial<State['draft']>): void
  toggleRight(tab?: RightTab): void
  markNotifRead(id: string): Promise<void>
  refreshNotifs(): Promise<void>
  removeNotif(id: string): Promise<boolean>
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
let notifRefreshSeq = 0
const modelRequests = new Map<string, number>()
let modelRequestSeq = 0
const FALLBACK_LIST: ModelList = { models: FALLBACK_MODELS, source: 'fallback', updatedAt: 0 }
// 仅成功删除后记住 id，防止删除之前发出的列表回包 / 旧事件把消息带回来。
const removedNotifIds = new Set<string>()
const removingNotifs = new Map<string, Promise<boolean>>()
const respondingPerms = new Set<string>()
const historyRequests = new Map<string, number>()
const historyEvents = new Map<string, any[]>()
// 本地 addUser 的临时 id 与历史 uuid 不同；只有已回放过的用户身份才参与缺失判断。
const historyItemKeys = new Map<string, Set<string>>()
const contextVersions = new Map<string, number>()
let historySeq = 0
let contextSeq = 0
let openTaskSeq = 0
const taskStateOrder = new TaskStateOrder()
const pageJobs = new Map<string, { seq: number; promise: Promise<boolean> }>()
const pageCache = new Map<string, Map<string, HistoryPage>>()
const pageEventKeys = new Map<string, Set<string>>()
const itemSessions = new WeakMap<TItem, string>()
const itemGroups = new WeakMap<TItem, string>()

function pageEventKey(m: any, fallback: string): string | undefined {
  // stream_event 的多个增量可共享 uuid，绝不能用完整消息去重规则过滤。
  return m?.type !== 'stream_event' && typeof m?.uuid === 'string' && m.uuid ? JSON.stringify([m.session_id || fallback, m.parent_tool_use_id || '', m.type, m.uuid]) : undefined
}

function itemIdentity(item: TItem) {
  return item.id // 完整消息只按 SDK uuid/块编号，不按正文或 msgId 合并不同消息。
}

// 列表回包会重新分配对象；未变化的任务保留引用，避免正文和全部侧栏跟着重渲染。
function sameTaskValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && sameTaskValue(left[key], right[key]))
}

/** 提升页中权威完整状态，保留原对象（toolIndex 正指向它）、实时 children 与流式索引。 */
function mergePageItem(old: TItem, incoming: TItem, session: string): TItem {
  if (old.kind !== 'tool' || incoming.kind !== 'tool') return old
  const children = old.children ? [...old.children] : []
  for (const child of incoming.children ?? []) {
    const match = children.find((item) => item.kind === child.kind && itemIdentity(item) === itemIdentity(child))
    if (match) mergePageItem(match, child, session)
    else { itemSessions.set(child, session); children.push(child) }
  }
  const input = old.input && incoming.input && typeof old.input === 'object' && typeof incoming.input === 'object'
    ? { ...incoming.input, ...old.input, ...(incoming.status !== 'running' || old.status === 'running' ? incoming.input : {}) }
    : old.input ?? incoming.input
  const completed = old.status === 'running' && incoming.status !== 'running'
  Object.assign(old, {
    name: incoming.name || old.name, input,
    ...(completed ? { status: incoming.status, result: incoming.result, resultData: incoming.resultData, endTs: incoming.endTs } : {}),
    ...(incoming.status !== 'running' && old.result == null ? { result: incoming.result } : {}),
    ...(incoming.status !== 'running' && old.resultData == null ? { resultData: incoming.resultData } : {}),
    ...(incoming.status !== 'running' && old.endTs == null ? { endTs: incoming.endTs } : {}),
    ...(children.length ? { children } : {})
  })
  return old
}

/** 只做单方向身份合并，不把部分页交给全快照缺失保护，也不重放实时队列。 */
function mergeHistoryPage(previous: TItem[], incoming: TItem[], users: HistoryUser[], fallback: string, incomingSession: string) {
  const ranks = new Map(users.map((u, i) => [JSON.stringify([u.sessionId, u.id]), i]))
  type Row = { item: TItem; session: string; key: string; owner?: string; rank?: number }
  const collect = (list: TItem[], initial: string): Row[] => {
    let session = initial
    let owner: string | undefined
    const rows: Row[] = list.map(item => {
      if (item.kind === 'session') { session = item.sessionId; owner = undefined }
      session = itemSessions.get(item) ?? session
      itemSessions.set(item, session)
      if (item.kind === 'user') owner = JSON.stringify([session, item.id])
      return { item, session, key: JSON.stringify([session, item.kind, itemIdentity(item)]), owner, rank: owner ? ranks.get(owner) : undefined }
    })
    let contextual: { session: string; rank?: number } | undefined
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (row.owner) contextual = { session: row.session, rank: row.rank }
      else if (contextual?.session === row.session) row.rank = contextual.rank
      else contextual = undefined
    }
    return rows
  }
  const oldRows = collect(previous, fallback), newRows = collect(incoming, incomingSession)
  const newByKey = new Map(newRows.map(row => [row.key, row]))
  const alias = (row: Row) => {
    if ((row.item.kind !== 'text' && row.item.kind !== 'thinking') || !row.item.msgId) return undefined
    const block = /:(\d+)$/.exec(row.item.id)?.[1]
    return block === undefined ? undefined : JSON.stringify([row.session, row.item.kind, row.item.msgId, block])
  }
  const finalCandidates = new Map<string, Row[]>()
  for (const row of newByKey.values()) {
    const key = alias(row)
    if (!key || (row.item.kind !== 'text' && row.item.kind !== 'thinking') || !row.item.final) continue
    const candidates = finalCandidates.get(key) ?? []
    candidates.push(row)
    finalCandidates.set(key, candidates)
  }
  const finals = new Map([...finalCandidates].filter(([, candidates]) => candidates.length === 1).map(([key, candidates]) => [key, candidates[0]]))
  const newUsers = new Map(newRows.filter(row => row.item.kind === 'user').map(row => [row.owner!, row]))
  const oldOwners = new Set(oldRows.filter(row => row.item.kind === 'user').map(row => row.owner!))
  const evidence = new Map<string, Set<string>>()
  // 旧宿主/升级前的临时输入没有持久 UUID。只用同 scope 的共同输出作身份证据，绝不按正文猜。
  for (const row of oldRows) {
    if (!row.owner || ranks.has(row.owner) || (row.item.kind !== 'text' && row.item.kind !== 'thinking' && row.item.kind !== 'tool')) continue
    const key = alias(row)
    const placeholder = row.item.kind !== 'tool' && row.item.id.startsWith('s:') && key ? finals.get(key) : undefined
    const target = (newByKey.get(row.key) ?? placeholder)?.owner
    if (target && ranks.has(target) && !oldOwners.has(target)) {
      const matches = evidence.get(row.owner) ?? new Set<string>()
      matches.add(target); evidence.set(row.owner, matches)
    }
  }
  const candidates = new Map<string, string>(), uses = new Map<string, number>()
  for (const [owner, matches] of evidence) if (matches.size === 1) {
    const target = [...matches][0]
    candidates.set(owner, target); uses.set(target, (uses.get(target) ?? 0) + 1)
  }
  for (const row of oldRows) {
    const target = row.owner && candidates.get(row.owner)
    if (!target || uses.get(target) !== 1) continue
    if (row.item.kind === 'user') {
      const canonical = newUsers.get(target)!.item
      const original = row.item
      row.item = { ...original, id: canonical.id }
      itemSessions.set(row.item, row.session)
      const group = itemGroups.get(original)
      if (group) itemGroups.set(row.item, group)
      row.key = JSON.stringify([row.session, 'user', canonical.id])
    }
    row.owner = target; row.rank = ranks.get(target)
  }
  const protectedAliases = new Set<string>()
  for (const row of oldRows) {
    if ((row.item.kind !== 'text' && row.item.kind !== 'thinking') || !row.item.id.startsWith('s:')) continue
    const key = alias(row), complete = key && finals.get(key)
    if (!complete) continue // 模糊同块的多个合法 UUID 全保留，不能猜一个或按 alias 全部过滤。
    if (row.item.streaming === true) { if (key) protectedAliases.add(key); continue }
    if (complete && complete.item.kind === row.item.kind && complete.item.text && (!row.item.text || complete.item.text.startsWith(row.item.text))) {
      row.item = complete.item; row.key = complete.key
      itemSessions.set(row.item, row.session)
    } else if (key) protectedAliases.add(key) // 短页或不一致正文不能抹掉已有非空正文，也不重复追加同块final。
  }
  const seen = new Map(oldRows.map(row => [row.key, row]))
  const positions = new Map(oldRows.map((row, index) => [row, index]))
  const ownerStart = new Map<string, number>(), ownerEnd = new Map<string, number>()
  oldRows.forEach((row, index) => { if (row.owner) { if (!ownerStart.has(row.owner)) ownerStart.set(row.owner, index); ownerEnd.set(row.owner, index) } })
  // 无共同锚点时用目录寻找下一旧轮次；只排序轻量排名，不重排旧正文。
  const ranked = oldRows.flatMap((row, index) => row.rank === undefined ? [] : [{ rank: row.rank, index }]).sort((a, b) => a.rank - b.rank)
  const suffix = new Array<number>(ranked.length)
  for (let i = ranked.length - 1, earliest = oldRows.length; i >= 0; i--) { earliest = Math.min(earliest, ranked[i].index); suffix[i] = earliest }
  const afterRank = (rank: number) => {
    let lo = 0, hi = ranked.length
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (ranked[mid].rank <= rank) lo = mid + 1; else hi = mid }
    return suffix[lo] ?? oldRows.length
  }
  const inserts = new Map<number, Row[]>()
  let pending: Row[] = [], last: Row | undefined
  const insert = (next?: Row) => {
    if (!pending.length) return
    let floor = 0
    for (let from = 0; from < pending.length;) {
      let end = from + 1
      const first = pending[from]
      while (end < pending.length && pending[end].owner === first.owner && pending[end].session === first.session) end++
      let at = next ? (first.owner && first.owner !== next.owner && next.owner ? ownerStart.get(next.owner)! : positions.get(next)!) : -1
      // 新轮次必须跨过前一旧轮次未出现在页中的尾回复/统计，不能插在最后共同输出之后切开旧轮。
      const after = last ? (first.owner && first.owner !== last.owner && last.owner ? ownerEnd.get(last.owner)! + 1 : positions.get(last)! + 1) : -1
      if (at < 0 || (after > 0 && at < after)) at = after > 0 ? after : -1
      if (at < 0) {
        const rank = pending.slice(from, end).find(row => row.rank !== undefined)?.rank
        at = rank === undefined ? oldRows.length : afterRank(rank)
        while (at > 0 && oldRows[at - 1].item.kind === 'session' && oldRows[at - 1].session !== first.session) at--
      }
      at = Math.max(floor, at); floor = at
      const bucket = inserts.get(at) ?? []
      for (let i = from; i < end; i++) bucket.push(pending[i])
      inserts.set(at, bucket); from = end
    }
    pending = []
  }
  for (const row of newRows) {
    const old = seen.get(row.key)
    if (old) {
      insert(old)
      mergePageItem(old.item, row.item, row.session)
      if (itemGroups.has(row.item)) itemGroups.set(old.item, itemGroups.get(row.item)!)
      last = old
    } else {
      const key = alias(row)
      if ((row.item.kind === 'text' || row.item.kind === 'thinking') && row.item.final && key && protectedAliases.has(key)) continue
      seen.set(row.key, row); pending.push(row)
    }
  }
  insert()
  // 原记录的相对顺序不变；分页只能补入缺少条目、提升工具完成态，不能把回复搬出原轮次。
  const items: TItem[] = []
  for (let i = 0; i <= oldRows.length; i++) {
    for (const row of inserts.get(i) ?? []) items.push(row.item)
    if (i < oldRows.length) items.push(oldRows[i].item)
  }
  return items
}

function historyShape(items: TItem[], sessionId: string, known?: Set<string>) {
  const keys = new Set<string>()
  const users = new Set<string>()
  const counts = new Map<string, number>()
  const visit = (list: TItem[], session: string, parent = '') => {
    for (const item of list) {
      if (item.kind === 'session') session = item.sessionId
      else session = itemSessions.get(item) ?? session
      // 这些条目由本地状态生成，不能用随机 id 或条数判定持久化消息丢失。
      // SDK getSessionMessages 通常也不返回 result 对应的 turn 统计。
      if (item.kind === 'notice' || item.kind === 'risk' || item.kind === 'compact' || item.kind === 'turn') continue
      const scope = JSON.stringify([session, parent, item.kind])
      counts.set(scope, (counts.get(scope) ?? 0) + 1)
      // 同一 SDK message 的流式占位与最终回复 id 不同，但 msgId 不变。
      const identity = (item.kind === 'text' || item.kind === 'thinking') && item.msgId ? [item.msgId, /:(\d+)$/.exec(item.id)?.[1] ?? item.id] : item.id
      const key = JSON.stringify([session, parent, item.kind, identity])
      if (item.kind !== 'user' || !known || known.has(key)) keys.add(key)
      if (item.kind === 'user') users.add(key)
      if (item.kind === 'tool' && item.status !== 'running') keys.add(JSON.stringify([session, parent, 'tool-result', item.id]))
      if (item.kind === 'tool' && item.children) visit(item.children, session, item.id)
    }
  }
  visit(items, sessionId)
  return { keys, counts, users }
}

export function taskOperationBlock(id: string): string | null {
  const s = useStore.getState()
  const t = s.tasks.find((x) => x.id === id)
  if (!t) return '任务已不存在，请刷新后再试'
  if (s.taskOperation[id]) return '正在处理当前会话，请等待操作结束'
  if (s.loadingHistory[id]) return '正在刷新会话历史，请稍候'
  if (s.taskSettingsBusy[id]) return '正在保存任务设置，请稍候'
  if (t.state === 'running') return '请先停止任务，运行中不能压缩或切换会话'
  if (t.state === 'waiting' || t.pendingCount > 0 || s.perms.some((p) => p.taskId === id)) return '请先处理待审批事项，再压缩或切换会话'
  if (t.sessionPending) return '当前新会话尚未写入历史，请先在此会话发送消息；不能恢复或复制未写入的会话'
  if (s.timelines[id]?.some((x) => x.kind === 'compact' && x.phase === 'running')) return '原生上下文压缩尚未结束，请稍候'
  return null
}

async function refreshOperationState(id: string) {
  const [, perms] = await Promise.all([useStore.getState().refreshTasks(), api.tasks.pending()])
  useStore.setState((s) => ({ perms: [...s.perms.filter((p) => p.taskId !== id), ...perms.filter((p) => p.taskId === id)] }))
}

async function ensureTrusted(cwd: string): Promise<boolean> {
  if (await api.projects.isTrusted(cwd)) return true
  return new Promise((resolve) => useStore.setState({ trustPrompt: { cwd, onOk: () => resolve(true), onCancel: () => resolve(false) } }))
}

function builderFor(id: string): TimelineBuilder {
  let b = builders.get(id)
  if (!b) {
    const t = useStore.getState().tasks.find((x) => x.id === id)
    b = new TimelineBuilder({ sessionId: t?.activeSessionId || id })
    builders.set(id, b)
  }
  return b
}

let flushDue = 0
function flushTimelines() {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = null
  if (!dirty.size) return
  const next = { ...useStore.getState().timelines }
  for (const id of dirty) {
    const builder = builders.get(id)
    if (builder) next[id] = builder.items
  }
  dirty.clear()
  useStore.setState({ timelines: next })
}

function scheduleFlush(id: string, delta = false) {
  dirty.add(id)
  const s = useStore.getState()
  // 只对连续增量降频；结构变化和异常可提前唤醒刷新，不能被不停到达的片段无限推迟。
  const background = document.hidden || s.view !== 'task' || s.activeId !== id
  const delay = !delta ? 35 : background ? 1000 : document.hasFocus() ? 85 : 350
  const due = performance.now() + delay
  if (flushTimer && flushDue <= due) return
  if (flushTimer) clearTimeout(flushTimer)
  flushDue = due
  flushTimer = setTimeout(flushTimelines, delay)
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
  followSendSeq: 0,
  loadingHistory: {},
  historyIssue: {},
  historyPaging: {},
  info: {},
  context: {},
  contextFull: {},
  contextBusy: {},
  contextError: {},
  taskOperation: {},
  recoverPrompt: null,
  sessionJump: null,
  perms: [],
  notifs: [],
  projects: [],
  proj: { mine: [], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false },
  projectDialog: null,
  git: {},

  draft: { cwd: '', mode: 'default', model: '' },
  rightOpen: false,
  rightTab: 'changes',
  allFilesTask: null,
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
  models: FALLBACK_LIST,
  modelsByCwd: {},
  taskSettingsBusy: {},
  taskSettingsError: {},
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
    settings.defaultPermissionMode = normalizePermissionMode(settings.defaultPermissionMode)
    set({ app, settings, draft: { cwd: '', mode: settings.defaultPermissionMode, model: settings.defaultModel } })

    // 最小化与失焦时不持续播放装饰动画；重新显示时不用等下一片。
    const syncVisibility = () => {
      document.documentElement.classList.toggle('dc-inactive', document.hidden || !document.hasFocus())
      if (!document.hidden) flushTimelines()
    }
    document.addEventListener('visibilitychange', syncVisibility)
    window.addEventListener('focus', syncVisibility)
    window.addEventListener('blur', syncVisibility)
    syncVisibility()

    // ---- 事件接线 ----
    api.on('task:event', ({ taskId, msg }) => {
      const eventKey = pageEventKey(msg, get().tasks.find((t) => t.id === taskId)?.activeSessionId || taskId)
      if (eventKey && pageEventKeys.get(taskId)?.has(eventKey)) return
      historyEvents.get(taskId)?.push(msg)
      const b = builderFor(taskId)
      let changed = false
      if (msg?.type === 'deskcode_history_warning') {
        b.addNotice('warn', typeof msg.message === 'string' && msg.message.trim() ? msg.message : '本地聊天存档不完整，请检查存储空间后重试')
        changed = true
      } else if (msg?.type === 'deskcode_error') {
        b.addNotice('error', `任务异常中断：${msg.error}`)
        changed = true
      } else changed = b.apply(msg)
      if (changed && eventKey) {
        const keys = pageEventKeys.get(taskId) ?? new Set<string>()
        keys.add(eventKey)
        pageEventKeys.set(taskId, keys)
      }
      if (changed) scheduleFlush(taskId, msg.type === 'stream_event' && msg.event?.type === 'content_block_delta')
      if (msg?.type === 'result' || msg?.type === 'deskcode_error' || msg?.error) flushTimelines()
      if (msg?.type === 'system' && msg.subtype === 'status' && msg.status === 'compacting') {
        const last = b.items.findLast((x) => x.kind === 'compact')
        const before = get().context[taskId]
        if (last?.kind === 'compact' && last.before == null && before && before.sessionId === (get().tasks.find((t) => t.id === taskId)?.activeSessionId || taskId)) {
          b.items = b.items.map((x) => x.id === last.id ? { ...last, before: before.used } : x)
          scheduleFlush(taskId)
        }
      }
      if (msg?.type === 'system' && (msg.subtype === 'compact_boundary' || (msg.subtype === 'status' && msg.compact_result))) void get().loadContext(taskId)
    })
    api.on('task:context', ({ taskId, info }) => {
      const t = get().tasks.find((x) => x.id === taskId)
      if (info && t && info.sessionId !== (t.activeSessionId || t.id)) return
      contextVersions.set(taskId, ++contextSeq)
      set((s) => ({ context: { ...s.context, [taskId]: info }, contextFull: { ...s.contextFull, [taskId]: undefined } }))
      if (info) {
        const b = builders.get(taskId)
        const last = b?.items.findLast((x) => x.kind === 'compact')
        if (last?.kind === 'compact' && last.phase === 'done' && info.at >= (last.endTs ?? last.ts)) {
          b!.updateCompactUsage(info.used)
          scheduleFlush(taskId)
        }
      }
    })
    api.on('task:state', ({ taskId, state, pendingCount }) => {
      taskStateOrder.receiveState(taskId, state, pendingCount)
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
      if (removedNotifIds.has(n.id)) return
      set((s) => ({ notifs: [n, ...s.notifs.filter((x) => x.id !== n.id)] }))
      if (n.level === 'strong' && get().settings.notifySound) beep(true)
      void get().refreshNotifs()
    })
    api.on('notify:changed', () => void get().refreshNotifs())
    api.on('notify:open', ({ taskId, id }) => {
      if (id && removedNotifIds.has(id)) return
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
    let receivedServices = false
    api.on('services:changed', ({ services, bg }) => {
      receivedServices = true
      set({ services, bgTasks: bg })
    })
    api.on('connection:changed', ({ taskId, busy }) => {
      modelRequests.clear()
      set({ models: FALLBACK_LIST, modelsByCwd: {} })
      const task = get().tasks.find((t) => t.id === taskId)
      get().toast(`任务「${task?.title || '未命名'}」的本机连接配置已变化，${busy ? '当前执行不受打断，请完成后再发送' : '下次发送将保留历史并切换配置'}`)
      if (get().envOpen) void get().checkEnv()
    })
    api.on('app:focus', () => {
      if (get().envOpen) void get().checkEnv()
    })
    // 模型列表（换了 Key / 环境变量后由主进程推送）
    api.on('models:update', (m) => {
      const cwd = (m as ModelList & { cwd?: string }).cwd
      // 没有来源目录的推送不能作能力依据，更不能覆盖另一个项目。
      if (cwd === undefined) return
      modelRequests.set(cwd, ++modelRequestSeq)
      set((s) => ({ modelsByCwd: { ...s.modelsByCwd, [cwd]: m }, ...(modelCwd(s) === cwd ? { models: m, modelsLoading: false } : {}) }))
    })

    // ---- 初始数据 ----
    const [perms, , commands, svc] = await Promise.all([api.tasks.pending(), get().refreshNotifs(), api.tasks.commands(), api.services.list()])
    // 初始化还在等待其他数据时，服务可能已经启动或退出，不用旧快照覆盖新推送。
    set({ perms, commands, ...(!receivedServices && { services: svc.services, bgTasks: svc.bg }) })
    await Promise.all([get().refreshTasks(), get().refreshProjects()])
    void get().refreshOrganize()
    const proj = get().projects
    if (proj.length && !get().draft.cwd) set((s) => ({ draft: { ...s.draft, cwd: proj[0].path } }))
    set({ ready: true })
    void get().loadModels(get().draft.cwd)

    // 首次启动或环境不完整时打开向导
    void get()
      .checkEnv()
      .then((r) => {
        if (!get().settings.setupDone || !r.ready) set({ envOpen: true })
      })
  },

  async refreshTasks() {
    const request = taskStateOrder.beginList(get().tasks)
    const incoming = await api.tasks.list()
    set((s) => {
      const tasks = taskStateOrder.acceptList(request, incoming, s.tasks)
      if (!tasks) return s
      const context = { ...s.context }
      const contextFull = { ...s.contextFull }
      const historyPaging = { ...s.historyPaging }
      const oldTasks = new Map(s.tasks.map(task => [task.id, task]))
      for (const t of tasks) {
        const old = oldTasks.get(t.id)
        if (old && (old.activeSessionId || old.id) !== (t.activeSessionId || t.id)) {
          loaded.delete(t.id)
          pageCache.delete(t.id)
          pageEventKeys.delete(t.id)
          if (pageJobs.has(t.id)) { historyRequests.set(t.id, ++historySeq); pageJobs.delete(t.id) }
          // recover 的完整 reload 与列表刷新并行：不能使完整恢复请求失效。
          if (!historyPaging[t.id]?.full) historyPaging[t.id] = { ...EMPTY_PAGING }
        }
        if (old && ((old.activeSessionId || old.id) !== (t.activeSessionId || t.id) || old.model !== t.model)) {
          context[t.id] = undefined
          contextFull[t.id] = undefined
          contextVersions.set(t.id, ++contextSeq)
        }
      }
      const shared = tasks.map(t => {
        const normalized = { ...t, permissionMode: normalizePermissionMode(t.permissionMode) }
        const old = oldTasks.get(t.id)
        return old && sameTaskValue(old, normalized) ? old : normalized
      })
      return { tasks: shared.length === s.tasks.length && shared.every((task, index) => task === s.tasks[index]) ? s.tasks : shared, context, contextFull, historyPaging }
    })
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
    set((s) => ({ draft: { ...s.draft, cwd: r.path! } }))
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
    else if (s.draft.cwd === path) set((st) => ({ draft: { ...st.draft, cwd: st.projects[0]?.path ?? '' } }))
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
    const openSeq = ++openTaskSeq
    if (dirty.has(id)) flushTimelines()
    set((s) => ({ view: 'task', activeId: id, allFilesTask: s.activeId === id ? s.allFilesTask : null, findOpen: s.activeId === id ? s.findOpen : false, ...(s.preview && s.preview.taskId !== id ? { preview: null, previewFull: false } : {}) }))
    void api.ui.setActiveTask(id)
    const t = get().tasks.find((x) => x.id === id)
    if (!loaded.has(id) && !get().loadingHistory[id] && !get().historyPaging[id]?.ready) await get().loadHistoryPage(id)
    if (t?.unread) patchTask(id, { unread: false })
    // 最近正文先发布，再刷新附带信息；快速切过的任务不争用前台查询资源。
    setTimeout(() => {
      const current = get().tasks.find(task => task.id === id)
      if (openTaskSeq !== openSeq || get().activeId !== id || get().view !== 'task' || !current || (current.activeSessionId || id) !== (t?.activeSessionId || id)) return
      if (t?.cwd) void get().refreshGit(t.cwd)
      if (t?.cwd) void get().loadModels(t.cwd)
      void get().loadOutputs(id)
      void get().loadContext(id)
    }, 0)
  },

  async reloadHistory(id) {
    const seq = ++historySeq
    historyRequests.set(id, seq)
    pageJobs.delete(id)
    // 失败/截断回退会继续使用原 builder，其已应用的完整消息身份也必须保留。
    pageCache.delete(id)
    set((s) => ({ historyPaging: { ...s.historyPaging, [id]: { ...EMPTY_PAGING, full: true } } }))
    historyEvents.set(id, [])
    set((s) => ({ loadingHistory: { ...s.loadingHistory, [id]: true }, historyIssue: { ...s.historyIssue, [id]: undefined } }))
    try {
      const msgs = await api.tasks.history(id)
      if (historyRequests.get(id) !== seq) return
      if (!Array.isArray(msgs)) throw new Error('历史数据格式无效')
      const t = get().tasks.find((x) => x.id === id)
      const original = t?.sessions?.find((p) => p.kind === 'original')?.id || t?.id || id
      let b = new TimelineBuilder({ history: true, sessionId: original })
      const seen = new Set<string>()
      const warnings: string[] = []
      let session = original
      const pendingTools = new Set<string>()
      let group = '', groupUsers = 0
      const eventKey = pageEventKey
      for (const m of msgs) {
        if (m?.type === 'deskcode_history_warning') {
          const message = typeof m.message === 'string' && m.message.trim() ? m.message : '历史记录只恢复了一部分，请重试加载'
          warnings.push(message)
          b.addNotice('warn', message)
          continue
        }
        if (m?.type === 'desk_session') { session = m.sessionId || session; pendingTools.clear(); group = ''; groupUsers = 0 }
        else if (!m?.parent_tool_use_id && typeof m?.session_id === 'string') session = m.session_id
        const key = eventKey(m, session)
        if (key && seen.has(key)) continue
        if (m?.type === 'deskcode_error') b.addNotice('error', `任务异常中断：${m.error}`)
        else b.apply(m)
        const newUser = b.items.findLast((item) => item.kind === 'user' && !itemGroups.has(item))
        if (!group || (newUser && groupUsers > 0 && !pendingTools.size)) { group = JSON.stringify([session, newUser?.id ?? `context:${seen.size}`]); groupUsers = 0 }
        if (newUser) groupUsers++
        for (const item of b.items) if (!itemSessions.has(item)) { itemSessions.set(item, item.kind === 'session' ? item.sessionId : session); itemGroups.set(item, group) }
        if (!m?.parent_tool_use_id && Array.isArray(m?.message?.content)) for (const block of m.message.content) {
          if (m.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') pendingTools.add(block.id)
          if (m.type === 'user' && block?.type === 'tool_result') pendingTools.delete(block.tool_use_id)
        }
        if (m?.type === 'result') pendingTools.clear()
        if (key) seen.add(key)
      }
      b.setHistoryMode(false)
      for (const m of historyEvents.get(id) ?? []) {
        const key = eventKey(m, t?.activeSessionId || id)
        if (key && seen.has(key)) continue
        if (m?.type === 'deskcode_history_warning') {
          const message = typeof m.message === 'string' && m.message.trim() ? m.message : '本地聊天存档不完整，请检查存储空间后重试'
          if (!b.items.some((item) => item.kind === 'notice' && item.level === 'warn' && item.text === message)) b.addNotice('warn', message)
        } else if (m?.type === 'deskcode_error') b.addNotice('error', `任务异常中断：${m.error}`)
        else b.apply(m)
        if (key) seen.add(key)
      }
      const current = builders.get(id)
      const previous = current?.items ?? get().timelines[id] ?? []
      // 首次读盘前 builderFor 可能只接收过活动分支的实时消息，不能当成原分支内容。
      const previousOrigin = historyItemKeys.has(id) ? original : t?.activeSessionId || id
      const before = historyShape(previous, previousOrigin, historyItemKeys.get(id) ?? new Set())
      const after = historyShape(b.items, original)
      const missing = [...before.keys].some((key) => !after.keys.has(key)) || [...before.counts].some(([key, count]) => (after.counts.get(key) ?? 0) < count)
      if (missing) {
        // 不把截断回包或另一分支的片段拼进旧记录。原 builder 已接收加载期间的实时事件，
        // 保留其内部流式 / 工具索引，不能再次回放队列（会重复文本增量）。
        b = current ?? new TimelineBuilder({ sessionId: t?.activeSessionId || id })
        if (!current) b.items = previous
        warnings.push('本次历史记录不完整或消息数量回退，已保留内存中的历史及加载期间收到的新消息；未合并无法确认的会话分支，请重试加载。')
        for (const message of new Set(warnings)) {
          if (!b.items.some((item) => item.kind === 'notice' && item.level === 'warn' && item.text === message)) b.addNotice('warn', message)
        }
      }
      builders.set(id, b)
      if (warnings.length) loaded.delete(id)
      else loaded.add(id)
      if (!missing) {
        historyItemKeys.set(id, after.users)
        pageEventKeys.set(id, seen)
      }
      dirty.delete(id)
      // 同步发布，定位分隔线时不必等待批量刷新。
      set((s) => ({ timelines: { ...s.timelines, [id]: b.items }, historyIssue: { ...s.historyIssue, [id]: warnings.length ? { level: 'warn', message: [...new Set(warnings)].join('\n') } : undefined } }))
    } catch (error) {
      if (historyRequests.get(id) !== seq) return
      loaded.delete(id)
      const current = builders.get(id)
      // 读取失败不触碰现有构建器；把尚未批量刷新的实时内容也立即发布。
      dirty.delete(id)
      set((s) => ({
        ...(current ? { timelines: { ...s.timelines, [id]: current.items } } : {}),
        historyIssue: { ...s.historyIssue, [id]: { level: 'error', message: `历史记录加载失败：${errMsg(error)}。已有内容已保留，请重试加载。` } }
      }))
    } finally {
      if (historyRequests.get(id) === seq) {
        historyEvents.delete(id)
        set((s) => ({ loadingHistory: { ...s.loadingHistory, [id]: false } }))
      }
    }
  },

  async loadHistoryPage(id, request = {}) {
    // 老测试/旧宿主仅提供 history；完整读取仍保留原安全语义。
    if (typeof api.tasks.historyPage !== 'function') { await get().reloadHistory(id); return loaded.has(id) }
    const existingJob = pageJobs.get(id)
    if (existingJob && !request.refresh && !request.target) return existingJob.promise
    if (get().loadingHistory[id]) return false
    const previous = get().historyPaging[id] ?? EMPTY_PAGING
    if (request.before && previous.full) return false
    if (request.target?.id && hasHistoryTarget(get().timelines[id] ?? [], request.target.id)) return true
    const seq = ++historySeq
    historyRequests.set(id, seq)
    const sessionId = get().tasks.find((t) => t.id === id)?.activeSessionId || id
    const valid = () => {
      const task = get().tasks.find((t) => t.id === id)
      return historyRequests.get(id) === seq && !!task && (task.activeSessionId || id) === sessionId
    }
    const cacheKey = JSON.stringify(request)
    set((s) => ({ historyPaging: { ...s.historyPaging, [id]: { ...previous, full: false, loading: true } } }))
    const promise = (async () => {
      try {
        const cache = pageCache.get(id)
        const page = await ((!request.refresh && cache?.get(cacheKey)) || api.tasks.historyPage(id, request))
        if (!valid()) return false
        if (!page || !Array.isArray(page.messages) || !Array.isArray(page.users) || !Array.isArray(page.warnings) || typeof page.revision !== 'string' || typeof page.start !== 'number') throw new Error('历史分页数据格式无效')
        if (request.before && previous.revision && page.revision !== previous.revision) throw new Error('HISTORY_CURSOR_EXPIRED：历史游标已过期，请刷新近页')
        let pages = pageCache.get(id)
        if (!pages || (previous.revision && previous.revision !== page.revision)) { pages = new Map(); pageCache.set(id, pages) }
        const original = get().tasks.find((t) => t.id === id)?.sessions?.find((s) => s.kind === 'original')?.id || id
        const firstSession = (page.messages[0]?.type === 'desk_session' ? page.messages[0].sessionId : undefined) || page.messages.find((m) => typeof m?.session_id === 'string')?.session_id || original
        const pageBuilder = new TimelineBuilder({ history: true, sessionId: firstSession })
        const keys = new Set<string>()
        const streamingKeys = new Set<string>()
        let session = firstSession
        const warnings: string[] = []
        const pendingTools = new Set<string>()
        let group = '', groupUsers = 0
        const userKeys = new Set(page.users.map((u) => JSON.stringify([u.sessionId, u.id])))
        let sliceStart = performance.now()
        for (let i = 0; i < page.messages.length; i++) {
          const msg = page.messages[i]
          if (msg?.type === 'desk_session') { session = msg.sessionId || session; pendingTools.clear(); group = ''; groupUsers = 0 }
          else if (!msg?.parent_tool_use_id && typeof msg?.session_id === 'string') session = msg.session_id
          const key = pageEventKey(msg, session)
          if (key && keys.has(key)) continue
          const pageUser = msg?.type === 'user' && !msg.parent_tool_use_id && userKeys.has(JSON.stringify([session, msg.uuid]))
          if (!group || (pageUser && groupUsers > 0 && !pendingTools.size)) { group = JSON.stringify([session, pageUser ? msg.uuid : `context:${page.start}:${i}`]); groupUsers = 0 }
          if (pageUser) groupUsers++
          if (msg?.type === 'deskcode_history_warning') warnings.push(typeof msg.message === 'string' ? msg.message : '历史页只恢复了一部分，请重试加载')
          else if (msg?.type === 'deskcode_error') pageBuilder.addNotice('error', `任务异常中断：${msg.error}`)
          else pageBuilder.apply(msg)
          for (const item of pageBuilder.items) if (!itemSessions.has(item)) { itemSessions.set(item, item.kind === 'session' ? item.sessionId : session); itemGroups.set(item, group) }
          if (!msg?.parent_tool_use_id && Array.isArray(msg?.message?.content)) for (const block of msg.message.content) {
            if (msg.type === 'assistant' && block?.type === 'tool_use' && typeof block.id === 'string') pendingTools.add(block.id)
            if (msg.type === 'user' && block?.type === 'tool_result') pendingTools.delete(block.tool_use_id)
          }
          if (msg?.type === 'result') pendingTools.clear()
          if (key) keys.add(key)
          if (key && msg?.message?.id && builders.get(id)?.items.some((item) => (item.kind === 'text' || item.kind === 'thinking') && item.streaming && item.msgId === msg.message.id)) streamingKeys.add(key)
          // 按时间预算而不是只按条数让出；已切离的旧页降低优先级，不拖住新任务。
          if (((i + 1) % 80 === 0 || performance.now() - sliceStart >= 6) && i + 1 < page.messages.length) {
            await new Promise<void>((resolve) => setTimeout(resolve, get().activeId === id ? 0 : 16))
            if (!valid()) return false
            sliceStart = performance.now()
          }
        }
        for (const warning of page.warnings) warnings.push(typeof warning === 'string' ? warning : typeof warning?.message === 'string' ? warning.message : '历史页只恢复了一部分，请重试加载')
        pageBuilder.setHistoryMode(false)
        // 即使构建期间有新 delta 到达，原 builder 的索引和流式状态也不能被覆盖。
        const current = builders.get(id)
        const b = current ?? pageBuilder
        if (current) {
          // 只注册活动会话缺少的工具索引；不回放 stream_event/result/user，且不改 msgId/toolBlocks。
          for (const item of pageBuilder.items) if (itemSessions.get(item) === sessionId) current.registerHistoryTools([item])
        }
        const oldItems = current?.items ?? get().timelines[id] ?? []
        b.items = mergeHistoryPage(oldItems, pageBuilder.items, page.users, sessionId, firstSession)
        builders.set(id, b)
        const knownUsers = historyItemKeys.get(id) ?? new Set<string>()
        for (const key of historyShape(pageBuilder.items, firstSession).users) knownUsers.add(key)
        historyItemKeys.set(id, knownUsers)
        if (!warnings.length) {
          pages.set(cacheKey, page)
          const allKeys = pageEventKeys.get(id) ?? new Set<string>()
          for (const key of keys) if (!streamingKeys.has(key)) allKeys.add(key)
          pageEventKeys.set(id, allKeys)
        }
        dirty.delete(id)
        // target/refresh 可改变 revision，但不丢缓存中的已读条目；更旧游标只随最早页前移。
        const latest = get().historyPaging[id] ?? previous
        const earliest = !latest.ready || request.refresh || latest.revision !== page.revision || page.start <= latest.start
        set((s) => ({
          timelines: { ...s.timelines, [id]: b.items },
          historyPaging: { ...s.historyPaging, [id]: { ...latest, ready: !warnings.length || latest.ready, full: false, loading: true, revision: page.revision, users: page.users, ...(earliest ? { start: page.start, before: page.before, hasMore: page.hasMore } : {}), failed: warnings.length ? request : undefined } },
          historyIssue: { ...s.historyIssue, [id]: warnings.length ? { level: 'warn', message: [...new Set(warnings)].join('\n') } : undefined }
        }))
        return !warnings.length && page.targetFound !== false
      } catch (error) {
        if (!valid()) return false
        const b = builders.get(id)
        const message = errMsg(error)
        const expired = (error as { code?: string })?.code === 'HISTORY_CURSOR_EXPIRED' || /HISTORY_CURSOR_EXPIRED|历史分页快照已过期|历史游标已过期/.test(message)
        dirty.delete(id)
        set((s) => ({
          ...(b ? { timelines: { ...s.timelines, [id]: b.items } } : {}),
          historyPaging: { ...s.historyPaging, [id]: { ...(s.historyPaging[id] ?? previous), failed: expired ? { refresh: true } : request } },
          historyIssue: { ...s.historyIssue, [id]: { level: 'error', message: `历史页加载失败：${message}。已有内容已保留，请重试加载。` } }
        }))
        return false
      } finally {
        if (historyRequests.get(id) === seq) set((s) => ({ historyPaging: { ...s.historyPaging, [id]: { ...(s.historyPaging[id] ?? previous), loading: false } } }))
        if (pageJobs.get(id)?.seq === seq) pageJobs.delete(id)
      }
    })()
    pageJobs.set(id, { seq, promise })
    return promise
  },

  async retryHistory(id) {
    if (typeof api.tasks.historyPage !== 'function') return get().reloadHistory(id)
    const failed = get().historyPaging[id]?.failed
    const expired = get().historyIssue[id]?.message.includes('HISTORY_CURSOR_EXPIRED')
    await get().loadHistoryPage(id, expired || !failed || get().historyPaging[id]?.full ? { refresh: true } : { ...failed, ...(failed.before ? {} : { refresh: true }) })
  },

  historyWindow,

  async loadContext(id, full = false) {
    const version = ++contextSeq
    contextVersions.set(id, version)
    const sessionId = get().tasks.find((t) => t.id === id)?.activeSessionId || id
    if (full) set((s) => ({ contextBusy: { ...s.contextBusy, [id]: true }, contextError: { ...s.contextError, [id]: undefined } }))
    try {
      const info = await api.tasks.context(id, full)
      const current = get().tasks.find((t) => t.id === id)
      if (contextVersions.get(id) !== version || sessionId !== (current?.activeSessionId || id) || (info && info.sessionId !== sessionId)) return null
      set((s) => ({ ...(!full || info ? { context: { ...s.context, [id]: info } } : {}), ...(full ? { contextFull: { ...s.contextFull, [id]: info } } : {}) }))
      if (info) {
        const b = builders.get(id)
        const last = b?.items.findLast((x) => x.kind === 'compact')
        if (last?.kind === 'compact' && last.phase === 'done' && info.at >= (last.endTs ?? last.ts)) {
          b!.updateCompactUsage(info.used)
          scheduleFlush(id)
        }
      }
      return info
    } catch (error) {
      if (contextVersions.get(id) === version) set((s) => ({ contextError: { ...s.contextError, [id]: `未能读取上下文：${errMsg(error)}` } }))
      return null
    } finally {
      if (full) set((s) => ({ contextBusy: { ...s.contextBusy, [id]: false } }))
    }
  },

  async compactTask(id, focus) {
    let blocked = taskOperationBlock(id)
    if (blocked) return get().toast(blocked), false
    const expected = get().tasks.find((t) => t.id === id)!.activeSessionId || id
    try {
      await refreshOperationState(id)
      blocked = taskOperationBlock(id)
      if (blocked) return get().toast(blocked), false
      const t = get().tasks.find((x) => x.id === id)!
      if ((t.activeSessionId || id) !== expected) return get().toast('会话已改变，请重新确认压缩'), false
      set((s) => ({ taskOperation: { ...s.taskOperation, [id]: 'compact' } }))
      const b = builderFor(id)
      b.beginCompact('manual', get().context[id]?.used)
      scheduleFlush(id)
      const r = await api.tasks.compact(id, focus.trim())
      if (!r.ok) {
        b.finishCompact('error', undefined, r.error || '压缩失败')
        scheduleFlush(id)
        get().toast(r.error || '压缩失败，当前会话仍保留')
        return false
      }
      // ok 表示请求被接受，只有原生消息明确成功才展示“已压缩”。
      await Promise.all([get().refreshTasks(), get().loadContext(id), get().loadOutputs(id)])
      return true
    } catch (error) {
      const b = builders.get(id)
      if (b?.items.some((x) => x.kind === 'compact' && x.phase === 'running')) {
        b.finishCompact('error', undefined, errMsg(error))
        scheduleFlush(id)
      }
      get().toast(`未能压缩上下文：${errMsg(error)}`)
      return false
    } finally {
      set((s) => ({ taskOperation: { ...s.taskOperation, [id]: undefined } }))
    }
  },

  requestRecovery(id, kind) {
    const blocked = taskOperationBlock(id)
    if (blocked) return get().toast(blocked)
    const t = get().tasks.find((x) => x.id === id)!
    set({ recoverPrompt: { taskId: id, kind, sessionId: t.activeSessionId || t.id } })
  },

  async recoverTask(id, kind, expectedSessionId) {
    let blocked = taskOperationBlock(id)
    if (blocked) return get().toast(blocked), false
    let switched = false
    try {
      await refreshOperationState(id)
      blocked = taskOperationBlock(id)
      if (blocked) return get().toast(blocked), false
      const t = get().tasks.find((x) => x.id === id)!
      if ((t.activeSessionId || t.id) !== expectedSessionId) return get().toast('当前会话已改变，请重新打开确认窗口'), false
      set((s) => ({ taskOperation: { ...s.taskOperation, [id]: 'recover' } }))
      const r = await api.tasks.recover(id, kind, expectedSessionId)
      if (!r.ok) return get().toast(r.error || '未能切换会话，未自动重发任何消息'), false
      switched = true
      // 会话 id 要等列表刷新才知道，先使旧发送回执和旧快照失效。
      taskStateOrder.replaceSession(id)
      contextVersions.set(id, ++contextSeq)
      set((s) => ({ context: { ...s.context, [id]: null }, contextFull: { ...s.contextFull, [id]: null }, info: { ...s.info, [id]: { commands: [] } }, ...(s.preview?.taskId === id ? { preview: null, previewFull: false } : {}) }))
      await Promise.all([get().refreshTasks(), get().reloadHistory(id), get().loadOutputs(id)])
      await get().loadContext(id)
      if (get().activeId === id && get().view === 'task') {
        const current = get().tasks.find((x) => x.id === id)
        set({ sessionJump: { taskId: id, sessionId: current?.activeSessionId, seq: ++jumpSeq } })
      }
      get().toast(kind === 'fork' ? '已复制会话继续；没有重发消息' : '已切换到全新会话；没有重发消息')
      return true
    } catch (error) {
      get().toast(switched ? `会话已切换，但刷新失败：${errMsg(error)}。请重新打开任务查看；不要重复切换。` : `切换失败：${errMsg(error)}。未自动重发消息。`)
      return false
    } finally {
      set((s) => ({ taskOperation: { ...s.taskOperation, [id]: undefined }, ...(switched ? { recoverPrompt: null } : {}) }))
    }
  },

  async showSessions(id, sessionId) {
    try {
      await get().openTask(id)
      // 分页 loaded 不等于完整历史；会话查看始终走完整兼容入口。
      if (!get().loadingHistory[id]) await get().reloadHistory(id)
      if (get().activeId === id && get().view === 'task') set({ sessionJump: { taskId: id, sessionId, seq: ++jumpSeq } })
    } catch (error) {
      get().toast(`未能刷新历史会话：${errMsg(error)}`)
    }
  },

  openNew(cwd) {
    void api.ui.setActiveTask(null)
    // 目录沿用上次；权限模式 / 模型每次回到默认值，避免「完全放行」之类的高风险选择被带到下一个任务
    set((s) => ({ view: 'new', activeId: null, draft: { cwd: cwd ?? s.draft.cwd, mode: normalizePermissionMode(s.settings.defaultPermissionMode), model: s.settings.defaultModel } }))
  },

  setView(v) {
    if (v !== 'task') void api.ui.setActiveTask(null)
    set({ view: v })
  },

  async startTask(p) {
    if (!p.cwd) return get().toast('请先选择工作目录'), false
    if (!(await ensureTrusted(p.cwd))) return false
    const id = crypto.randomUUID()
    const mode = normalizePermissionMode(p.mode)
    // IPC 返回之前 SDK 已可能发出事件；预先登记构建器，但成功前不跳转或清空输入。
    const b = new TimelineBuilder()
    b.addUser(p.text, p.images.map((i) => i.preview ?? `data:${i.mediaType};base64,${i.data}`), p.files)
    const firstUser = b.items[b.items.length - 1]
    builders.set(id, b)
    let r: Awaited<ReturnType<typeof api.tasks.create>>
    const stateRevision = taskStateOrder.beginCreate(id)
    try {
      r = await api.tasks.create({ id, cwd: p.cwd, text: p.text, images: p.images.map(({ mediaType, data, name }) => ({ mediaType, data, name })), files: p.files, permissionMode: mode, model: p.model, effort: p.effort || '', setup: p.setup })
    } catch (error) {
      builders.delete(id)
      get().toast(`未能创建任务：${errMsg(error)}`)
      return false
    }
    if (!r.ok) {
      builders.delete(id)
      get().toast(r.error === 'UNTRUSTED' ? '该目录尚未被信任' : r.error)
      return false
    }
    if (r.messageId) b.items = b.items.map(item => item === firstUser ? { ...firstUser, id: r.messageId! } : item)
    loaded.add(id)
    scheduleFlush(id)
    const item = { ...r.task, permissionMode: normalizePermissionMode(r.task.permissionMode) }
    set((s) => ({ tasks: [taskStateOrder.acceptCreate(stateRevision, item, s.tasks.find((t) => t.id === id)), ...s.tasks.filter((t) => t.id !== id)], view: 'task', activeId: id, allFilesTask: null }))
    void api.ui.setActiveTask(id)
    void get().refreshGit(item.cwd)
    if (r.warning) {
      b.addNotice('warn', r.warning)
      scheduleFlush(id)
      get().toast(r.warning)
    }
    void get().refreshTasks()
    void get().refreshProjects()
    return true
  },

  async sendMessage(text, images, files = []) {
    const id = get().activeId
    if (!id) return false
    if (get().taskSettingsBusy[id]) return get().toast('正在保存本任务设置，请稍候再发送'), false
    if (get().taskOperation[id] || get().loadingHistory[id] || get().timelines[id]?.some((x) => x.kind === 'compact' && x.phase === 'running')) return get().toast('正在处理会话，请等待结束后再发送；草稿已保留'), false
    const t = get().tasks.find((x) => x.id === id)
    if (!t) return false
    const expectedSession = taskStateOrder.captureSession(t)
    // 按实际会运行的文件夹检查信任：原文件夹删了、任务移进了项目时，会改在项目文件夹里继续
    const dir = await api.tasks.runDir(id).catch(() => t.cwd)
    if (dir && !(await ensureTrusted(dir))) return false
    const beforeSend = get().tasks.find((x) => x.id === id)
    if (!beforeSend || !taskStateOrder.sameSession(expectedSession, beforeSend)) return get().toast('会话已改变，请重新确认发送；草稿已保留'), false
    const stateRequest = taskStateOrder.beginSend(beforeSend)
    const b = builderFor(id)
    const insertionAt = b.items.length
    let r: Awaited<ReturnType<typeof api.tasks.send>>
    try {
      r = await api.tasks.send(id, text, images.map(({ mediaType, data, name }) => ({ mediaType, data, name })), files)
    } catch (error) {
      get().toast(`未能发送消息：${errMsg(error)}`)
      return false
    }
    if (!r.ok) return get().toast(r.error === 'UNTRUSTED' ? '该目录尚未被信任' : (r.error ?? '发送失败')), false
    // 发送回执与新消息同一次渲染，不等下一次流式刷新，也不靠最后一条消息判断。
    // 仅提交这个任务的待刷新内容；切换任务、会话或重载历史后，旧回执不能抢走阅读位置。
    const current = get().tasks.find((x) => x.id === id)
    if (!current || builders.get(id) !== b || !taskStateOrder.sameSession(stateRequest, current)) return true
    const preceding = b.items
    if (!r.messageId || !preceding.some(item => item.kind === 'user' && item.id === r.messageId)) {
      b.addUser(text, images.map((i) => i.preview ?? `data:${i.mediaType};base64,${i.data}`), files, Date.now(), r.messageId)
      // 真实 SDK 在 IPC 回包前可能已开始输出，用户消息仍须排在该轮输出之前。
      b.items = [...preceding.slice(0, insertionAt), b.items[b.items.length - 1], ...preceding.slice(insertionAt)]
    }
    dirty.delete(id)
    set((s) => {
      const follow = s.view === 'task' && s.activeId === id
      return {
        timelines: { ...s.timelines, [id]: b.items },
        tasks: s.tasks.map((x) => x.id === id ? taskStateOrder.acceptSend(stateRequest, x) : x),
        followSendSeq: s.followSendSeq + (follow ? 1 : 0),
        jump: follow && s.jump?.taskId === id ? null : s.jump,
        sessionJump: follow && s.sessionJump?.taskId === id ? null : s.sessionJump
      }
    })
    return true
  },

  async loadModels(cwd, force) {
    const key = cwd || ''
    const seq = ++modelRequestSeq
    modelRequests.set(key, seq)
    if (modelCwd(get()) === key) set({ modelsLoading: true, models: get().modelsByCwd[key] ?? FALLBACK_LIST })
    try {
      const m = await api.models.list(cwd || undefined, force)
      if (modelRequests.get(key) !== seq) return
      // 失败不能沿用旧能力：环境或项目配置可能已经改变。
      set((s) => ({ modelsByCwd: { ...s.modelsByCwd, [key]: m }, ...(modelCwd(s) === key ? { models: m } : {}) }))
    } catch (error) {
      if (modelRequests.get(key) !== seq) return
      const m = { ...FALLBACK_LIST, error: errMsg(error) }
      set((s) => ({ modelsByCwd: { ...s.modelsByCwd, [key]: m }, ...(modelCwd(s) === key ? { models: m } : {}) }))
    } finally {
      if (modelRequests.get(key) === seq && modelCwd(get()) === key) set({ modelsLoading: false })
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
    if (respondingPerms.has(requestId)) return
    respondingPerms.add(requestId)
    try {
      // 主进程成功后还会广播 perm:resolved。请求出错时不要先藏起卡片。
      if (await api.perm.respond(requestId, d)) set((s) => ({ perms: s.perms.filter((x) => x.requestId !== requestId) }))
      else get().toast('这次确认未生效。请查看当前待处理项。')
    } catch {
      get().toast('未能提交这次确认，请重试。')
    } finally {
      respondingPerms.delete(requestId)
    }
  },

  async setMode(mode) {
    const id = get().activeId
    if (!id) return
    try {
      await api.tasks.setMode(id, normalizePermissionMode(mode))
      // 权限由主进程决定，以实际保存的模式为准，避免界面先显示已受保护。
      await get().refreshTasks()
    } catch (err) {
      get().toast(err instanceof Error ? `未能切换权限：${err.message}` : '未能切换权限，请重试。')
      await get().refreshTasks().catch(() => {})
    }
  },

  async setModel(model, taskId) {
    const id = taskId ?? get().activeId
    if (!id || get().taskSettingsBusy[id]) return
    const previous = get().tasks.find((t) => t.id === id)?.effort
    set((s) => ({ taskSettingsBusy: { ...s.taskSettingsBusy, [id]: true }, taskSettingsError: { ...s.taskSettingsError, [id]: undefined } }))
    try {
      await api.tasks.setModel(id, model)
      await get().refreshTasks()
      if (previous && !get().tasks.find((t) => t.id === id)?.effort) get().toast('新模型未确认支持原推理强度，本任务已恢复默认')
    } catch (error) {
      const message = `未能切换本任务模型：${errMsg(error)}`
      set((s) => ({ taskSettingsError: { ...s.taskSettingsError, [id]: message } }))
      get().toast(message)
    } finally {
      set((s) => ({ taskSettingsBusy: { ...s.taskSettingsBusy, [id]: false } }))
    }
  },

  async setEffort(effort, taskId) {
    const id = taskId ?? get().activeId
    if (!id || get().taskSettingsBusy[id]) return
    set((s) => ({ taskSettingsBusy: { ...s.taskSettingsBusy, [id]: true }, taskSettingsError: { ...s.taskSettingsError, [id]: undefined } }))
    try {
      const result = await api.tasks.setEffort(id, effort)
      if (!result.ok) throw new Error(result.error || '保存失败，请重试')
      patchTask(id, { effort: result.effort ?? effort })
      await get().refreshTasks()
    } catch (error) {
      const message = `未能保存本任务推理强度：${errMsg(error)}`
      set((s) => ({ taskSettingsError: { ...s.taskSettingsError, [id]: message } }))
      get().toast(message)
    } finally {
      set((s) => ({ taskSettingsBusy: { ...s.taskSettingsBusy, [id]: false } }))
    }
  },

  async saveSettings(p) {
    const settings = await api.settings.set(p)
    set({ settings: { ...settings, defaultPermissionMode: normalizePermissionMode(settings.defaultPermissionMode) } })
    if (['connectionMode', 'proxy', 'apiBaseUrl', 'extraEnv', 'claudePath', 'apiKeyPlain', 'apiKeyKind'].some((key) => key in p)) {
      modelRequests.clear()
      set({ models: FALLBACK_LIST, modelsByCwd: {} })
      void get().loadModels(modelCwd(get()), true)
    }
  },

  async checkEnv() {
    set({ envBusy: true })
    try {
      const env = await api.env.check(modelCwd(get()))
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
      let env = await api.env.check(modelCwd(get()))
      set({ env })
      const need = (id: string) => env.items.find((i) => i.id === id && (i.status === 'missing' || i.status === 'error'))
      if (need('claude')) {
        log('未检测到 Claude Code，开始自动安装…')
        const ok = await api.env.installClaude()
        log(ok ? 'Claude Code 安装完成' : 'Claude Code 安装失败，请查看上方日志，或点击「在终端中安装」')
        env = await api.env.check(modelCwd(get()))
        set({ env })
      }
      const gitItem = env.items.find((i) => i.id === 'git')
      if (gitItem && (gitItem.status === 'missing' || gitItem.status === 'warn') && gitItem.fixable) {
        log('开始安装 Git…')
        const ok = await api.env.installGit()
        log(ok ? 'Git 安装完成' : 'Git 安装未完成')
        env = await api.env.check(modelCwd(get()))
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
    // 换了项目：工作文件夹、记忆方式的临时选择作废（回到新项目里设好的默认）
    const current = get().draft
    const changedCwd = p.cwd !== undefined && p.cwd !== current.cwd
    const changedModel = p.model !== undefined && p.model !== current.model
    let effort = p.effort ?? current.effort ?? ''
    if (effort && (changedCwd || changedModel)) {
      const list = get().modelsByCwd[p.cwd ?? current.cwd]
      if (list?.source !== 'cli' || !effortLevelsFor(effortModelFor(p.model ?? current.model, list.models)).includes(effort)) {
        effort = ''
        get().toast('新项目或模型未确认支持原推理强度，已恢复默认')
      }
    }
    set((s) => ({ draft: { ...s.draft, ...(changedCwd ? { dir: undefined, memory: undefined } : {}), ...p, ...(p.mode !== undefined ? { mode: normalizePermissionMode(p.mode) } : {}), effort } }))
    if (changedCwd) void get().loadModels(p.cwd)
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

  async refreshNotifs() {
    const seq = ++notifRefreshSeq
    try {
      const notifs = await api.notify.list()
      if (seq === notifRefreshSeq) set({ notifs: notifs.filter((n) => !removedNotifIds.has(n.id)).sort((a, b) => b.ts - a.ts) })
    } catch (e) {
      console.warn('[notify] 刷新失败', e)
    }
  },

  removeNotif(id) {
    if (removedNotifIds.has(id)) return Promise.resolve(true)
    const pending = removingNotifs.get(id)
    if (pending) return pending
    const request = (async () => {
      try {
        if (!await api.notify.remove(id)) return false
        removedNotifIds.add(id)
        set((s) => ({ notifs: s.notifs.filter((n) => n.id !== id) }))
        return true
      } catch {
        return false
      }
    })()
    removingNotifs.set(id, request)
    void request.then(() => removingNotifs.delete(id))
    return request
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
    const seq = ++jumpSeq
    set({ paletteOpen: false })
    if (!get().tasks.some((x) => x.id === t.taskId)) await get().refreshTasks()
    if (!get().tasks.some((x) => x.id === t.taskId)) return get().toast('这个会话已无法打开（可能已被删除）')
    await get().openTask(t.taskId)
    if (seq !== jumpSeq || get().activeId !== t.taskId || get().view !== 'task') return
    if (t.kind !== 'task' && (!t.id || !hasHistoryTarget(get().timelines[t.taskId] ?? [], t.id))) {
      const found = await get().loadHistoryPage(t.taskId, { target: { id: t.id, kind: t.kind, q: t.q } })
      if (seq !== jumpSeq || get().activeId !== t.taskId || get().view !== 'task') return
      if (!found) return get().toast('未能载入目标消息；已有历史已保留，请重试')
    }
    set({ jump: { ...t, seq } })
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
function modelCwd(s: State): string {
  return s.view === 'task' ? s.tasks.find((t) => t.id === s.activeId)?.cwd ?? '' : s.draft.cwd
}
export const selectModelsFor = (s: State, cwd: string): ModelList => s.modelsByCwd[cwd] ?? FALLBACK_LIST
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
