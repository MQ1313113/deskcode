import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ExtraArtifact } from '../shared/extras'

const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const SKIP_DIRS = new Set(['node_modules', 'bower_components', 'vendor', 'venv', 'env', '__pycache__', '__pypackages__', 'site-packages', 'target', 'cache', 'caches', 'coverage', 'tmp', 'temp', '$recycle.bin', 'system volume information'])
const MAX_STATE_BYTES = 2 * 1024 * 1024
const MAX_ARTIFACTS = 500
const MAX_RESIDENT_TASKS = 32
const MAX_RESIDENT_ENTRIES = 96000
const HASH_FILE_BYTES = 256 * 1024
const HASH_SCAN_BYTES = 8 * 1024 * 1024
const CACHE_MS = 1000

export interface ArtifactTrackerOptions {
  /** Only a trusted main-process path, never renderer input; primarily for isolated tests. */
  storageDir?: string
  maxEntries?: number
  maxDirectories?: number
  maxDepth?: number
  scanMs?: number
}
export interface ArtifactIdentity { path: string; root: string; device: number; inode: number; rootDevice: number; rootInode: number }
type Fingerprint = { size: number; mtime: number; ctime: number; device: number; inode: number; hash?: string }
type Scan = { entries: Map<string, Fingerprint>; complete: Set<string>; directories: Set<string> }
type Tracked = { id: string; root: string; device: number; inode: number; baseline: Scan; artifacts: Map<string, ExtraArtifact>; active: boolean; recover: boolean; scanned: number; used: number }

