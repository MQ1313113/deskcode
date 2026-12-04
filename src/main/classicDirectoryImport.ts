// Classic-only directory discovery. Never imports the preview workbench storage/UI.
import { app, dialog, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { lstatSync, promises as fsPromises, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import * as store from './store'
import type { TaskMeta } from '@shared/types'
import type { ClassicDirectoryImportKind as DirectoryImportKind, ClassicDirectoryImportPreview as DirectoryImportPreview, ClassicDirectoryImportResult as DirectoryImportResult, ClassicDirectoryImportRow as DirectoryImportRow, ClassicImportedTaskMeta } from '@shared/classicDirectoryImport'

const MAX_PROJECTS = 200
const MAX_TASKS = 1000
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const label = (v: unknown, fallback: string): string => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) || fallback : fallback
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
type ImportRegistry = { projects: Map<string, store.MyProject>; tasks: Map<string, TaskMeta[]> }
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

function importRegistry(): ImportRegistry {
  const projects = new Map<string, store.MyProject>()
  const tasks = new Map<string, TaskMeta[]>()
  for (const p of store.myProjects()) if (!projects.has(importKey(p.path))) projects.set(importKey(p.path), p)
  for (const t of Object.values(store.allTaskMeta())) if (t.cwd) {
    const key = importKey(t.cwd)
    tasks.set(key, [...(tasks.get(key) ?? []), t])
  }
  return { projects, tasks }
}

export class ClassicDirectoryImport {
  private directoryImportGeneration = 0
  private directoryImportSession: ImportSession | null = null

  /** Pick invalidates every previous capability, even when the native picker is cancelled. */
  async pick(win: BrowserWindow): Promise<DirectoryImportPreview | null> {
    this.dispose()
    const generation = this.directoryImportGeneration
    const value = await dialog.showOpenDialog(win, { title: '从已有目录导入（不读取旧聊天）', properties: ['openDirectory'], buttonLabel: '预览目录' })
    if (generation !== this.directoryImportGeneration || win.isDestroyed()) return null
    if (value.canceled || !value.filePaths[0]) return null
    return this.previewDirectoryImport(value.filePaths[0])
  }

  dispose(): void { this.directoryImportSession = null; this.directoryImportGeneration++ }
  confirm(token: unknown, picks: unknown): DirectoryImportResult {
    return this.commitDirectoryImport(token, picks)
  }
  cancel(token: unknown): void { this.cancelDirectoryImport(token) }
  async previewDirectoryImport(root: string): Promise<DirectoryImportPreview> {
    // Starting even an invalid replacement invalidates the previous capability.
    const generation = ++this.directoryImportGeneration
    this.directoryImportSession = null
    const requested = importPath(root)
    const path = importPath(realpathSync(requested))
    const session: ImportSession = { token: randomUUID(), root: path, created: Date.now(), generation, stamps: new Map(), candidates: new Map() }
    importDirectory(resolve(app.getPath('userData')), session.stamps, true)
    importDirectory(store.dataDir(), session.stamps, true)
    // Native dialogs normally supply real spelling; case-insensitive macOS volumes
    // may also accept a differently cased root. Its entire lstat chain still forbids links.
    importDirectory(requested, session.stamps, true, true)
    importDirectory(path, session.stamps, true)
    const registry = importRegistry()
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
        const task = oldTasks[0]
        parentProjectPath = task.project || task.dirOf || task.cwd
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

  cancelDirectoryImport(token: unknown): void {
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
    importDirectory(store.dataDir(), session.stamps, false)
    for (const { row, markers } of session.candidates.values()) {
      importPath(row.path)
      if (!isWithin(session.root, row.path)) throw new Error('候选目录越界。')
      if (importMarkers(row.path).signature !== markers) throw new Error('项目标志已改变，请重新预览。')
    }
  }

  commitDirectoryImport(token: unknown, picks: unknown): DirectoryImportResult {
    const session = this.directoryImportSession
    if (!session || typeof token !== 'string' || token !== session.token) throw new Error('目录导入预览无效，请重新预览。')
    if (!Array.isArray(picks) || picks.length > IMPORT_MAX_ROWS) throw new Error('目录导入选择无效或超过上限。')
    const selected = new Map<string, DirectoryImportKind>()
    for (const pick of picks) {
      if (!record(pick) || Object.keys(pick).some(k => k !== 'id' && k !== 'kind') || typeof pick.id !== 'string' || (pick.kind !== 'project' && pick.kind !== 'task') || selected.has(pick.id)) throw new Error('目录导入选择无效；只接受不透明行编号和角色。')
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
    const registry = importRegistry()
    const projects: { path: string; name: string }[] = []
    const tasks: ClassicImportedTaskMeta[] = []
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
    if (store.myProjects().length + newProjects.length > MAX_PROJECTS || Object.keys(store.allTaskMeta()).length + requestedTasks.length > MAX_TASKS) throw new Error('项目或任务数量已达到上限；此次未导入任何记录。')
    const now = Date.now()
    for (const path of newProjects) {
      projects.push({ path, name: candidateByPath.get(path)!.name })
      result.projectsAdded++
    }
    for (const row of requestedTasks) {
      tasks.push({ id: randomUUID(), cwd: row.path, title: row.name,
        pinned: false, archived: false, unread: false, createdAt: now, updatedAt: now,
        source: 'desk', permissionMode: 'default', model: '', memory: 'task',
        dirMode: 'folder', dirOf: row.parentProjectPath!, dirReadyAt: now,
        classicImport: { kind: 'directory', version: 1 } })
      result.tasksAdded++
    }
    // No filesystem awaits between final verification and atomic metadata rename. persist updates
    // in-memory state only after success; its temporary file lives in userData, never the source.
    try { this.validateDirectoryImport(session) } catch (error) { this.cancelDirectoryImport(token); throw error }
    if (result.projectsAdded || result.tasksAdded) store.importClassicDirectoriesAtomically(projects, tasks)
    session.receipt = receipt
    return result
  }

}

// Engine compatibility seam; the marker's definition lives in shared, not a second schema.
export { isClassicImportedTask } from '@shared/classicDirectoryImport'
