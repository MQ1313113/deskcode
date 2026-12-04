import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createDeskHistory, type LegacySessionBoundary } from './classicHistoryStore'
import { readRegisteredLegacyTranscript } from './stableLegacySession'
import type { TaskMeta } from '@shared/types'

const STATE = 'stable-migration-v1.json'
const MAX_FILE = 64 * 1024 * 1024
const MAX_TOTAL = 256 * 1024 * 1024
const MAX_TRANSCRIPT_TOTAL = 128 * 1024 * 1024
const FIXED_FILES = ['workbench-v1.json', ...['settings', 'tasks', 'projects', 'notifications', 'organize', 'outputs', 'services'].map(n => `data/${n}.json`), 'data/classic-directory-import-journal.json', 'workbench-extras-v1/update-preferences.json', 'workbench-extras-v1/manual-services.json']
const TREES = ['data/memory', 'data/classic-history-v1']
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const pathOK = (v: unknown): v is string => typeof v === 'string' && isAbsolute(v) && !/[\u0000-\u001f\u007f]/.test(v)
const timeOK = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const emptyProjects = () => ({ recent: [], trusted: [], mine: [], hidden: [], names: {}, lastParent: '', ids: {}, moved: [], pinned: [], order: [], prefs: {} })
interface SnapshotEntry { path: string; sha256: string; size: number }
interface Backup { schema: 1; fingerprint: string; files: SnapshotEntry[] }
interface Plan {
  tasks: Record<string, TaskMeta>
  projects: Record<string, any>
  writes: { path: 'data/tasks.json' | 'data/projects.json'; before: string | null; after: string }[]
  legacy: { id: string; origin: LegacySessionBoundary['origin'] }[]
  configDirectory: string
}
interface State { schema: 1; phase: 'prepared' | 'complete'; backup: string; fingerprint: string; plan?: Plan }
export interface StableMigrationResult { backupDirectory: string; migrated: boolean }
export class StableMigrationError extends Error {
  constructor(public readonly code: string, public readonly profileDirectory: string, public readonly backupDirectory?: string) {
    super(`DeskCode 升级数据保护（${code}）：未进入空数据模式。原数据目录：${profileDirectory}。${backupDirectory ? `本地备份：${backupDirectory}。` : '尚未完成备份，原文件不会覆盖。'}请先保留这些本地文件，检查空间、权限或未完成的 .tmp 文件后重新启动；不要删除原任务或项目目录。`)
    this.name = 'StableMigrationError'
  }
}
function exists(file: string): boolean {
  try { lstatSync(file); return true } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e }
}
function ordinaryDirectory(directory: string, create = false): void {
  if (!pathOK(directory)) throw new Error('UNSAFE_DIRECTORY')
  const chain: string[] = []
  for (let p = resolve(directory); ; p = dirname(p)) { chain.unshift(p); if (dirname(p) === p) break }
  for (const p of chain) {
    if (!exists(p) && create) mkdirSync(p, { mode: 0o700 })
    const st = lstatSync(p)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('UNSAFE_DIRECTORY')
  }
}
function bytes(file: string): Buffer {
  ordinaryDirectory(dirname(file))
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE) throw new Error('UNSAFE_FILE')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const before = fstatSync(fd)
    const data = readFileSync(fd)
    const after = fstatSync(fd)
    if (!before.isFile() || before.size !== data.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('SOURCE_CHANGED')
    return data
  } finally { closeSync(fd) }
}
function syncDirectory(directory: string): void {
  let fd: number | undefined
  try { fd = openSync(directory, constants.O_RDONLY); fsyncSync(fd) } catch { /* Windows may not support directory fsync. */ }
  finally { if (fd !== undefined) closeSync(fd) }
}
function atomic(file: string, data: string | Buffer): void {
  if (Buffer.byteLength(data) > MAX_FILE) throw new Error('MIGRATION_FILE_TOO_LARGE')
  ordinaryDirectory(dirname(file), true)
  if (exists(file)) bytes(file)
  const tmp = `${file}.${randomUUID()}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = undefined
    ordinaryDirectory(dirname(file))
    if (exists(file)) bytes(file)
    renameSync(tmp, file); syncDirectory(dirname(file))
  } finally { if (fd !== undefined) closeSync(fd); try { unlinkSync(tmp) } catch { /* renamed */ } }
}
const jsonText = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
function sealed(value: unknown): string { return jsonText({ checksum: hash(JSON.stringify(value)), data: value }) }
function unseal(file: string): any {
  const value = JSON.parse(bytes(file).toString('utf8'))
  if (!record(value) || !record(value.data) || value.checksum !== hash(JSON.stringify(value.data))) throw new Error('CORRUPT_MIGRATION_STATE')
  return value.data
}
function collect(profile: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  let total = 0
  let entries = 0
  const add = (rel: string) => {
    if (!exists(join(profile, rel))) return
    const data = bytes(join(profile, rel)); total += data.length
    if (total > MAX_TOTAL || files.size >= 10_000) throw new Error('BACKUP_TOO_LARGE')
    files.set(rel, data)
  }
  for (const name of FIXED_FILES) { add(name); add(name + '.tmp') }
  // Old workbench writes random exclusive temps. Enumerate only its app-owned parent,
  // never any user project, CLI configuration, browser profile, cache, logs or downloads.
  for (const name of readdirSync(profile)) if (/^workbench-v1\.json\.[a-f0-9-]+\.tmp$/.test(name)) add(name)
  const walk = (rel: string, depth: number) => {
    if (!exists(join(profile, rel))) return
    if (depth > 12) throw new Error('BACKUP_TOO_DEEP')
    ordinaryDirectory(join(profile, rel))
    for (const name of readdirSync(join(profile, rel)).sort()) {
      if (++entries > 10_000) throw new Error('BACKUP_TOO_LARGE')
      const next = `${rel}/${name}`; const st = lstatSync(join(profile, next))
      if (st.isSymbolicLink()) throw new Error('UNSAFE_BACKUP_SOURCE')
      if (st.isDirectory()) walk(next, depth + 1)
      else add(next)
    }
  }
  for (const tree of TREES) walk(tree, 0)
  return new Map([...files].sort(([a], [b]) => a.localeCompare(b)))
}
function verifyBackup(profile: string, name: string, fingerprint: string): Backup {
  if (!/^pre-0\.4\.2-[a-f0-9]{32}$/.test(name)) throw new Error('CORRUPT_BACKUP_REFERENCE')
  const root = join(profile, 'backups', name)
  const value = unseal(join(root, 'manifest.json')) as Backup
  if (value.schema !== 1 || value.fingerprint !== fingerprint || !Array.isArray(value.files) || value.files.length > 10_000 || hash(JSON.stringify(value.files)) !== fingerprint) throw new Error('CORRUPT_BACKUP')
  for (const entry of value.files) {
    if (!record(entry) || typeof entry.path !== 'string' || isAbsolute(entry.path) || entry.path.split(/[\\/]/).some(p => !p || p === '.' || p === '..') || !/^[a-f0-9]{64}$/.test(entry.sha256) || !timeOK(entry.size)) throw new Error('CORRUPT_BACKUP')
    const data = bytes(join(root, 'files', entry.path))
    if (data.length !== entry.size || hash(data) !== entry.sha256) throw new Error('CORRUPT_BACKUP')
  }
  return value
}
function backup(profile: string, files: Map<string, Buffer>): { name: string; fingerprint: string } {
  const entries = [...files].map(([path, data]) => ({ path, size: data.length, sha256: hash(data) }))
  const fingerprint = hash(JSON.stringify(entries))
  const name = `pre-0.4.2-${fingerprint.slice(0, 32)}`
  const root = join(profile, 'backups', name)
  ordinaryDirectory(join(profile, 'backups'), true)
  if (exists(root)) { verifyBackup(profile, name, fingerprint); return { name, fingerprint } }
  const staging = join(profile, 'backups', `.pre-0.4.2-${randomUUID()}.pending`)
  ordinaryDirectory(staging, true)
  for (const [rel, data] of files) atomic(join(staging, 'files', rel), data)
  atomic(join(staging, 'manifest.json'), sealed({ schema: 1, fingerprint, files: entries }))
  // Recheck source bytes after all backup writes; no concurrent old writer may go unnoticed.
  const current = collect(profile)
  if (JSON.stringify([...current].map(([p, d]) => [p, hash(d)])) !== JSON.stringify([...files].map(([p, d]) => [p, hash(d)]))) throw new Error('SOURCE_CHANGED')
  renameSync(staging, root); syncDirectory(dirname(root))
  verifyBackup(profile, name, fingerprint)
  return { name, fingerprint }
}
function parse(files: Map<string, Buffer>, name: string): any {
  const data = files.get(name)
  if (data === undefined) return undefined
  try { return JSON.parse(data.toString('utf8')) } catch { throw new Error('CORRUPT_LEGACY_JSON') }
}
function validateTasks(value: unknown): asserts value is Record<string, TaskMeta> {
  if (!record(value)) throw new Error('INVALID_TASK_INDEX')
  for (const [id, t] of Object.entries(value)) {
    if (!record(t) || id !== t.id || !UUID.test(id) || !(pathOK(t.cwd) || (t.source === 'terminal' && t.cwd === '')) || typeof t.title !== 'string' || !timeOK(t.createdAt) || !timeOK(t.updatedAt) || !['desk', 'terminal'].includes(t.source) || !['default', 'acceptEdits', 'plan', 'bypassPermissions'].includes(t.permissionMode)) throw new Error('INVALID_TASK_INDEX')
  }
}
function validateProjects(value: unknown): asserts value is Record<string, any> {
  if (!record(value) || !['recent', 'trusted', 'mine', 'hidden', 'moved', 'pinned', 'order'].every(k => value[k] === undefined || Array.isArray(value[k])) || !['names', 'ids', 'prefs'].every(k => value[k] === undefined || record(value[k]))) throw new Error('INVALID_PROJECT_INDEX')
  for (const p of value.mine ?? []) if (!record(p) || !pathOK(p.path) || !timeOK(p.addedAt)) throw new Error('INVALID_PROJECT_INDEX')
}
function buildPlan(files: Map<string, Buffer>, profile: string): Plan {
  for (const name of files.keys()) if (name.endsWith('.tmp')) throw new Error('UNRESOLVED_LEGACY_TEMP')
  if (files.has('data/classic-directory-import-journal.json')) throw new Error('UNRESOLVED_DIRECTORY_TRANSACTION')
  // Validate all loaded store files, not only tasks: normal quit must never overwrite bad JSON.
  for (const name of FIXED_FILES) {
    const value = parse(files, name)
    if (value === undefined) continue
    const array = /(?:notifications|manual-services)\.json$/.test(name)
    if (array ? !Array.isArray(value) : !record(value)) throw new Error('INVALID_LEGACY_INDEX')
  }
  const tasks = parse(files, 'data/tasks.json') ?? {}
  validateTasks(tasks)
  const rawProjects = parse(files, 'data/projects.json') ?? {}
  validateProjects(rawProjects)
  const projects: Record<string, any> = { ...emptyProjects(), ...rawProjects }
  // v0.3.7 rename/pin/model operations may persist a terminal annotation with cwd=''.
  // Keep those bytes and metadata, but never guess a cwd or discover a terminal session.
  const legacy: Plan['legacy'] = Object.keys(tasks).filter(id => pathOK(tasks[id].cwd)).map(id => ({ id, origin: 'classic-0.3' }))
  const wb = parse(files, 'workbench-v1.json')
  if (wb !== undefined) {
    if (!record(wb) || wb.schema !== 1 || !['pending', 'kept', 'imported'].includes(wb.legacy) || !Array.isArray(wb.projects) || !Array.isArray(wb.tasks) || wb.projects.length > 200 || wb.tasks.length > 1000) throw new Error('INVALID_WORKBENCH')
    const projectIds = new Map<string, string>()
    for (const p of wb.projects) {
      if (!record(p) || !UUID.test(p.id) || projectIds.has(p.id) || !pathOK(p.path) || typeof p.name !== 'string' || !p.name.trim()) throw new Error('INVALID_WORKBENCH')
      projectIds.set(p.id, p.path)
      if (!projects.mine.some((v: any) => v.path === p.path)) projects.mine.push({ path: p.path, addedAt: 0 })
      // A project explicitly present in 0.4.0 remains visible even if hidden in 0.3.
      projects.hidden = projects.hidden.filter((v: string) => v !== p.path)
      if (!Object.prototype.hasOwnProperty.call(projects.names, p.path)) projects.names[p.path] = p.name
    }
    const seen = new Set<string>()
    for (const t of wb.tasks) {
      if (!record(t) || !UUID.test(t.id) || seen.has(t.id) || !projectIds.has(t.projectId) || !pathOK(t.cwd) || typeof t.title !== 'string' || !t.title.trim() || !['ready', 'stopped'].includes(t.terminalState)) throw new Error('INVALID_WORKBENCH')
      seen.add(t.id)
      if (Object.prototype.hasOwnProperty.call(tasks, t.id)) throw new Error('TASK_ID_CONFLICT')
      const project = projectIds.get(t.projectId)!
      const rel = relative(project, t.cwd)
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) throw new Error('INVALID_WORKBENCH')
      tasks[t.id] = { id: t.id, cwd: t.cwd, title: t.title, project, pinned: false, archived: false, createdAt: 0, updatedAt: 0, source: 'desk', unread: false, permissionMode: 'default', model: '', memory: 'task', dirShared: t.cwd === project, ...(t.cwd === project ? {} : { dirMode: 'folder', dirOf: project }) }
      legacy.push({ id: t.id, origin: 'workbench-0.4' })
    }
  }
  const writes: Plan['writes'] = []
  if (wb !== undefined) {
    for (const [path, value] of [['data/tasks.json', tasks], ['data/projects.json', projects]] as const) {
      const after = jsonText(value); const before = files.get(path)
      if (!before || before.toString('utf8') !== after) writes.push({ path, before: before ? hash(before) : null, after })
    }
  }
  const settings = parse(files, 'data/settings.json') ?? {}
  // Only the explicit directory variable is used. Never load a login shell or tool settings.
  const configured = typeof settings.extraEnv === 'string' ? settings.extraEnv.split(/\r?\n/).map((s: string) => s.match(/^\s*CLAUDE_CONFIG_DIR\s*=\s*(.*?)\s*$/)).filter(Boolean).at(-1)?.[1] : undefined
  const configDirectory = configured || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  if (!pathOK(configDirectory)) throw new Error('INVALID_CLI_CONFIG_REFERENCE')
  if (resolve(configDirectory) === resolve(profile)) throw new Error('INVALID_CLI_CONFIG_REFERENCE')
  return { tasks, projects, writes, legacy, configDirectory }
}
function validateState(value: any): asserts value is State {
  if (!record(value) || value.schema !== 1 || !['prepared', 'complete'].includes(value.phase) || !/^[a-f0-9]{64}$/.test(value.fingerprint) || !/^pre-0\.4\.2-[a-f0-9]{32}$/.test(value.backup)) throw new Error('CORRUPT_MIGRATION_STATE')
  if (value.phase === 'complete') return
  const p = value.plan
  if (!record(p) || !Array.isArray(p.writes) || p.writes.length > 2 || !Array.isArray(p.legacy) || !pathOK(p.configDirectory)) throw new Error('CORRUPT_MIGRATION_STATE')
  validateTasks(p.tasks); validateProjects(p.projects)
  const writes = new Set<string>()
  for (const w of p.writes) {
    if (!record(w) || !['data/tasks.json', 'data/projects.json'].includes(w.path) || writes.has(w.path) || !(w.before === null || /^[a-f0-9]{64}$/.test(w.before)) || typeof w.after !== 'string') throw new Error('CORRUPT_MIGRATION_STATE')
    const expected = w.path === 'data/tasks.json' ? p.tasks : p.projects
    if (w.after !== jsonText(expected)) throw new Error('CORRUPT_MIGRATION_STATE')
    writes.add(w.path)
  }
  for (const t of p.legacy) if (!record(t) || !p.tasks[t.id] || !['classic-0.3', 'workbench-0.4'].includes(t.origin)) throw new Error('CORRUPT_MIGRATION_STATE')
}
function historicalCwds(meta: TaskMeta, projects: Record<string, any>): string[] {
  const out = [meta.cwd]
  for (const m of [...projects.moved].reverse()) {
    if (!record(m) || !pathOK(m.from) || !pathOK(m.to) || !timeOK(m.at) || m.at < meta.createdAt) continue
    for (const cwd of [...out]) if (cwd === m.to || cwd.startsWith(m.to + '/') || cwd.startsWith(m.to + '\\')) out.push(m.from + cwd.slice(m.to.length))
    if (out.length > 32) break
  }
  return out
}
/** Synchronous before ANY writable store, notification recovery, service or updater starts. */
export function prepareStableMigration(profileDirectory: string): StableMigrationResult {
  const profile = resolve(profileDirectory)
  let backupDirectory: string | undefined
  try {
    ordinaryDirectory(profile, true)
    ordinaryDirectory(join(profile, 'data'), true)
    const stateFile = join(profile, 'data', STATE)
    let state: State
    let source: Backup
    if (exists(stateFile)) {
      state = unseal(stateFile); validateState(state)
      backupDirectory = join(profile, 'backups', state.backup)
      if (state.phase === 'complete') return { backupDirectory, migrated: false }
      source = verifyBackup(profile, state.backup, state.fingerprint)
    } else {
      const files = collect(profile)
      const saved = backup(profile, files)
      backupDirectory = join(profile, 'backups', saved.name)
      const plan = buildPlan(files, profile)
      state = { schema: 1, phase: 'prepared', backup: saved.name, fingerprint: saved.fingerprint, plan }
      atomic(stateFile, sealed(state))
      source = verifyBackup(profile, saved.name, saved.fingerprint)
    }
    const plan = state.plan!
    // Restart after a crash accepts ONLY frozen before/after bytes, never a third state.
    for (const entry of source.files) {
      const file = join(profile, entry.path)
      const current = exists(file) ? hash(bytes(file)) : null
      const target = plan.writes.find(w => w.path === entry.path)
      if (current !== entry.sha256 && (!target || current !== hash(target.after))) throw new Error('SOURCE_CHANGED')
    }
    for (const write of plan.writes) {
      const file = join(profile, write.path)
      const current = exists(file) ? hash(bytes(file)) : null
      if (current !== write.before && current !== hash(write.after)) throw new Error('SOURCE_CHANGED')
    }
    const history = createDeskHistory(profile)
    history.listDeskSessions()
    if (history.getDeskHistoryWarnings().length) throw new Error('CORRUPT_APP_HISTORY')
    let transcriptBytes = 0
    for (const item of plan.legacy) {
      const meta = plan.tasks[item.id]
      if (history.getDeskSessionInfo(item.id)) continue
      const transcript = item.origin === 'classic-0.3' ? readRegisteredLegacyTranscript(meta, plan.configDirectory, historicalCwds(meta, plan.projects), MAX_TRANSCRIPT_TOTAL - transcriptBytes) : { messages: [], resumable: false, reason: 'terminal-output-not-persisted', bytesRead: 0 }
      transcriptBytes += transcript.bytesRead
      history.importLegacyDeskSession({ taskId: meta.id, cwd: meta.cwd, title: meta.title, createdAt: meta.createdAt }, transcript.messages, { origin: item.origin, resumable: transcript.resumable, reason: transcript.reason }, meta.updatedAt)
    }
    for (const write of plan.writes) atomic(join(profile, write.path), write.after)
    atomic(stateFile, sealed({ schema: 1, phase: 'complete', backup: state.backup, fingerprint: state.fingerprint }))
    return { backupDirectory, migrated: true }
  } catch (error) {
    if (error instanceof StableMigrationError) throw error
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : (error as NodeJS.ErrnoException)?.code || 'MIGRATION_FAILED'
    throw new StableMigrationError(code, profile, backupDirectory)
  }
}
