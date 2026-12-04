import { app, dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import type { WorkbenchList, WorkbenchProject, WorkbenchTask } from '../shared/terminal'

const MAX_JSON_BYTES = 2 * 1024 * 1024
const MAX_PROJECTS = 200
const MAX_TASKS = 1000
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
export const assertId = (id: unknown): string => {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('无效的工作台编号。')
  return id
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const label = (v: unknown, fallback: string, max = 120): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) || fallback : fallback

export function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/** No directory enumeration, shell probing, or reading of any CLI configuration. */
export function ordinaryPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096 || !isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('需要有效的本地绝对目录。')
  const p = resolve(value)
  const pieces = p.split(/[\\/]/).map((s) => s.toLowerCase())
  const home = resolve(homedir())
  const firstHomeChild = isWithin(home, p) ? relative(home, p).split(sep)[0] : ''
  // Supplier-neutral: hidden tool/config directories directly under HOME are not projects.
  // Hidden ordinary task directories inside a user-selected project remain usable.
  if (firstHomeChild.startsWith('.') || pieces.includes('.ssh') || pieces.includes('.gnupg')) throw new Error('不能把用户隐藏配置目录或凭据目录用作工作台目录。')
  const data = resolve(app.getPath('userData'))
  if (isWithin(data, p)) throw new Error('不能把 DeskCode 数据目录用作项目或终端目录。')
  return p
}

export function checkedDirectory(value: unknown): string {
  const p = ordinaryPath(value)
  const canonical = ordinaryPath(realpathSync(p))
  const data = realpathSync(app.getPath('userData'))
  if (isWithin(data, canonical)) throw new Error('不能把 DeskCode 数据目录用作工作目录。')
  if (!lstatSync(canonical).isDirectory()) throw new Error('工作文件夹不存在或不是目录。')
  return canonical
}

/** Only called for this new metadata file or explicitly approved, independent legacy indices. */
function readIndex(file: string): unknown {
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('元数据索引不能是链接或其他特殊文件。')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_JSON_BYTES) throw new Error('元数据不是普通小型 JSON 文件。')
    return JSON.parse(readFileSync(fd, 'utf8')) as unknown
  } finally { closeSync(fd) }
}

type SavedTask = WorkbenchTask & { terminalState: 'ready' | 'stopped' }
type State = {
  schema: 1
  legacy: 'pending' | 'kept' | 'imported'
  projects: WorkbenchProject[]
  tasks: SavedTask[]
}
const emptyState = (): State => ({ schema: 1, legacy: 'pending', projects: [], tasks: [] })

export class WorkbenchStore {
  private readonly file = join(app.getPath('userData'), 'workbench-v1.json')
  private state: State = emptyState()
  private fault: string | null = null

