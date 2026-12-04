import { app, dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, promises as fsPromises, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import type { WorkbenchList, WorkbenchProject, WorkbenchTask } from '../shared/terminal'
import type { DirectoryImportKind, DirectoryImportPick, DirectoryImportPreview, DirectoryImportResult, DirectoryImportRow } from '../shared/directoryImport'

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

// A finite, shallow, read-only scan. Never build a promise/queue for every entry.
const IMPORT_MAX_ROWS = 256
const IMPORT_MAX_ENTRIES = 4096
const IMPORT_TTL = 10 * 60 * 1000
const IMPORT_IGNORED = new Set(['node_modules', 'bower_components', 'vendor', 'venv', 'env', '__pycache__', 'build', 'dist', 'out', 'target', 'coverage', 'site-packages', 'appdata', 'library', 'keychains', 'credentials', 'secrets', '$recycle.bin', 'system volume information', 'windows', 'program files', 'program files (x86)', 'programdata'])
const IMPORT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'CMakeLists.txt', 'composer.json', 'Gemfile', 'mix.exs', 'Makefile']
const IMPORT_TASK = /^deskcode-task-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
type ImportStamp = { dev: number; ino: number; birthtimeMs: number }
type ImportCandidate = { row: DirectoryImportRow; markers: string }
type ImportSession = {
  token: string; root: string; created: number; generation: number
  stamps: Map<string, ImportStamp>; candidates: Map<string, ImportCandidate>
  receipt?: string
}
type ImportRegistry = { projects: Map<string, WorkbenchProject>; tasks: Map<string, SavedTask[]> }
const importStamp = (s: Stats): ImportStamp => ({ dev: s.dev, ino: s.ino, birthtimeMs: s.birthtimeMs })
const sameImportStamp = (a: ImportStamp, b: ImportStamp): boolean => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs
const ignoredImportName = (name: string): boolean => name.startsWith('.') || IMPORT_IGNORED.has(name.toLowerCase()) || /[\u0000-\u001f\u007f]/.test(name)
const importKey = (path: string): string => sep === '\\' ? resolve(path).toLowerCase() : resolve(path)

