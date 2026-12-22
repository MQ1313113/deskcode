import { app, safeStorage } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { DEFAULT_PREFS, DEFAULT_SETTINGS, type AppNotification, type OrganizeBatch, type OutputFile, type ProjectPrefs, type Settings, type TaskMeta } from '@shared/types'
import { normalize } from '@shared/files'
import { normalizePermissionMode } from '@shared/permissions'
import { replaceDeliveryRecords } from '@shared/delivery-records'

function dataDir(): string {
  const dir = join(app.getPath('userData'), 'data')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 带防抖的原子 JSON 文件存储 */
class JsonFile<T> {
  private timer: NodeJS.Timeout | null = null
  data: T
  constructor(
    private name: string,
    defaults: T,
    migrate?: (raw: T) => T
  ) {
    this.data = defaults
    const file = this.path()
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        const loaded = migrate ? migrate(raw as T) : raw
        this.data = Array.isArray(defaults) ? (loaded as T) : ({ ...defaults, ...loaded } as T)
        if (loaded !== raw) this.save()
      }
    } catch (e) {
      console.error('[store] 读取失败', name, e)
    }
  }
  path() {
    return join(dataDir(), this.name)
  }
  save(immediate = false) {
    if (this.timer) clearTimeout(this.timer)
    const write = () => {
      this.timer = null
      try {
        const tmp = this.path() + '.tmp'
        writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
        renameSync(tmp, this.path())
      } catch (e) {
        console.error('[store] 写入失败', this.name, e)
      }
    }
    if (immediate) write()
    else this.timer = setTimeout(write, 300)
  }
  /** 先写盘、再替换内存；失败时保留原数据及尚未执行的保存。 */
  replaceAndSave(data: T): boolean {
    try {
      const file = this.path()
      writeFileSync(file + '.tmp', JSON.stringify(data, null, 2), 'utf8')
      renameSync(file + '.tmp', file)
    } catch (e) {
      console.error('[store] 写入失败', this.name, e)
      return false
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.data = data
    return true
  }
}

let settingsFile: JsonFile<Settings>
let tasksFile: JsonFile<Record<string, TaskMeta>>
let normalizedTasks: Record<string, TaskMeta> | undefined
export interface MyProject {
  path: string
  addedAt: number
  /** 是否由 DeskCode 新建的文件夹 */
  created?: boolean
}
interface ProjectsData {
  recent: { path: string; lastUsed: number }[]
  trusted: string[]
  /** 用户新建 / 添加的项目 */
  mine: MyProject[]
  /** 从列表中移除的项目 */
  hidden: string[]
  /** 自定义显示名称 */
  names: Record<string, string>
  /** 上次新建项目的存放位置 */
  lastParent: string
  /** 项目文件夹的磁盘身份（设备号:文件编号:创建时间），用来认出在访达 / 资源管理器里被改名的文件夹 */
  ids: Record<string, string>
  /** 认出的文件夹改名（按时间先后）：at 之前在 from 里开始的会话都归到 to */
  moved: FolderMove[]
  /** 置顶的项目 */
  pinned: string[]
  /** 用户拖动排出的项目顺序 */
  order: string[]
  /** 每个项目新建任务时的默认设置（只记改过的项） */
  prefs: Record<string, Partial<ProjectPrefs>>
}
export interface FolderMove {
  from: string
  to: string
  at: number
}
let projectsFile: JsonFile<ProjectsData>
let notifFile: JsonFile<AppNotification[]>
let organizeFile: JsonFile<{ batches: OrganizeBatch[]; dismissed: string }>
let outputsFile: JsonFile<Record<string, OutputFile[]>>