  constructor() {
    mkdirSync(app.getPath('userData'), { recursive: true })
    try { lstatSync(this.file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      this.fault = '工作台元数据路径无法访问。原有数据未改动；请备份后检查目录权限。'
      return
    }
    try {
      const raw = readIndex(this.file)
      if (!record(raw) || raw.schema !== 1 || !['pending', 'kept', 'imported'].includes(String(raw.legacy)) || !Array.isArray(raw.projects) || !Array.isArray(raw.tasks) || raw.projects.length > MAX_PROJECTS || raw.tasks.length > MAX_TASKS) throw new Error('元数据格式无效。')
      const projectIds = new Set<string>()
      const projects = raw.projects.map((p: unknown): WorkbenchProject => {
        if (!record(p) || typeof p.name !== 'string' || !p.name.trim() || p.name.length > 120) throw new Error('项目元数据无效。')
        const id = assertId(p.id)
        if (projectIds.has(id)) throw new Error('重复项目编号。')
        projectIds.add(id)
        return { id, name: label(p.name, '项目'), path: ordinaryPath(p.path) }
      })
      const taskIds = new Set<string>()
      const tasks = raw.tasks.map((t: unknown): SavedTask => {
        if (!record(t) || typeof t.title !== 'string' || !t.title.trim() || t.title.length > 120 || !['ready', 'stopped'].includes(String(t.terminalState))) throw new Error('任务元数据无效。')
        const id = assertId(t.id)
        const projectId = assertId(t.projectId)
        if (taskIds.has(id) || !projectIds.has(projectId)) throw new Error('任务归属或编号无效。')
        taskIds.add(id)
        const cwd = ordinaryPath(t.cwd)
        if (!isWithin(projects.find((p) => p.id === projectId)!.path, cwd)) throw new Error('任务目录不在项目内。')
        return { id, projectId, title: label(t.title, '任务'), cwd, terminalState: t.terminalState as SavedTask['terminalState'] }
      })
      this.state = { schema: 1, legacy: raw.legacy as State['legacy'], projects, tasks }
    } catch {
      this.fault = '工作台元数据无法安全读取，原文件已保留，未覆盖或迁移。请先备份 userData 下的 workbench-v1.json，再手动修复或更名该文件后重新启动。旧 DeskCode 数据也未改动。'
    }
  }

  private persist(next: State) {
    if (this.fault) throw new Error(this.fault)
    const text = JSON.stringify(next, null, 2) + '\n'
    if (Buffer.byteLength(text) > MAX_JSON_BYTES) throw new Error('工作台元数据已达到安全大小上限。')
    const tmp = `${this.file}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      // Exclusive random temporary file avoids following an existing link or truncating it.
      fd = openSync(tmp, 'wx', 0o600)
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      try {
        if (!lstatSync(this.file).isFile() || lstatSync(this.file).isSymbolicLink()) throw new Error('工作台元数据路径不是普通文件，拒绝覆盖。')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      renameSync(tmp, this.file)
      this.state = next
    } finally {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(tmp) } catch { /* renamed or not created */ }
    }
  }

  list(): WorkbenchList {
    return {
      projects: this.state.projects.map((p) => ({ ...p })),
      tasks: this.state.tasks.map(({ id, projectId, title, cwd }) => ({ id, projectId, title, cwd })),
      version: app.getVersion()
    }
  }

  getProject(id: unknown): WorkbenchProject {
    const p = this.state.projects.find((p) => p.id === assertId(id))
    if (!p) throw new Error('项目不存在。')
    return p
  }

  getTask(id: unknown): SavedTask {
    const t = this.state.tasks.find((t) => t.id === assertId(id))
    if (!t) throw new Error('任务不存在。')
    return t
  }

  taskDirectory(id: unknown): string {
    const task = this.getTask(id)
    const project = this.getProject(task.projectId)
    const root = checkedDirectory(project.path)
    const cwd = checkedDirectory(task.cwd)
    // Stored directories are canonical. A later symlink substitution must not move a shell.
    if (root !== project.path || cwd !== task.cwd || !isWithin(root, cwd)) throw new Error('项目或任务目录被替换、移动或链接到项目外。请重新添加正确的目录。')
    return cwd
  }

  addProject(path: string) {
    const canonical = checkedDirectory(path)
    if (this.state.projects.some((p) => p.path === canonical)) return
    if (this.state.projects.length >= MAX_PROJECTS) throw new Error('项目数量已达到上限。')
    this.persist({ ...this.state, projects: [...this.state.projects, { id: randomUUID(), name: label(basename(canonical), '项目'), path: canonical }] })
  }

  /** 仅用户从首页明确发送后调用；探测、打开首页、读历史均不写项目目录。 */
  quickTask(title: unknown): { id: string } {
    if (this.fault) throw new Error(this.fault)
    if (typeof title !== 'string' || !title.trim() || title.length > 120 || /[\u0000-\u001f\u007f]/.test(title)) throw new Error('快速任务名称无效。')
    if (this.state.tasks.length >= MAX_TASKS) throw new Error('任务数量已达到上限。')
    const root = ordinaryPath(join(realpathSync(homedir()), 'DeskCode 工作区'))
    // 绝不经已有符号链接在别的目录建任务（例如桌面上其他项目或凭据目录）。
    try { mkdirSync(root, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!lstatSync(root).isDirectory() || checkedDirectory(root) !== root) throw new Error('默认工作区不是普通目录，请从左侧添加项目文件夹。')
    this.addProject(root)
    const project = this.state.projects.find(p => p.path === root)!
    return this.newTask(project.id, title, true)
  }

  newTask(projectId: unknown, title: unknown, isolated: unknown): { id: string } {
    if (this.fault) throw new Error(this.fault)
    const project = this.getProject(projectId)
    if (typeof title !== 'string' || title.length > 120 || !title.trim() || /[\u0000-\u001f\u007f]/.test(title)) throw new Error('任务名称必须是 1–120 个普通字符。')
    if (isolated !== undefined && typeof isolated !== 'boolean') throw new Error('工作目录选项无效。')
    if (this.state.tasks.length >= MAX_TASKS) throw new Error('任务数量已达到上限。')
    const root = checkedDirectory(project.path)
    if (root !== project.path) throw new Error('项目目录已移动或被替换，请重新添加。')
    const id = randomUUID()
    let cwd = root
    if (isolated !== false) {
      // Explicit, visible, unique child directory. No copies, git commands or hidden config changes.
      cwd = join(root, `deskcode-task-${id}`)
      mkdirSync(cwd, { recursive: false })
      cwd = checkedDirectory(cwd)
      if (!isWithin(root, cwd)) throw new Error('新任务文件夹不在项目内。')
    }
    // On a failed metadata write the empty child is intentionally retained, never removed recursively.
    this.persist({ ...this.state, tasks: [...this.state.tasks, { id, projectId: project.id, title: title.trim(), cwd, terminalState: 'ready' }] })
    return { id }
  }

  renameTask(id: unknown, title: unknown) {
    const task = this.getTask(id)
    if (typeof title !== 'string' || title.length > 120 || !title.trim() || /[\u0000-\u001f\u007f]/.test(title)) throw new Error('任务名称必须是 1–120 个普通字符。')
    this.persist({ ...this.state, tasks: this.state.tasks.map((t) => t.id === task.id ? { ...t, title: title.trim() } : t) })
  }

  removeTask(id: unknown) {
    const task = this.getTask(id)
    this.persist({ ...this.state, tasks: this.state.tasks.filter((t) => t.id !== task.id) })
  }

  removeProject(id: unknown) {
    const project = this.getProject(id)
    if (this.state.tasks.some((t) => t.projectId === project.id)) throw new Error('项目下还有任务，请先逐个移除任务记录。工作目录和文件不会删除。')
    this.persist({ ...this.state, projects: this.state.projects.filter((p) => p.id !== project.id) })
  }

  markStarted(id: string) {
    this.getTask(id)
    // A launched/previously launched shell is never silently recreated after exit or app restart.
    this.persist({ ...this.state, tasks: this.state.tasks.map((t) => t.id === id ? { ...t, terminalState: 'stopped' } : t) })
  }

  async onboarding(win: BrowserWindow): Promise<void> {
    if (this.fault) {
      await dialog.showMessageBox(win, { type: 'error', title: 'DeskCode 数据保护', message: '工作台数据暂不可用', detail: this.fault })
      return
    }
    if (this.state.legacy !== 'pending') return
    const projectsFile = join(app.getPath('userData'), 'data', 'projects.json')
    const tasksFile = join(app.getPath('userData'), 'data', 'tasks.json')
    // Do not traverse a legacy data/ symlink into somebody else's configuration/history.
    const legacyDirectory = join(app.getPath('userData'), 'data')
    if (existsSync(legacyDirectory) && (!lstatSync(legacyDirectory).isDirectory() || lstatSync(legacyDirectory).isSymbolicLink())) {
      this.persist({ ...this.state, legacy: 'kept' })
      await dialog.showMessageBox(win, { type: 'warning', title: 'DeskCode 数据保护', message: '旧索引位置无法安全验证，未导入', detail: '旧 data 路径是链接或非普通目录；没有读取里面的索引、设置或历史。原始数据原样保留，请手动添加普通项目文件夹。' })
      return
    }
    if (!existsSync(projectsFile) && !existsSync(tasksFile)) {
      this.persist({ ...this.state, legacy: 'kept' })
      return
    }
    const decision = await dialog.showMessageBox(win, {
      type: 'question', title: 'DeskCode · 本地工作台', message: '旧数据全部保留；是否导入安全的项目和任务索引？',
      detail: '新版本是普通交互 shell 工作台，不会检测或调用特定 CLI，不读取旧设置、密钥、原命令行工具的配置与会话目录。\n\n只有你确认后，才读取 DeskCode 独立 projects.json / tasks.json 索引中的普通文件夹、名称和任务标题。不会复制或修改项目文件；导入任务不会自动开终端，旧会话不会续接。无法验证的目录、已隐藏或归档的记录会跳过。\n\n选择“仅保留旧数据”不会导入；旧配置、文件和原命令行工具目录原样保留。以后可手动添加普通项目目录。',
      buttons: ['仅保留旧数据', '导入安全索引'], defaultId: 0, cancelId: 0, noLink: true
    })
    if (decision.response !== 1) {
      this.persist({ ...this.state, legacy: 'kept' })
      return
    }
    let importedProjects = 0
    let importedTasks = 0
    let skipped = 0
    const next: State = { ...this.state, legacy: 'imported', projects: [...this.state.projects], tasks: [...this.state.tasks] }
    const pathMap = new Map(next.projects.map((p) => [p.path, p]))
    const safeDir = (value: unknown): string | null => {
      try { return checkedDirectory(value) } catch { return null }
    }
    let projectIndex: Record<string, unknown> = {}
    let taskIndex: Record<string, unknown> = {}
    try { if (existsSync(projectsFile)) { const raw = readIndex(projectsFile); if (record(raw)) projectIndex = raw; else skipped++ } } catch { skipped++ }
    try { if (existsSync(tasksFile)) { const raw = readIndex(tasksFile); if (record(raw)) taskIndex = raw; else skipped++ } } catch { skipped++ }
    const hidden = Array.isArray(projectIndex.hidden) ? projectIndex.hidden.filter((p): p is string => typeof p === 'string').slice(0, MAX_PROJECTS * 5).map((p) => resolve(p)) : []
    const isHidden = (p: string) => hidden.some((h) => isWithin(h, p))
    const names = record(projectIndex.names) ? projectIndex.names : {}
    const add = (p: string, name?: unknown): WorkbenchProject | null => {
      const old = pathMap.get(p)
      if (old) return old
      if (next.projects.length >= MAX_PROJECTS) return null
      const project = { id: randomUUID(), name: label(name, basename(p) || '项目'), path: p }
      next.projects.push(project)
      pathMap.set(p, project)
      importedProjects++
      return project
    }
    // Only user-saved mine/recent indices, never discovering CLI histories or project contents.
    const entries = [...(Array.isArray(projectIndex.mine) ? projectIndex.mine : []), ...(Array.isArray(projectIndex.recent) ? projectIndex.recent : [])].slice(0, MAX_PROJECTS * 5)
    for (const entry of entries) {
      const rawPath = record(entry) ? entry.path : undefined
      const path = safeDir(rawPath)
      if (!path || isHidden(path)) { skipped++; continue }
      if (!add(path, typeof rawPath === 'string' ? names[rawPath] : undefined)) skipped++
    }
    for (const meta of Object.values(taskIndex).slice(0, MAX_TASKS * 2)) {
      if (!record(meta) || meta.archived === true) { skipped++; continue }
      const cwd = safeDir(meta.cwd)
      if (!cwd || isHidden(cwd) || next.tasks.length >= MAX_TASKS) { skipped++; continue }
      // Infer from a safely saved ordinary directory. Out-of-project groupings are not reproduced.
      const preferred = safeDir(meta.dirOf ?? meta.project)
      let project = preferred && isWithin(preferred, cwd) && !isHidden(preferred) ? add(preferred, names[preferred]) : null
      project ??= [...pathMap.values()].filter((p) => isWithin(p.path, cwd)).sort((a, b) => b.path.length - a.path.length)[0] ?? add(cwd)
      if (!project) { skipped++; continue }
      next.tasks.push({ id: randomUUID(), projectId: project.id, title: label(meta.title, '旧任务'), cwd, terminalState: 'stopped' })
      importedTasks++
    }
    this.persist(next)
    await dialog.showMessageBox(win, {
      type: 'info', title: '安全索引导入完成', message: `已导入 ${importedProjects} 个普通项目、${importedTasks} 个任务标题`,
      detail: `跳过 ${skipped} 条无法验证、隐藏、归档或超出限制的记录。仅保留名称和普通目录元信息，旧对话、输出、模型设置、密钥与历史没有读取或迁移。导入任务请点击“重启终端”显式启动普通 shell。原始数据与项目文件全部保留。`
    })
  }
}