function taskId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error('无效的任务编号')
  return value
}
/** Reject all hidden, dependency/cache and credential components, including Windows path syntax. */
export function isArtifactPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || isAbsolute(value) || /[\\:\u0000-\u001f\u007f]/.test(value)) return false
  return value.split('/').every((piece) => piece.length > 0 && piece !== '..' && !piece.startsWith('.') && !SKIP_DIRS.has(piece.toLowerCase()) &&
    !/^deskcode-task-[a-f0-9-]{36}$/i.test(piece) &&
    !/^(?:env(?:\.|$)|settings\.json$|credentials?(?:\.|$)|secrets?(?:\.|$)|auth(?:\.|$)|oauth(?:\.|$)|tokens?(?:\.|$)|kubeconfig(?:\.|$)|service[-_]account(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)|authorized_keys$|known_hosts$)/i.test(piece) &&
    !/(?:secret|credential|private[-_]?key|(?:^|[-_.])(?:api[-_]?key|access[-_]?token|password)(?:[-_.]|$))/i.test(piece) &&
    !/\.(?:pem|key|p12|pfx|ppk|keystore|jks|kdbx|der|p8|p7b|p7c|crt|cer|lock|pyc|pyo|tmp|swp|bak)$/i.test(piece))
}
function fingerprint(info: Stats): Fingerprint { return { size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs, device: info.dev, inode: info.ino } }
function differs(a: Fingerprint, b: Fingerprint): boolean {
  return a.size !== b.size || a.mtime !== b.mtime || a.ctime !== b.ctime || a.device !== b.device || a.inode !== b.inode || (!!a.hash && !!b.hash && a.hash !== b.hash)
}
function serial(scan: Scan) { return { entries: [...scan.entries], complete: [...scan.complete], directories: [...scan.directories] } }
function finite(v: unknown): v is number { return typeof v === 'number' && Number.isFinite(v) && v >= 0 }
function within(root: string, path: string) { const tail = relative(root, path); return tail !== '' && !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`) }

/** Lazy task-local tracking. No startup enumeration, watchers, shell commands, or file-content persistence. */
export class ArtifactTracker {
  private readonly records = new Map<string, Tracked>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly queued = new Map<string, number>()
  private readonly config: Required<Omit<ArtifactTrackerOptions, 'storageDir'>>
  private scanCount = 0
  private readonly scanWaiters: Array<() => void> = []
  private closed = false

  constructor(private readonly options: ArtifactTrackerOptions = {}) {
    const bound = (v: number | undefined, fallback: number, max: number) => Number.isInteger(v) && v! > 0 ? Math.min(v!, max) : fallback
    this.config = { maxEntries: bound(options.maxEntries, 6000, 6000), maxDirectories: bound(options.maxDirectories, 600, 600), maxDepth: bound(options.maxDepth, 10, 10), scanMs: bound(options.scanMs, 1500, 3000) }
  }

  private async directory(): Promise<string> {
    const requested = resolve(this.options.storageDir || join(app.getPath('userData'), 'workbench-artifacts-v1'))
    await mkdir(requested, { recursive: true, mode: 0o700 })
    if (await realpath(requested) !== requested || !(await lstat(requested)).isDirectory()) throw new Error('产物索引目录不是可信普通目录')
    return requested
  }
  private async root(path: string, expected?: Tracked): Promise<Stats> {
    if (typeof path !== 'string' || !isAbsolute(path) || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path) || resolve(path) !== path || await realpath(path) !== path) throw new Error('任务目录已移动或存在符号链接')
    const st = await lstat(path)
    if (!st.isDirectory() || st.isSymbolicLink() || (expected && (path !== expected.root || st.dev !== expected.device || st.ino !== expected.inode))) throw new Error('任务目录已被替换或不匹配')
    return st
  }
  private serialTask<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('产物追踪器已关闭'))
    if ((!this.pending.has(id) && this.pending.size >= MAX_RESIDENT_TASKS) || (this.queued.get(id) || 0) >= 8) return Promise.reject(new Error('产物请求过多，请稍后重试'))
    this.queued.set(id, (this.queued.get(id) || 0) + 1)
    // Coalesce refreshes in list(), but serialize lifecycle changes for the same task.
    const previous = this.pending.get(id) || Promise.resolve()
    const operation = previous.catch(() => undefined).then(action)
    this.pending.set(id, operation)
    void operation.finally(() => {
      const remaining = (this.queued.get(id) || 1) - 1
      if (remaining) this.queued.set(id, remaining); else this.queued.delete(id)
      if (this.pending.get(id) === operation) this.pending.delete(id)
    }).catch(() => undefined)
    return operation
  }
  private trim() {
    let count = [...this.records.values()].reduce((n, r) => n + r.baseline.entries.size, 0)
    for (const record of [...this.records.values()].sort((a, b) => a.used - b.used)) {
      if (this.records.size < MAX_RESIDENT_TASKS && count < MAX_RESIDENT_ENTRIES) break
      if (!record.active && !this.pending.has(record.id)) { this.records.delete(record.id); count -= record.baseline.entries.size }
    }
    if (this.records.size >= MAX_RESIDENT_TASKS || count >= MAX_RESIDENT_ENTRIES) throw new Error('产物追踪已达到内存安全上限，请先停止其他任务')
  }
  private async load(id: string, cwd: string): Promise<Tracked | undefined> {
    const resident = this.records.get(id)
    if (resident) { await this.root(cwd, resident); resident.used = Date.now(); return resident }
    const file = join(await this.directory(), `${id}.json`)
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      const before = await lstat(file)
      if (!before.isFile() || before.isSymbolicLink()) throw new Error('产物索引不是普通文件')
      handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_STATE_BYTES || info.ino !== before.ino || info.dev !== before.dev) throw new Error('产物索引超限或已被替换')
      const value = JSON.parse(await handle.readFile('utf8'))
      if (value?.schema !== 1 || value.id !== id || value.root !== cwd || !finite(value.device) || !finite(value.inode) || !Array.isArray(value.baseline?.entries) || value.baseline.entries.length > 6000 || !Array.isArray(value.baseline.complete) || value.baseline.complete.length > 600 || !Array.isArray(value.baseline.directories) || value.baseline.directories.length > 6000 || !Array.isArray(value.artifacts) || value.artifacts.length > MAX_ARTIFACTS) throw new Error('产物索引格式无效或任务目录不匹配')
      const entries = new Map<string, Fingerprint>()
      for (const entry of value.baseline.entries) {
        if (!Array.isArray(entry) || !isArtifactPath(entry[0]) || !entry[1] || !['size', 'mtime', 'ctime', 'device', 'inode'].every((k) => finite(entry[1][k])) || (entry[1].hash !== undefined && !/^[a-f0-9]{64}$/.test(entry[1].hash))) throw new Error('产物基线格式无效')
        entries.set(entry[0], entry[1])
      }
      const complete = new Set<string>()
      for (const dir of value.baseline.complete) { if (dir !== '' && !isArtifactPath(dir)) throw new Error('产物目录格式无效'); complete.add(dir) }
      const directories = new Set<string>()
      for (const dir of value.baseline.directories) { if (!isArtifactPath(dir)) throw new Error('产物目录格式无效'); directories.add(dir) }
      const artifacts = new Map<string, ExtraArtifact>()
      for (const artifact of value.artifacts) {
        if (!isArtifactPath(artifact?.path) || !['added', 'modified'].includes(artifact.change)) throw new Error('产物记录格式无效')
        artifacts.set(artifact.path, { path: artifact.path, name: basename(artifact.path), change: artifact.change })
      }
      const record: Tracked = { id, root: cwd, device: value.device, inode: value.inode, baseline: { entries, complete, directories }, artifacts, active: false, recover: value.running === true, scanned: 0, used: Date.now() }
      await this.root(cwd, record)
      this.trim()
      this.records.set(id, record)
      return record
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    } finally { await handle?.close() }
  }
  private async save(record: Tracked) {
    const dir = await this.directory()
    const file = join(dir, `${record.id}.json`)
    const text = JSON.stringify({ schema: 1, id: record.id, root: record.root, device: record.device, inode: record.inode, baseline: serial(record.baseline), artifacts: [...record.artifacts.values()], running: record.active || record.recover }) + '\n'
    if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error('产物索引超出安全大小上限')
    const tmp = join(dir, `${record.id}.${randomUUID()}.tmp`)
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(text, 'utf8')
      await handle.sync()
      await handle.close()
      try { const st = await lstat(file); if (!st.isFile() || st.isSymbolicLink()) throw new Error('拒绝覆盖非普通产物索引') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (await realpath(dir) !== dir) throw new Error('产物索引目录已变化')
      await rename(tmp, file)
    } finally { await handle.close(); await unlink(tmp).catch(() => undefined) }
  }
  private async scan(record: Tracked): Promise<Scan> {
    if (this.scanCount >= 2) await new Promise<void>((done) => this.scanWaiters.push(done))
    else this.scanCount++
    try {
      await this.root(record.root, record)
      const result: Scan = { entries: new Map(), complete: new Set(), directories: new Set() }
      const queue = [{ path: '', depth: 0 }]
      const deadline = Date.now() + this.config.scanMs
      let visited = 0, directories = 0, hashed = 0
      while (queue.length && visited < this.config.maxEntries && directories < this.config.maxDirectories && Date.now() < deadline) {
        const next = queue.shift()!
        const path = join(record.root, next.path)
        let dir: Awaited<ReturnType<typeof opendir>> | undefined
        try {
          if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) continue
          dir = await opendir(path)
          directories++
          let complete = true
          while (true) {
            if (visited >= this.config.maxEntries || Date.now() >= deadline) { complete = false; break }
            const entry = await dir.read()
            if (!entry) break
            visited++
            const rel = next.path ? `${next.path}/${entry.name}` : entry.name
            if (!isArtifactPath(rel) || entry.isSymbolicLink()) continue
            const file = join(record.root, rel)
            // Check canonical identity before touching each child; never traverse a replaced parent.
            if (await realpath(path) !== path) { complete = false; break }
            const info = await lstat(file)
            if (info.isSymbolicLink()) continue
            if (info.isDirectory()) { result.directories.add(rel); if (next.depth < this.config.maxDepth) queue.push({ path: rel, depth: next.depth + 1 }); continue }
            if (!info.isFile() || info.nlink > 1 || await realpath(file) !== file) continue
            const mark = fingerprint(info)
            if (info.size <= HASH_FILE_BYTES && hashed + info.size <= HASH_SCAN_BYTES) {
              const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
              try {
                const actual = await handle.stat()
                if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size || actual.nlink > 1 || await realpath(file) !== file) continue
                const buffer = Buffer.alloc(info.size)
                let bytes = 0
                while (bytes < buffer.length && Date.now() < deadline) {
                  const read = await handle.read(buffer, bytes, buffer.length - bytes, bytes)
                  if (!read.bytesRead) break
                  bytes += read.bytesRead
                }
                hashed += bytes
                const after = await handle.stat()
                if (differs(mark, fingerprint(after))) continue
                if (bytes === buffer.length) mark.hash = createHash('sha256').update(buffer).digest('hex')
              } finally { await handle.close() }
            }
            result.entries.set(rel, mark)
          }
          if (complete) result.complete.add(next.path)
        } catch { /* Unreadable or changing subtrees are never declared complete. */ }
        finally { await dir?.close().catch(() => undefined) }
      }
      await this.root(record.root, record)
      return result
    } finally {
      const waiter = this.scanWaiters.shift()
      if (waiter) waiter()
      else this.scanCount--
    }
  }
  private wasAbsent(scan: Scan, path: string): boolean {
    const pieces = path.split('/')
    while (pieces.length) {
      const child = pieces.join('/')
      pieces.pop()
      if (scan.complete.has(pieces.join('/'))) return !scan.entries.has(child) && !scan.directories.has(child)
      // An existing but unscanned/truncated directory must never establish a new-file claim.
      if (scan.directories.has(child)) return false
    }
    return false
  }
  private async eligible(record: Tracked, path: string): Promise<ArtifactIdentity> {
    if (!isArtifactPath(path) || !record.artifacts.has(path)) throw new Error('该路径不是此任务的可预览产物')
    await this.root(record.root, record)
    const actual = join(record.root, path)
    if (!within(record.root, actual) || await realpath(actual) !== actual) throw new Error('拒绝路径逃逸或符号链接产物')
    const info = await lstat(actual)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error('产物不是普通独立文件')
    return { path: actual, root: record.root, device: info.dev, inode: info.ino, rootDevice: record.device, rootInode: record.inode }
  }
  private async existing(record: Tracked): Promise<void> {
    for (const path of record.artifacts.keys()) {
      try { await this.eligible(record, path) } catch { record.artifacts.delete(path) }
    }
  }
  private async refresh(record: Tracked, force = false) {
    if (!record.active || (!force && Date.now() - record.scanned < CACHE_MS)) return
    const scan = await this.scan(record)
    for (const [path, now] of scan.entries) {
      const before = record.baseline.entries.get(path)
      const previous = record.artifacts.get(path)
      const change = before ? differs(before, now) ? 'modified' : undefined : this.wasAbsent(record.baseline, path) ? 'added' : undefined
      if (change && record.artifacts.size < MAX_ARTIFACTS) record.artifacts.set(path, { path, name: basename(path), change: previous?.change === 'added' ? 'added' : change })
    }
    await this.existing(record)
    record.scanned = Date.now()
    await this.save(record)
  }
  private async recover(record: Tracked) {
    if (!record.recover) return
    record.active = true
    try { await this.refresh(record, true) } finally { record.active = false }
    record.recover = false
    await this.save(record)
  }
  /** Must complete BEFORE a tool/shell is launched. Subsequent runs retain previous valid artifacts. */
  begin(value: string, cwd: string): Promise<void> {
    const id = taskId(value)
    return this.serialTask(id, async () => {
      const info = await this.root(cwd)
      let record = await this.load(id, cwd)
      if (record) await this.recover(record)
      if (record?.active) await this.refresh(record, true)
      if (!record) { this.trim(); record = { id, root: cwd, device: info.dev, inode: info.ino, baseline: { entries: new Map(), complete: new Set(), directories: new Set() }, artifacts: new Map(), active: false, recover: false, scanned: 0, used: Date.now() } }
      await this.existing(record)
      record.baseline = await this.scan(record)
      record.scanned = 0
      record.used = Date.now()
      record.active = true
      await this.save(record)
      this.records.set(id, record)
    })
  }
  /** cwd is independently checked by WorkbenchStore at the IPC boundary, never supplied by UI. */
  list(value: string, cwd: string): Promise<ExtraArtifact[]> {
    const id = taskId(value)
    return this.serialTask(id, async () => {
      const record = await this.load(id, cwd)
      if (!record) return []
      await this.recover(record)
      await this.refresh(record)
      if (!record.active) await this.existing(record)
      return [...record.artifacts.values()].sort((a, b) => a.path.localeCompare(b.path)).map((a) => ({ ...a }))
    })
  }
  authorize(value: string, cwd: string, path: string): Promise<ArtifactIdentity> {
    const id = taskId(value)
    return this.serialTask(id, async () => {
      const record = await this.load(id, cwd)
      if (!record) throw new Error('任务没有已记录产物')
      await this.recover(record)
      await this.refresh(record)
      return this.eligible(record, path)
    })
  }
  finish(value: string): Promise<void> {
    const id = taskId(value)
    return this.serialTask(id, async () => {
      const record = this.records.get(id)
      if (!record) return
      await this.refresh(record, true)
      record.active = false
      record.used = Date.now()
      await this.save(record)
    })
  }
  remove(value: string): Promise<void> {
    const id = taskId(value)
    return this.serialTask(id, async () => {
      await unlink(join(await this.directory(), `${id}.json`)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error })
      this.records.delete(id)
    })
  }
  async dispose(): Promise<void> {
    if (this.closed) return
    await Promise.allSettled([...this.records.values()].filter((r) => r.active).map((r) => this.finish(r.id)))
    await Promise.allSettled([...this.pending.values()])
    this.closed = true
    this.records.clear()
  }
}