/** 在合并默认值之前识别旧配置；切换模式永不删除已保存的凭据。 */
function migrateConnectionMode(raw: Settings): Settings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  if (raw.connectionMode === 'follow' || raw.connectionMode === 'custom') return raw
  const hasCustom = [raw.apiBaseUrl, raw.apiKeyEnc, raw.extraEnv].some((value) => typeof value === 'string' && !!value.trim())
  return { ...raw, connectionMode: hasCustom ? 'custom' : 'follow' }
}

export function initStore() {
  settingsFile = new JsonFile<Settings>('settings.json', { ...DEFAULT_SETTINGS }, migrateConnectionMode)
  tasksFile = new JsonFile<Record<string, TaskMeta>>('tasks.json', {})
  normalizeStoredPermissions()
  projectsFile = new JsonFile<ProjectsData>('projects.json', { recent: [], trusted: [], mine: [], hidden: [], names: {}, lastParent: '', ids: {}, moved: [], pinned: [], order: [], prefs: {} })
  notifFile = new JsonFile<AppNotification[]>('notifications.json', [])
  organizeFile = new JsonFile<{ batches: OrganizeBatch[]; dismissed: string }>('organize.json', { batches: [], dismissed: '' })
  outputsFile = new JsonFile<Record<string, OutputFile[]>>('outputs.json', {})
}

/** 只迁移权限字段，不扫描工作目录，也不触碰历史、通知、模型或其它任务元数据。 */
function normalizeSettingsPermission() {
  const mode = normalizePermissionMode(settingsFile.data.defaultPermissionMode)
  if (settingsFile.data.defaultPermissionMode !== mode) {
    settingsFile.data.defaultPermissionMode = mode
    settingsFile.save()
  }
}
function normalizeTaskPermission(meta: TaskMeta | undefined): boolean {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false
  const permissionMode = normalizePermissionMode(meta.permissionMode)
  if (meta.permissionMode === permissionMode) return false
  meta.permissionMode = permissionMode
  return true
}
function normalizeStoredPermissions() {
  normalizeSettingsPermission()
  let changed = false
  for (const meta of Object.values(tasksFile.data)) if (normalizeTaskPermission(meta)) changed = true
  normalizedTasks = tasksFile.data
  if (changed) tasksFile.save()
}

export function flushStore() {
  if (settingsFile && tasksFile) normalizeStoredPermissions()
  settingsFile?.save(true)
  tasksFile?.save(true)
  projectsFile?.save(true)
  notifFile?.save(true)
  organizeFile?.save(true)
  outputsFile?.save(true)
}

// ---------- 设置 ----------
export const getSettings = (): Settings => {
  normalizeSettingsPermission()
  return settingsFile.data
}
export function patchSettings(p: Partial<Settings>): Settings {
  settingsFile.data = { ...settingsFile.data, ...p }
  settingsFile.data.defaultPermissionMode = normalizePermissionMode(settingsFile.data.defaultPermissionMode)
  settingsFile.save()
  return settingsFile.data
}