/** Import is deliberately stricter than ordinary terminal-directory selection. */
function importPath(value: unknown): string {
  if (typeof value === 'string' && (/^[\\/]{2}/.test(value) || /^[\\/]\?\?/.test(value) || /:.*:/.test(value))) throw new Error('不能扫描网络共享、设备路径或数据流。')
  const p = ordinaryPath(value)
  const parts = p.split(/[\\/]/).filter(Boolean)
  const normalized = p.replace(/\\/g, '/').toLowerCase()
  const systemPath = normalized.replace(/^[a-z]:/, '')
  const system = ['/etc', '/proc', '/sys', '/dev', '/run', '/boot', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/root', '/system', '/library', '/applications', '/private/etc', '/private/var/db', '/private/var/root', '/var/lib', '/var/log', '/var/run', '/var/cache', '/var/spool']
  if (dirname(p) === p || p === resolve(homedir()) || isWithin(p, resolve(app.getPath('userData'))) || ['/home', '/users', '/tmp', '/var', '/private', '/volumes'].includes(systemPath) || parts.some(ignoredImportName) || system.some((s) => systemPath === s || systemPath.startsWith(`${s}/`))) throw new Error('请选择普通项目文件夹，不能扫描系统、隐藏、依赖、构建、元数据或隐私敏感目录。')
  return p
}

/** Record every ancestor, not only realpath's final target. No symlink ancestors. */
function importDirectory(path: string, stamps: Map<string, ImportStamp>, capture: boolean, allowRootCaseAlias = false): void {
  const chain: string[] = []
  for (let p = path; ; p = dirname(p)) { chain.push(p); if (dirname(p) === p) break }
  for (const p of chain.reverse()) {
    // Ancestors are captured once during preview and checked as a deduplicated set
    // at publication/commit. Each newly encountered directory still gets lstat.
    if (capture && stamps.has(p)) continue
    const stat = lstatSync(p)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('目录或父目录已变成链接或不再是普通目录，请重新预览。')
    const stamp = importStamp(stat)
    const old = stamps.get(p)
    if (old && !sameImportStamp(old, stamp)) throw new Error('目录或父目录已被替换、移动或重建，请重新预览。')
    if (!old) {
      if (!capture) throw new Error('目录不属于已确认的预览。')
      stamps.set(p, stamp)
    }
  }
  if (importKey(realpathSync(path)) !== importKey(path) && !allowRootCaseAlias) throw new Error('目录实际位置已改变，请重新预览。')
}

/** lstat only: marker contents, git config, chat files and old IDs are never read. */
function importMarkers(path: string): { signature: string; project: boolean } {
  const found: unknown[] = []
  let project = false
  for (const name of IMPORT_MARKERS) {
    try {
      const s = lstatSync(join(path, name))
      found.push([name, s.dev, s.ino, s.birthtimeMs, s.mode, s.size, s.mtimeMs, s.ctimeMs])
      if (!s.isSymbolicLink() && (s.isFile() || (name === '.git' && s.isDirectory()))) project = true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return { signature: JSON.stringify(found), project }
}

// The store already saves canonical paths. Do not touch unrelated/offline registered
// directories: only the explicitly selected tree and its required ancestors get stat.
function importRegistry(state: State): ImportRegistry {
  const projects = new Map<string, WorkbenchProject>()
  const tasks = new Map<string, SavedTask[]>()
  for (const p of state.projects) if (!projects.has(importKey(p.path))) projects.set(importKey(p.path), p)
  for (const t of state.tasks) { const path = importKey(t.cwd); tasks.set(path, [...(tasks.get(path) ?? []), t]) }
  return { projects, tasks }
}

export class WorkbenchStore {
  private readonly file = join(app.getPath('userData'), 'workbench-v1.json')
  private state: State = emptyState()
  private fault: string | null = null
  private directoryImportGeneration = 0
  private directoryImportSession: ImportSession | null = null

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

  async previewDirectoryImport(root: string): Promise<DirectoryImportPreview> {
    // Starting even an invalid replacement invalidates the previous capability.
    const generation = ++this.directoryImportGeneration
    this.directoryImportSession = null
    if (this.fault) throw new Error(this.fault)
    const requested = importPath(root)
    const path = importPath(realpathSync(requested))
    const session: ImportSession = { token: randomUUID(), root: path, created: Date.now(), generation, stamps: new Map(), candidates: new Map() }
    importDirectory(resolve(app.getPath('userData')), session.stamps, true)
    // Native dialogs normally supply real spelling; case-insensitive macOS volumes
    // may also accept a differently cased root. Its entire lstat chain still forbids links.
    importDirectory(requested, session.stamps, true, true)
    importDirectory(path, session.stamps, true)
    const registry = importRegistry(this.state)
    let skipped = 0
    let entries = 0
    let truncated = false
    const assertCurrent = () => {
      if (generation !== this.directoryImportGeneration || Date.now() - session.created >= IMPORT_TTL) throw new Error('目录导入预览已取消、替代或过期，请重新选择目录。')
    }
    const candidate = (directory: string, parent: string | null, isRoot = false): ImportCandidate => {
      importPath(directory)
      if (!isWithin(path, directory)) throw new Error('候选目录越界。')
      importDirectory(directory, session.stamps, true)
      const markers = importMarkers(directory)
      const existing: DirectoryImportKind[] = []
      if (registry.projects.has(importKey(directory))) existing.push('project')
      const oldTasks = registry.tasks.get(importKey(directory))
      if (oldTasks?.length) existing.push('task')
      // A chosen root is a project candidate, except an already-owned task cannot change role.
      const suggested = existing.includes('project') ? 'project' : existing.includes('task') ? 'task' : isRoot ? 'project' : IMPORT_TASK.test(basename(directory)) ? 'task' : markers.project ? 'project' : 'folder'
      const allowed: DirectoryImportKind[] = existing.length ? [...existing] : suggested === 'folder' ? ['project', 'task'] : [suggested]
      let parentProjectPath = suggested === 'project' ? null : parent
      if (oldTasks?.length) {
        const owner = this.state.projects.find(p => p.id === oldTasks[0].projectId)
        if (owner) parentProjectPath = owner.path
      }
      const reason = existing.length ? '此目录已有记录；保留原编号、标题及归属，不允许转换角色。' : isRoot ? '所选根目录可作为项目；只导入明确勾选项。' : suggested === 'task' ? 'DeskCode 独立任务目录；仅新建任务记录，不读取旧聊天。' : suggested === 'project' ? '发现普通项目标志（仅检查文件类型，未读取内容）。' : '普通文件夹不会自动导入，请明确选择项目或任务。'
      const row: DirectoryImportRow = { id: randomUUID(), path: directory, name: label(basename(directory), '项目'), suggested, allowed, existing, reason, parentProjectPath: isRoot ? null : parentProjectPath }
      const value = { row, markers: markers.signature }
      session.candidates.set(row.id, value)
      return value
    }
    const rootCandidate = candidate(path, null, true)
    const projectsToScan: { path: string; probeOnly: boolean; candidate: ImportCandidate }[] = []
    const enumerate = async (directory: string, depth: 1 | 2, probe?: ImportCandidate): Promise<void> => {
      assertCurrent()
      importDirectory(directory, session.stamps, false)
      const dir = await fsPromises.opendir(directory, { bufferSize: 32 })
      try {
        for await (const entry of dir) {
          assertCurrent()
          if (entries >= IMPORT_MAX_ENTRIES || session.candidates.size >= IMPORT_MAX_ROWS) { truncated = true; break }
          entries++
          // Explicit I/O yield even when opendir's small buffer can satisfy reads immediately.
          if (entries % 16 === 0) { await fsPromises.lstat(directory); assertCurrent() }
          if (ignoredImportName(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) { skipped++; continue }
          // A plain first-level folder gets only a one-level task-name probe, not a
          // general descendant scan. src/docs/other normal children remain untouched.
          if (probe && !IMPORT_TASK.test(entry.name)) { skipped++; continue }
          const child = join(directory, entry.name)
          let value: ImportCandidate
          try { value = candidate(child, directory) } catch { skipped++; continue }
          if (probe && value.row.suggested === 'task') {
            probe.row.suggested = 'project'
            probe.row.allowed = ['project']
            probe.row.parentProjectPath = null
            probe.row.reason = '发现直属 DeskCode 规范任务目录；建议作为其父项目，不读取旧聊天。'
          }
          if (depth === 1 && ['project', 'folder'].includes(value.row.suggested)) projectsToScan.push({ path: child, probeOnly: value.row.suggested === 'folder', candidate: value })
        }
      } finally {
        // for-await closes on completion/break/error; no unbounded readdir array is allocated.
        importDirectory(directory, session.stamps, false)
      }
    }
    // An existing task-only root cannot implicitly become a parent project for new tasks.
    if (rootCandidate.row.allowed.includes('project')) {
      await enumerate(path, 1)
      for (const project of projectsToScan) {
        assertCurrent()
        if (entries >= IMPORT_MAX_ENTRIES || session.candidates.size >= IMPORT_MAX_ROWS) { truncated = true; break }
        try { await enumerate(project.path, 2, project.probeOnly ? project.candidate : undefined) } catch (error) {
          assertCurrent()
          if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) { skipped++; continue }
          throw error
        }
      }
    }
    assertCurrent()
    this.validateDirectoryImport(session)
    this.directoryImportSession = session
    // Return copies: renderer/test callers cannot modify the authority held in main.
    return { token: session.token, root: path, rows: [...session.candidates.values()].map(({ row }) => ({ ...row, allowed: [...row.allowed], existing: [...row.existing] })), truncated, skipped }
  }

  cancelDirectoryImport(token: string): void {
    if (this.directoryImportSession?.token === token) {
      this.directoryImportSession = null
      this.directoryImportGeneration++
    }
  }

  private validateDirectoryImport(session: ImportSession): void {
    if (session.generation !== this.directoryImportGeneration || Date.now() - session.created >= IMPORT_TTL) throw new Error('目录导入预览已取消、替代或过期，请重新预览。')
    // Revalidate ALL displayed candidates, not only selected rows, plus controlled userData.
    for (const [path, expected] of session.stamps) {
      const stat = lstatSync(path)
      if (!stat.isDirectory() || stat.isSymbolicLink() || !sameImportStamp(expected, importStamp(stat))) throw new Error('目录或父目录已被替换、移动或重建，请重新预览。')
    }
    importDirectory(resolve(app.getPath('userData')), session.stamps, false)
    for (const { row, markers } of session.candidates.values()) {
      importPath(row.path)
      if (!isWithin(session.root, row.path)) throw new Error('候选目录越界。')
      if (importMarkers(row.path).signature !== markers) throw new Error('项目标志已改变，请重新预览。')
    }
  }

  commitDirectoryImport(token: string, picks: DirectoryImportPick[]): DirectoryImportResult {
    if (this.fault) throw new Error(this.fault)
    const session = this.directoryImportSession
    if (!session || typeof token !== 'string' || token !== session.token) throw new Error('目录导入预览无效，请重新预览。')
    if (!Array.isArray(picks) || picks.length > IMPORT_MAX_ROWS) throw new Error('目录导入选择无效或超过上限。')
    const selected = new Map<string, DirectoryImportKind>()
    for (const pick of picks) {
      if (!record(pick) || Object.keys(pick).some(k => k !== 'id' && k !== 'kind') || typeof pick.id !== 'string' || !['project', 'task'].includes(pick.kind) || selected.has(pick.id)) throw new Error('目录导入选择无效；只接受不透明行编号和角色。')
      const value = session.candidates.get(pick.id)
      if (!value || !value.row.allowed.includes(pick.kind)) throw new Error('目录不属于预览或不支持该角色。')
      selected.set(pick.id, pick.kind)
    }
    const receipt = JSON.stringify([...selected].sort(([a], [b]) => a.localeCompare(b)))
    if (session.receipt !== undefined && session.receipt !== receipt) throw new Error('本次导入已确认；更改选择必须重新预览。')
    if (session.receipt !== undefined) {
      try { this.validateDirectoryImport(session) } catch (error) { this.cancelDirectoryImport(token); throw error }
      return { projectsAdded: 0, tasksAdded: 0, skipped: selected.size }
    }
    const registry = importRegistry(this.state)
    const next: State = { ...this.state, projects: [...this.state.projects], tasks: [...this.state.tasks] }
    const result: DirectoryImportResult = { projectsAdded: 0, tasksAdded: 0, skipped: 0 }
    const candidateByPath = new Map([...session.candidates.values()].map(v => [v.row.path, v.row]))
    const requestedProjects = new Set<string>()
    const requestedTasks: DirectoryImportRow[] = []
    for (const [id, kind] of selected) {
      const row = session.candidates.get(id)!.row
      const hasProject = registry.projects.has(importKey(row.path))
      const hasTask = registry.tasks.has(importKey(row.path))
      // Recheck current state too: another store operation may have registered a role since preview.
      if ((kind === 'task' && hasProject && !hasTask) || (kind === 'project' && hasTask && !hasProject)) throw new Error('此目录已登记为另一角色，请重新预览；不会转换或重复挂接。')
      if ((kind === 'project' && hasProject) || (kind === 'task' && hasTask)) { result.skipped++; continue }
      if (kind === 'project') requestedProjects.add(row.path)
      else {
        const parent = row.parentProjectPath && candidateByPath.get(row.parentProjectPath)
        if (!parent || !parent.allowed.includes('project') || !isWithin(parent.path, row.path) || parent.path === row.path || (registry.tasks.has(importKey(parent.path)) && !registry.projects.has(importKey(parent.path)))) throw new Error('任务缺少预览内可验证的父项目，请选择正确的父目录重新预览。')
        const savedParent = registry.projects.get(importKey(parent.path))
        if (savedParent && importKey(savedParent.path) !== importKey(parent.path)) throw new Error('已有父项目路径不再是规范目录；请先修复原记录，未挂接任何新任务。')
        requestedProjects.add(parent.path)
        requestedTasks.push(row)
      }
    }
    for (const row of requestedTasks) if (requestedProjects.has(row.path)) throw new Error('同一目录不能同时导入为项目和任务。')
    const newProjects = [...requestedProjects].filter(path => !registry.projects.has(importKey(path)))
    if (next.projects.length + newProjects.length > MAX_PROJECTS || next.tasks.length + requestedTasks.length > MAX_TASKS) throw new Error('项目或任务数量已达到上限；此次未导入任何记录。')
    for (const path of newProjects) {
      const project = { id: randomUUID(), name: candidateByPath.get(path)!.name, path }
      next.projects.push(project)
      registry.projects.set(importKey(path), project)
      result.projectsAdded++
    }
    for (const row of requestedTasks) {
      const parent = registry.projects.get(importKey(row.parentProjectPath!))!
      next.tasks.push({ id: randomUUID(), projectId: parent.id, title: row.name, cwd: row.path, terminalState: 'stopped' })
      result.tasksAdded++
    }
    // No filesystem awaits between final verification and atomic metadata rename. persist updates
    // in-memory state only after success; its temporary file lives in userData, never the source.
    try { this.validateDirectoryImport(session) } catch (error) { this.cancelDirectoryImport(token); throw error }
    if (result.projectsAdded || result.tasksAdded) this.persist(next)
    session.receipt = receipt
    return result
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
