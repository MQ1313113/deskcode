import { app, safeStorage } from 'electron'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { DEFAULT_PREFS, DEFAULT_SETTINGS, type AppNotification, type OrganizeBatch, type OutputFile, type ProjectPrefs, type Settings, type TaskMeta } from '@shared/types'
import { normalize } from '@shared/files'
import { isClassicImportedTask, type ClassicImportedTaskMeta } from '@shared/classicDirectoryImport'
import { prepareStableMigration, StableMigrationError } from './stableMigration'

let stableBackupDirectory: string | undefined
function dataDir(): string {
  const dir = join(app.getPath('userData'), 'data')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

/** 带防抖的原子 JSON 文件存储 */
class JsonFile<T> {
  private timer: NodeJS.Timeout | null = null
  private value: T
  readFault = false
  get data(): T {
    if (this.readFault) throw new Error('原索引读取失败，已停止访问和写入；请保留本地备份后检查数据目录。')
    if (classicImportRecoveryFault && ['tasks.json', 'projects.json'].includes(this.name)) throw new Error(classicImportRecoveryFault)
    return this.value
  }
  set data(value: T) { this.value = value }
  constructor(
    private name: string,
    defaults: T
  ) {
    this.value = defaults
    const file = this.path()
    try {
      if (existsSync(file)) {
        checkClassicImportDataPath(); checkClassicImportFile(file)
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        if (Array.isArray(defaults) ? !Array.isArray(raw) : !raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('JSON 索引形状无效')
        this.data = Array.isArray(defaults) ? (raw as T) : ({ ...defaults, ...raw } as T)
      }
    } catch (e) {
      this.readFault = true
      throw new StableMigrationError('STORE_READ_FAILED', app.getPath('userData'), stableBackupDirectory)
    }
  }
  path() {
    return join(dataDir(), this.name)
  }
  cancelPending() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
  saveStrict() {
    this.cancelPending()
    if (this.readFault) throw new Error('原索引读取失败，拒绝导入以免覆盖原数据。')
    writeClassicImportJson(this.path(), this.data)
  }
  save(immediate = false) {
    if (this.readFault || !storeReady) return
    if (classicImportRecoveryFault && ['tasks.json', 'projects.json'].includes(this.name)) return
    if (this.timer) clearTimeout(this.timer)
    const write = () => {
      this.timer = null
      if (this.readFault || !storeReady) return
      try {
        writeClassicImportJson(this.path(), this.data)
      } catch (e) {
        console.error('[store] 写入失败', this.name, e)
      }
    }
    if (immediate) write()
    else this.timer = setTimeout(write, 300)
  }
}

let settingsFile: JsonFile<Settings>
let tasksFile: JsonFile<Record<string, TaskMeta>>
export interface MyProject {
  path: string
  addedAt: number
  /** 是否由 DeskCode 新建的文件夹 */
  created?: boolean
}
interface ProjectsData {
  recent: { path: string; lastUsed: number }[]
  trusted: string[]
  /** 独立经典版确认过的实际目录身份；旧 trusted 字符串不自动升级。 */
  trustIdentities?: Record<string, TrustedDirectoryIdentity>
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
let storeReady = false

export function initStore() {
  storeReady = false
  for (const file of [settingsFile, tasksFile, projectsFile, notifFile, organizeFile, outputsFile]) file?.cancelPending()
  stableBackupDirectory = prepareStableMigration(app.getPath('userData')).backupDirectory
  classicImportRecoveryFault = ''
  recoverClassicDirectoryImport()
  settingsFile = new JsonFile<Settings>('settings.json', { ...DEFAULT_SETTINGS })
  tasksFile = new JsonFile<Record<string, TaskMeta>>('tasks.json', {})
  projectsFile = new JsonFile<ProjectsData>('projects.json', { recent: [], trusted: [], trustIdentities: {}, mine: [], hidden: [], names: {}, lastParent: '', ids: {}, moved: [], pinned: [], order: [], prefs: {} })
  notifFile = new JsonFile<AppNotification[]>('notifications.json', [])
  organizeFile = new JsonFile<{ batches: OrganizeBatch[]; dismissed: string }>('organize.json', { batches: [], dismissed: '' })
  outputsFile = new JsonFile<Record<string, OutputFile[]>>('outputs.json', {})
  storeReady = true
  // 旧库的 bypass 字符串不是授权；完全允许只能来自本任务的显式确认。
  let tasksChanged = false
  for (const meta of Object.values(tasksFile.data)) {
    if (meta.permissionMode === 'bypassPermissions' && meta.fullAccessConfirmed !== true) {
      meta.permissionMode = 'default'
      tasksChanged = true
    }
    if (meta.permissionMode !== 'bypassPermissions' && meta.fullAccessConfirmed !== undefined) {
      delete meta.fullAccessConfirmed
      tasksChanged = true
    }
  }
  if (tasksChanged) tasksFile.saveStrict()
  if (!['default', 'acceptEdits', 'plan'].includes(settingsFile.data.defaultPermissionMode)) {
    settingsFile.data.defaultPermissionMode = 'default'
    settingsFile.saveStrict()
  }
}

export function flushStore() {
  if (!storeReady) return
  settingsFile?.save(true)
  tasksFile?.save(true)
  projectsFile?.save(true)
  notifFile?.save(true)
  organizeFile?.save(true)
  outputsFile?.save(true)
}

// ---------- 设置 ----------
export const getSettings = (): Settings => settingsFile.data
export function patchSettings(p: Partial<Settings>): Settings {
  if (p.defaultPermissionMode !== undefined && !['default', 'acceptEdits', 'plan'].includes(p.defaultPermissionMode)) throw new Error('完全允许只能显式授权当前任务，不能设为全局默认模式。')
  settingsFile.data = { ...settingsFile.data, ...p }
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
export const allTaskMeta = () => tasksFile.data
export const getTaskMeta = (id: string) => tasksFile.data[id]
export function upsertTaskMeta(id: string, p: Partial<TaskMeta>, strict = false): TaskMeta {
  const prev = tasksFile.data[id]
  const base: TaskMeta = { id, cwd: '', title: '', pinned: false, archived: false, createdAt: Date.now(), updatedAt: Date.now(), permissionMode: 'default', model: '', source: 'terminal', unread: false }
  const next: TaskMeta = Object.assign(base, prev, p)
  if (next.permissionMode === 'bypassPermissions' && next.fullAccessConfirmed !== true) next.permissionMode = 'default'
  if (next.permissionMode !== 'bypassPermissions') delete next.fullAccessConfirmed
  tasksFile.data[id] = next
  if (strict) {
    try { tasksFile.saveStrict() }
    catch (error) { if (prev) tasksFile.data[id] = prev; else delete tasksFile.data[id]; throw error }
  } else tasksFile.save()
  return next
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
    const dup = list.findIndex((x) => x.path === f.path && Math.abs(x.ts - f.ts) < 10_000)
    if (dup >= 0) {
      // 主动展示优先级最高，其次是写入
      const rank = { show: 3, write: 2, scan: 1 } as const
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
interface TrustedDirectoryIdentity { path: string; dev: number; ino: number; birthtimeMs: number }
const trustKey = (path: string) => {
  const value = resolve(path).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? value.toLowerCase() : value
}
function trustedDirectoryIdentity(path: string): TrustedDirectoryIdentity | null {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path)) return null
  try {
    const full = resolve(path)
    for (let p = full; ; p = dirname(p)) {
      const st = lstatSync(p)
      if (!st.isDirectory() || st.isSymbolicLink()) return null
      if (dirname(p) === p) break
    }
    const canonical = realpathSync(full)
    if (trustKey(canonical) !== trustKey(full)) return null
    const st = lstatSync(canonical)
    // Some filesystems expose ino=0. Require a useful birthtime fallback; no weak
    // pathname-only trust on filesystems which expose neither identity signal.
    if (!st.isDirectory() || st.isSymbolicLink() || !Number.isFinite(st.dev) || !Number.isFinite(st.ino) || !Number.isFinite(st.birthtimeMs) || (st.ino === 0 && st.birthtimeMs <= 0)) return null
    return { path: canonical, dev: st.dev, ino: st.ino, birthtimeMs: st.birthtimeMs }
  } catch { return null }
}
function validTrustedDirectoryIdentity(value: unknown): value is TrustedDirectoryIdentity {
  const v = value as Partial<TrustedDirectoryIdentity> | null
  return !!v && typeof v === 'object' && typeof v.path === 'string' && isAbsolute(v.path) && typeof v.dev === 'number' && Number.isFinite(v.dev) && typeof v.ino === 'number' && Number.isFinite(v.ino) && typeof v.birthtimeMs === 'number' && Number.isFinite(v.birthtimeMs) && (v.ino !== 0 || v.birthtimeMs > 0)
}
const sameTrustedDirectory = (a: TrustedDirectoryIdentity, b: TrustedDirectoryIdentity) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs
export function isTrustedByApp(path: string): boolean {
  const current = trustedDirectoryIdentity(path)
  if (!current) return false
  const saved = projectsFile.data.trustIdentities?.[trustKey(current.path)]
  return validTrustedDirectoryIdentity(saved) && trustKey(saved.path) === trustKey(current.path) && sameTrustedDirectory(saved, current) && projectsFile.data.trusted.some(value => typeof value === 'string' && trustKey(value) === trustKey(current.path))
}
export function trustPath(path: string) {
  const identity = trustedDirectoryIdentity(path)
  if (!identity) throw new Error('工作目录不存在、是链接或无法验证磁盘身份；请重新选择普通目录后确认。')
  const before = projectsFile.data
  const key = trustKey(identity.path)
  projectsFile.data = { ...before, trusted: [...before.trusted.filter(value => trustKey(value) !== key), identity.path], trustIdentities: { ...(before.trustIdentities ?? {}), [key]: identity } }
  try { projectsFile.saveStrict() }
  catch (error) { projectsFile.data = before; throw error }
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
  // A genuine rename may retain trust only when the old disk identity matches.
  // keepTrust or an old string record alone never authorizes a replacement folder.
  const trustIdentities: Record<string, TrustedDirectoryIdentity> = {}
  for (const old of Object.values(d.trustIdentities ?? {})) {
    if (!validTrustedDirectoryIdentity(old)) continue
    const nextPath = map(old.path)
    if (nextPath === null) { trustIdentities[trustKey(old.path)] = old; continue }
    const next = trustedDirectoryIdentity(nextPath)
    if (next && sameTrustedDirectory(old, next)) trustIdentities[trustKey(next.path)] = next
  }
  d.trustIdentities = trustIdentities
  void keepTrust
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

// ---------- 目录导入：仅这条跨 projects/tasks 的同步事务使用 journal ----------
// Journal is an app-owned before/after image, NEVER a source directory/index/chat file.
// A prepared journal rolls back at startup; a committed journal rolls forward. Recovery
// happens before ANY JsonFile is loaded. Corrupt/unsafe recovery fails closed, not reset.
let classicImportRecoveryFault = ''
const CLASSIC_IMPORT_JOURNAL = 'classic-directory-import-journal.json'
const CLASSIC_IMPORT_MAX_BYTES = 32 * 1024 * 1024
interface ClassicImportSnapshot { projects: ProjectsData; tasks: Record<string, TaskMeta> }
interface ClassicImportJournal { schema: 1; phase: 'prepared' | 'committed'; before: ClassicImportSnapshot; after: ClassicImportSnapshot }
const importRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function checkClassicImportDataPath() {
  const dir = dataDir()
  // No source paths participate in persistence. Check every ancestor before opening files.
  for (let p = dir; ; p = dirname(p)) {
    const st = lstatSync(p)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('DeskCode 数据目录或父目录不是普通目录，拒绝导入/恢复。')
    if (dirname(p) === p) break
  }
}
function checkClassicImportFile(file: string) {
  try {
    const st = lstatSync(file)
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('DeskCode 索引或恢复日志不是普通文件，拒绝覆盖。')
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
function syncClassicImportDirectory() {
  // fsync(directory) is supported on POSIX, not every Windows filesystem.
  let fd: number | undefined
  try { fd = openSync(dataDir(), constants.O_RDONLY); fsyncSync(fd) } catch { /* file fsync is still required */ }
  finally { if (fd !== undefined) closeSync(fd) }
}
function writeClassicImportJson(file: string, value: unknown) {
  checkClassicImportDataPath()
  checkClassicImportFile(file)
  const text = JSON.stringify(value, null, 2) + '\n'
  if (Buffer.byteLength(text) > CLASSIC_IMPORT_MAX_BYTES) throw new Error('目录导入索引或事务日志超出安全大小上限。')
  const tmp = `${file}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, text, 'utf8'); fsyncSync(fd); closeSync(fd); fd = undefined
    checkClassicImportDataPath(); checkClassicImportFile(file)
    renameSync(tmp, file)
    syncClassicImportDirectory()
  } finally {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(tmp) } catch { /* already renamed */ }
  }
}
function validClassicImportSnapshot(value: unknown): value is ClassicImportSnapshot {
  if (!importRecord(value) || !importRecord(value.projects) || !importRecord(value.tasks)) return false
  const p = value.projects
  return ['recent', 'trusted', 'mine', 'hidden', 'moved', 'pinned', 'order'].every(k => Array.isArray(p[k])) &&
    ['names', 'ids', 'prefs'].every(k => importRecord(p[k])) && typeof p.lastParent === 'string' &&
    (p.mine as unknown[]).every(v => importRecord(v) && typeof v.path === 'string' && typeof v.addedAt === 'number') &&
    Object.values(value.tasks).every(v => importRecord(v) && typeof v.id === 'string' && typeof v.cwd === 'string')
}
function applyClassicImportSnapshot(value: ClassicImportSnapshot) {
  writeClassicImportJson(join(dataDir(), 'projects.json'), value.projects)
  writeClassicImportJson(join(dataDir(), 'tasks.json'), value.tasks)
}
function removeClassicImportJournal() {
  unlinkSync(join(dataDir(), CLASSIC_IMPORT_JOURNAL))
  syncClassicImportDirectory()
}
function recoverClassicDirectoryImport() {
  const file = join(dataDir(), CLASSIC_IMPORT_JOURNAL)
  // lstat (not existsSync): a dangling symlink must fail closed, not count as absent.
  try { lstatSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  try {
    checkClassicImportDataPath(); checkClassicImportFile(file)
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let raw: unknown
    try {
      if (fstatSync(fd).size > CLASSIC_IMPORT_MAX_BYTES) throw new Error('恢复日志太大。')
      raw = JSON.parse(readFileSync(fd, 'utf8'))
    } finally { closeSync(fd) }
    if (!importRecord(raw) || raw.schema !== 1 || !['prepared', 'committed'].includes(String(raw.phase)) || !validClassicImportSnapshot(raw.before) || !validClassicImportSnapshot(raw.after)) throw new Error('恢复日志格式无效。')
    applyClassicImportSnapshot(raw.phase === 'committed' ? raw.after : raw.before)
    removeClassicImportJournal()
  } catch (error) {
    classicImportRecoveryFault = `目录导入事务待恢复，原数据与日志已保留。请检查数据目录权限后重启；不会加载部分索引：${String((error as Error)?.message ?? error)}`
    throw new Error(classicImportRecoveryFault)
  }
}

/** Atomic logical boundary, synchronous/no awaits, original source cwd is NEVER written. */
export function importClassicDirectoriesAtomically(projects: { path: string; name: string }[], tasks: ClassicImportedTaskMeta[]): void {
  if (classicImportRecoveryFault) throw new Error(classicImportRecoveryFault)
  if (tasksFile.readFault || projectsFile.readFault) throw new Error('原任务或项目索引读取失败；拒绝导入，未覆盖原数据。')
  const before: ClassicImportSnapshot = JSON.parse(JSON.stringify({ projects: projectsFile.data, tasks: tasksFile.data }))
  if (!validClassicImportSnapshot(before)) throw new Error('原任务或项目索引格式无效；拒绝导入，未覆盖原数据。')
  const after: ClassicImportSnapshot = JSON.parse(JSON.stringify(before))
  const key = (p: string) => { const n = normalize(p).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? n.toLowerCase() : n }
  const projectPaths = new Set(after.projects.mine.map(p => key(p.path)))
  const taskPaths = new Set(Object.values(after.tasks).map(t => key(t.cwd)))
  const now = Date.now()
  for (const p of projects) {
    if (projectPaths.has(key(p.path)) || taskPaths.has(key(p.path))) throw new Error('目录已有记录，请重新预览；未导入任何条目。')
    projectPaths.add(key(p.path))
    after.projects.mine.unshift({ path: p.path, addedAt: now })
    after.projects.hidden = after.projects.hidden.filter(path => key(path) !== key(p.path))
    after.projects.recent = [{ path: p.path, lastUsed: now }, ...after.projects.recent.filter(v => key(v.path) !== key(p.path))].slice(0, 40)
    if (!Object.prototype.hasOwnProperty.call(after.projects.names, p.path)) after.projects.names[p.path] = p.name
    after.projects.order = after.projects.order.filter(path => key(path) !== key(p.path))
  }
  for (const t of tasks) {
    if (!isClassicImportedTask(t) || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(t.id) || Object.prototype.hasOwnProperty.call(after.tasks, t.id) || taskPaths.has(key(t.cwd)) || projectPaths.has(key(t.cwd)) || !t.dirOf || !projectPaths.has(key(t.dirOf)) || t.memory !== 'task' || t.dirMode !== 'folder') throw new Error('导入任务身份、目录、记忆或所属项目无效；未导入任何条目。')
    after.tasks[t.id] = JSON.parse(JSON.stringify(t))
    taskPaths.add(key(t.cwd))
  }
  if (!projects.length && !tasks.length) return
  checkClassicImportDataPath()
  const journalFile = join(dataDir(), CLASSIC_IMPORT_JOURNAL)
  try { lstatSync(journalFile); throw new Error('存在尚未恢复的目录导入日志，请重启后再试。') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  // Persist pending ordinary edits before taking the journal's before-image. No queued
  // timer may later overwrite committed state. This is a normal-edit durability boundary.
  tasksFile.saveStrict(); projectsFile.saveStrict()
  const journal: ClassicImportJournal = { schema: 1, phase: 'prepared', before, after }
  writeClassicImportJson(journalFile, journal)
  try {
    applyClassicImportSnapshot(after)
    writeClassicImportJson(journalFile, { ...journal, phase: 'committed' })
  } catch (failure) {
    try { applyClassicImportSnapshot(before); removeClassicImportJournal() }
    catch (rollbackFailure) {
      tasksFile.cancelPending(); projectsFile.cancelPending()
      classicImportRecoveryFault = `导入未完成且回滚需重启恢复，日志已保留；为避免部分索引已暂停任务/项目存储：${String((rollbackFailure as Error)?.message ?? rollbackFailure)}`
      throw new Error(classicImportRecoveryFault)
    }
    throw failure
  }
  // Commit marker is the authority. Publish both images only after it is durable.
  projectsFile.data = after.projects
  tasksFile.data = after.tasks
  // Cleanup failure must not report a failed import that actually committed. Preserve
  // the committed journal and block subsequent access until restart can roll forward.
  try { removeClassicImportJournal() }
  catch {
    try { recoverClassicDirectoryImport() }
    catch (error) { console.error('[store] 导入已提交；日志清理需重启恢复', error) }
  }
}