export function encryptSecret(plain: string): string {
  if (!plain) return ''
  try {
    if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(plain).toString('base64')
  } catch {
    /* ignore */
  }
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64')
}
export function decryptSecret(stored: string): string {
  if (!stored) return ''
  try {
    if (stored.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'))
    if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString('utf8')
  } catch {
    /* ignore */
  }
  return ''
}

// ---------- 任务元数据 ----------
export const allTaskMeta = () => {
  // JsonFile 当前仅初始化时加载；数据对象整体替换/将来重载时再执行整批迁移。
  if (normalizedTasks !== tasksFile.data) normalizeStoredPermissions()
  return tasksFile.data
}
export const getTaskMeta = (id: string) => {
  const meta = allTaskMeta()[id]
  if (normalizeTaskPermission(meta)) tasksFile.save()
  return meta
}
export function upsertTaskMeta(id: string, p: Partial<TaskMeta>): TaskMeta {
  const prev = tasksFile.data[id]
  const base: TaskMeta = { id, cwd: '', title: '', pinned: false, archived: false, createdAt: Date.now(), updatedAt: Date.now(), permissionMode: 'default', model: '', source: 'terminal', unread: false }
  const next: TaskMeta = Object.assign(base, prev, p)
  next.permissionMode = normalizePermissionMode(next.permissionMode)
  tasksFile.data[id] = next
  tasksFile.save()
  return next
}
/** 切换会话不能依赖防抖写盘，避免立即退出后重新绑定到旧会话。 */
export function commitTaskSession(task: TaskMeta): boolean {
  const data = { ...allTaskMeta(), [task.id]: { ...task, permissionMode: normalizePermissionMode(task.permissionMode) } }
  if (!tasksFile.replaceAndSave(data)) return false
  normalizedTasks = data
  return true
}
export function deleteTaskMeta(id: string) {
  delete tasksFile.data[id]
  tasksFile.save()
  if (outputsFile.data[id]) {
    delete outputsFile.data[id]
    outputsFile.save()
  }
}

// ---------- 产出文件 ----------
export const getOutputs = (taskId: string): OutputFile[] => outputsFile.data[taskId] ?? []
/** 记录产出文件；同一路径 10 秒内重复出现只保留一条（同一轮里写入后又被扫描到） */
export function addOutputs(taskId: string, files: OutputFile[]): OutputFile[] {
  if (!files.length) return getOutputs(taskId)
  const list = [...getOutputs(taskId)]
  for (const f of files) {
    const dup = list.findIndex((x) => x.src !== 'deliver' && f.src !== 'deliver' && x.path === f.path && Math.abs(x.ts - f.ts) < 10_000)
    if (dup >= 0) {
      // 过程预览和写入彼此去重，不能覆盖明确交付。
      const rank = { deliver: 4, show: 3, write: 2, scan: 1 } as const
      if (rank[f.src] > rank[list[dup].src]) list[dup] = { ...list[dup], src: f.src }
    } else list.push(f)
  }
  list.sort((a, b) => a.ts - b.ts)
  outputsFile.data[taskId] = list.slice(-300)
  const keys = Object.keys(outputsFile.data)
  if (keys.length > 400) {
    const last = (k: string) => outputsFile.data[k].at(-1)?.ts ?? 0
    for (const k of keys.sort((a, b) => last(a) - last(b)).slice(0, keys.length - 400)) delete outputsFile.data[k]
  }
  outputsFile.save()
  return outputsFile.data[taskId]
}

/** 明确清单按输入身份整体替换；空清单也持久化，不恢复旧交付。 */
export function setDeliveryOutputs(taskId: string, paths: string[], turnId: string, toolUseId?: string): OutputFile[] {
  outputsFile.data[taskId] = replaceDeliveryRecords(getOutputs(taskId), paths, turnId, toolUseId, Date.now())
  outputsFile.save()
  return outputsFile.data[taskId]
}

// ---------- 项目 / 工作区信任 ----------
export function recentProjects() {
  return projectsFile.data.recent
}
export function touchProject(path: string) {
  const list = projectsFile.data.recent.filter((p) => p.path !== path)
  list.unshift({ path, lastUsed: Date.now() })
  projectsFile.data.recent = list.slice(0, 40)
  // 在被移除的项目里又开始了任务：视为重新添加
  projectsFile.data.hidden = projectsFile.data.hidden.filter((p) => p !== path)
  projectsFile.save()
}
export const myProjects = (): MyProject[] => projectsFile.data.mine
export const hiddenProjects = (): string[] => projectsFile.data.hidden
export const projectNames = (): Record<string, string> => projectsFile.data.names
export const lastProjectParent = (): string => projectsFile.data.lastParent
export function setLastProjectParent(p: string) {
  projectsFile.data.lastParent = p
  projectsFile.save()
}
/** 新建 / 添加项目；返回该目录原本是否已在列表中 */
export function addProject(path: string, opts: { created?: boolean; name?: string } = {}): boolean {
  const d = projectsFile.data
  const wasHidden = d.hidden.includes(path)
  const already = d.mine.some((p) => p.path === path) && !wasHidden
  // 移除项目时，它子文件夹里任务所在的文件夹也一起隐藏了：重新添加时一并恢复（单独添加过的子项目保持原样）
  const under = (p: string) => p.length > path.length && (p.startsWith(path + '/') || p.startsWith(path + '\\'))
  d.hidden = d.hidden.filter((p) => p !== path && !(wasHidden && under(p) && !d.mine.some((m) => m.path === p)))
  const mine = d.mine.find((p) => p.path === path)
  if (!mine) d.mine.unshift({ path, addedAt: Date.now(), ...(opts.created ? { created: true } : {}) })
  else if (opts.created) Object.assign(mine, { created: true, addedAt: Date.now() }) // 原文件夹被删后又在同一位置新建
  // 新建 / 新添加的项目排在最前面（不在手动顺序里的项目排最前）
  if (!already) d.order = d.order.filter((p) => p !== path)
  if (opts.name !== undefined) setName(path, opts.name)
  d.recent = [{ path, lastUsed: Date.now() }, ...d.recent.filter((p) => p.path !== path)].slice(0, 40)
  projectsFile.save()
  return already
}
/** DeskCode 新建的项目文件夹：返回创建完成的时间（CLAUDE.md / git init 都在这之前写好），其他返回 0 */
export function projectCreatedAt(path: string): number {
  const p = projectsFile.data.mine.find((x) => x.path === path)
  return p?.created ? p.addedAt : 0
}
/** 从列表中移除：只记下不再显示，不动磁盘上的文件和会话记录 */
export function removeProject(path: string) {
  const d = projectsFile.data
  d.mine = d.mine.filter((p) => p.path !== path)
  d.recent = d.recent.filter((p) => p.path !== path)
  d.pinned = d.pinned.filter((p) => p !== path)
  d.order = d.order.filter((p) => p !== path)
  if (!d.hidden.includes(path)) d.hidden.push(path)
  projectsFile.save()
}
/** 子文件夹里的任务归到上级项目：移除上级项目时，这些子文件夹也一起不再显示 */
export function hideFolders(paths: string[]) {
  const d = projectsFile.data
  let changed = false
  for (const p of paths) {
    if (d.hidden.includes(p)) continue
    d.hidden.push(p)
    changed = true
  }
  if (changed) projectsFile.save()
}
export const pinnedProjects = (): string[] => projectsFile.data.pinned
export const projectOrder = (): string[] => projectsFile.data.order
export function setProjectPinned(path: string, on: boolean) {
  const d = projectsFile.data
  d.pinned = d.pinned.filter((p) => p !== path)
  if (on) d.pinned.push(path)
  projectsFile.save()
}
export function setProjectOrder(list: string[]) {
  projectsFile.data.order = [...new Set(list)].slice(0, 500)
  projectsFile.save()
}
// ---------- 项目里新建任务的默认设置 ----------
export const allProjectPrefs = (): Record<string, ProjectPrefs> => {
  const out: Record<string, ProjectPrefs> = {}
  for (const [k, v] of Object.entries(projectsFile.data.prefs ?? {})) out[k] = { ...DEFAULT_PREFS, ...v }
  return out
}
export const projectPrefs = (path: string): ProjectPrefs => ({ ...DEFAULT_PREFS, ...(projectsFile.data.prefs?.[path] ?? {}) })
export function setProjectPrefs(path: string, p: Partial<ProjectPrefs>): ProjectPrefs {
  const d = projectsFile.data
  d.prefs = { ...(d.prefs ?? {}), [path]: { ...(d.prefs?.[path] ?? {}), ...p } }
  projectsFile.save()
  return projectPrefs(path)
}
// ---------- 一键整理的记录 ----------
export const organizeBatches = (): OrganizeBatch[] => organizeFile.data.batches
export const organizeDismissed = (): string => organizeFile.data.dismissed
export function setOrganizeDismissed(sig: string) {
  organizeFile.data.dismissed = sig
  organizeFile.save()
}
export function addOrganizeBatch(b: OrganizeBatch) {
  organizeFile.data.batches = [b, ...organizeFile.data.batches].slice(0, 20)
  organizeFile.save(true)
}
export function markOrganizeUndone(id: string) {
  const b = organizeFile.data.batches.find((x) => x.id === id)
  if (b) b.undone = Date.now()
  organizeFile.save(true)
}
function setName(path: string, name: string) {
  const n = name.trim()
  if (n) projectsFile.data.names[path] = n
  else delete projectsFile.data.names[path]
}
/** 只改 DeskCode 里的显示名称；空 = 恢复为文件夹名 */
export function renameProject(path: string, name: string) {
  setName(path, name)
  projectsFile.save()
}
export function isTrustedByApp(path: string): boolean {
  return projectsFile.data.trusted.includes(path)
}
export function trustPath(path: string) {
  if (!projectsFile.data.trusted.includes(path)) {
    projectsFile.data.trusted.push(path)
    projectsFile.save()
  }
}

// ---------- 文件夹改名 ----------
export const folderIds = (): Record<string, string> => projectsFile.data.ids
export const folderMoves = (): FolderMove[] => projectsFile.data.moved
export function setFolderId(path: string, id: string) {
  const ids = projectsFile.data.ids
  if (ids[path] === id) return
  delete ids[path]
  ids[path] = id
  const keys = Object.keys(ids)
  if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete ids[k]
  projectsFile.save()
}
const attachKey = (p: string) => {
  const n = normalize(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' || /^[A-Za-z]:/.test(n) ? n.toLowerCase() : n
}
/**
 * 文件夹 from 被改名为 to：把 DeskCode 自己记的项目数据一起迁过去。
 * map：from（含子文件夹）下的路径换成 to 下对应的路径；不在 from 下的返回 null。
 */
export function applyFolderMove(from: string, to: string, map: (p: string) => string | null, keepTrust: boolean) {
  const d = projectsFile.data
  const m = (p: string) => map(p) ?? p
  const uniq = <T>(list: T[], key: (x: T) => string) => {
    const seen = new Set<string>()
    return list.filter((x) => (seen.has(key(x)) ? false : (seen.add(key(x)), true)))
  }
  d.mine = uniq(d.mine.map((p) => ({ ...p, path: m(p.path) })), (p) => p.path)
  d.recent = uniq(d.recent.map((p) => ({ ...p, path: m(p.path) })), (p) => p.path)
  d.trusted = [...new Set(d.trusted.map(m))]
  if (keepTrust && !d.trusted.includes(to)) d.trusted.push(to)
  d.hidden = [...new Set(d.hidden.map(m))]
  d.pinned = [...new Set(d.pinned.map(m))]
  d.order = [...new Set(d.order.map(m))]
  const names: Record<string, string> = {}
  for (const [k, v] of Object.entries(d.names)) {
    const n = map(k)
    // 项目名称和文件夹名称各管各的：自定义过名称的项目保留名称，没自定义过的跟着显示新文件夹名
    names[n ?? k] = v
  }
  d.names = names
  const prefs: Record<string, Partial<ProjectPrefs>> = {}
  for (const [k, v] of Object.entries(d.prefs ?? {})) prefs[m(k)] = v
  d.prefs = prefs
  if (d.lastParent) d.lastParent = m(d.lastParent)
  const ids: Record<string, string> = {}
  for (const [k, v] of Object.entries(d.ids)) ids[m(k)] = v
  d.ids = ids
  d.moved = [...d.moved, { from, to, at: Date.now() }].slice(-200)
  projectsFile.save(true)

  for (const meta of Object.values(tasksFile.data)) {
    if (meta.cwd) meta.cwd = m(meta.cwd)
    if (meta.project) meta.project = m(meta.project)
    if (meta.dirOf) meta.dirOf = m(meta.dirOf)
    if (meta.workDirFrom) meta.workDirFrom = m(meta.workDirFrom)
    if (meta.attached?.length) meta.attached = meta.attached.map((k) => {
      const dir = k.endsWith('/')
      const n = map(dir ? k.slice(0, -1) : k)
      return n === null ? k : attachKey(n) + (dir ? '/' : '')
    })
  }
  tasksFile.save(true)
  // 整理记录里的路径也跟着换，改名之后仍然可以撤销
  let batchChanged = false
  for (const batch of organizeFile?.data.batches ?? []) {
    for (const t of batch.tasks) {
      const n = { from: m(t.from), to: m(t.to), project: m(t.project) }
      if (n.from !== t.from || n.to !== t.to || n.project !== t.project) {
        Object.assign(t, n)
        batchChanged = true
      }
    }
  }
  if (batchChanged) organizeFile.save(true)
  let outChanged = false
  for (const list of Object.values(outputsFile.data)) {
    for (const f of list) {
      const n = map(f.path)
      if (n !== null) {
        f.path = n
        outChanged = true
      }
    }
  }
  if (outChanged) outputsFile.save(true)
}

// ---------- 站内信 ----------
export const allNotifications = () => notifFile.data
export function addNotification(n: AppNotification) {
  notifFile.data.unshift(n)
  if (notifFile.data.length > 500) notifFile.data.length = 500
  notifFile.save()
}
export function patchNotification(id: string, p: Partial<AppNotification>) {
  const n = notifFile.data.find((x) => x.id === id)
  if (n) Object.assign(n, p)
  notifFile.save()
}
export function markAllRead() {
  notifFile.data.forEach((n) => (n.read = true))
  notifFile.save()
}
export function clearNotifications() {
  notifFile.data = notifFile.data.filter((n) => n.level === 'strong' && !n.handled)
  notifFile.save()
}
/** 只移除这封站内信，不处理关联事项；不存在或持久化失败返回 false。 */
export function removeNotification(id: string): boolean {
  if (typeof id !== 'string' || !id.trim()) return false
  const next = notifFile.data.filter((n) => n.id !== id)
  if (next.length === notifFile.data.length) return false
  return notifFile.replaceAndSave(next)
}
export function resolveTaskNotifications(taskId: string, kinds: AppNotification['kind'][], ref?: string, closed?: string) {
  let changed = false
  for (const n of notifFile.data) {
    if (n.taskId === taskId && kinds.includes(n.kind) && !n.handled && (!ref || n.ref === ref)) {
      n.handled = true
      n.read = true
      if (closed) n.closed = closed
      changed = true
    }
  }
  if (changed) notifFile.save()
}
/** 等你确认的事项（审批 / 提问）已经没有对应的请求了（应用重启、会话中断等）：标为已取消，返回被改动的那些 */
export function closeStaleApprovals(live: Set<string>, why: string): AppNotification[] {
  const out: AppNotification[] = []
  for (const n of notifFile.data) {
    if ((n.kind === 'approval' || n.kind === 'question') && !n.handled && !(n.ref && live.has(n.ref))) {
      n.handled = true
      n.read = true
      n.closed = why
      out.push(n)
    }
  }
  if (out.length) notifFile.save()
  return out
}
/** 按关联对象处理掉强提醒（例如服务重新启动后，之前的“异常退出”提醒就算处理过了） */
export function resolveNotificationsByRef(ref: string): boolean {
  let changed = false
  for (const n of notifFile.data) {
    if (n.ref === ref && !n.handled && n.level === 'strong') {
      n.handled = true
      n.read = true
      changed = true
    }
  }
  if (changed) notifFile.save()
  return changed
}

export { dataDir }
