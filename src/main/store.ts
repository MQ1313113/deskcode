import { app, safeStorage } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { DEFAULT_SETTINGS, type AppNotification, type OutputFile, type Settings, type TaskMeta } from '@shared/types'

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
    defaults: T
  ) {
    this.data = defaults
    const file = this.path()
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8'))
        this.data = Array.isArray(defaults) ? (raw as T) : ({ ...defaults, ...raw } as T)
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
  /** 用户新建 / 添加的项目 */
  mine: MyProject[]
  /** 从列表中移除的项目 */
  hidden: string[]
  /** 自定义显示名称 */
  names: Record<string, string>
  /** 上次新建项目的存放位置 */
  lastParent: string
}
let projectsFile: JsonFile<ProjectsData>
let notifFile: JsonFile<AppNotification[]>
let outputsFile: JsonFile<Record<string, OutputFile[]>>

export function initStore() {
  settingsFile = new JsonFile<Settings>('settings.json', { ...DEFAULT_SETTINGS })
  tasksFile = new JsonFile<Record<string, TaskMeta>>('tasks.json', {})
  projectsFile = new JsonFile<ProjectsData>('projects.json', { recent: [], trusted: [], mine: [], hidden: [], names: {}, lastParent: '' })
  notifFile = new JsonFile<AppNotification[]>('notifications.json', [])
  outputsFile = new JsonFile<Record<string, OutputFile[]>>('outputs.json', {})
}

export function flushStore() {
  settingsFile?.save(true)
  tasksFile?.save(true)
  projectsFile?.save(true)
  notifFile?.save(true)
  outputsFile?.save(true)
}

// ---------- 设置 ----------
export const getSettings = (): Settings => settingsFile.data
export function patchSettings(p: Partial<Settings>): Settings {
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
export function upsertTaskMeta(id: string, p: Partial<TaskMeta>): TaskMeta {
  const prev = tasksFile.data[id]
  const base: TaskMeta = { id, cwd: '', title: '', pinned: false, archived: false, createdAt: Date.now(), updatedAt: Date.now(), permissionMode: 'default', model: '', source: 'terminal', unread: false }
  const next: TaskMeta = Object.assign(base, prev, p)
  tasksFile.data[id] = next
  tasksFile.save()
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
  d.hidden = d.hidden.filter((p) => p !== path)
  const mine = d.mine.find((p) => p.path === path)
  if (!mine) d.mine.unshift({ path, addedAt: Date.now(), ...(opts.created ? { created: true } : {}) })
  else if (opts.created) Object.assign(mine, { created: true, addedAt: Date.now() }) // 原文件夹被删后又在同一位置新建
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
  if (!d.hidden.includes(path)) d.hidden.push(path)
  projectsFile.save()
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
export function resolveTaskNotifications(taskId: string, kinds: AppNotification['kind'][], ref?: string) {
  let changed = false
  for (const n of notifFile.data) {
    if (n.taskId === taskId && kinds.includes(n.kind) && !n.handled && (!ref || n.ref === ref)) {
      n.handled = true
      n.read = true
      changed = true
    }
  }
  if (changed) notifFile.save()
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
