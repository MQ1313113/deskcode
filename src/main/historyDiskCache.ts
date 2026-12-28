import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { HistoryPageBackend, HistorySnapshot } from './historyPages'
import { parseHistoryJSON, stringifyHistoryJSON } from './historyWork'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const safeRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const missing = (error: any) => error?.code === 'ENOENT'

/** 可丢弃的展示派生物。原始日志、分支合并及校验始终由原存档模块负责。 */
export class HistoryDiskCache implements HistoryPageBackend {
  private leases = new Set<string>()
  private superseded = new Set<string>()
  private failed = new Set<string>()
  private generations = new Map<string, string>()
  private bodies = new Map<string, string>()
  private deleted = new Set<string>()
  private operations = new Map<string, Set<Promise<unknown>>>()
  constructor(private readonly rootPath: string | (() => string), readonly source: (taskId: string) => Promise<string>) {}
  private get root(): string { return typeof this.rootPath === 'string' ? this.rootPath : this.rootPath() }
  private prefix(taskId: string): string { return hash(JSON.stringify([taskId])) + '.' }
  private pointer(taskId: string, identity: string): string { return join(this.root, this.prefix(taskId) + hash(JSON.stringify([taskId, identity])) + '.index.json') }
  private body(taskId: string, revision: string): string { return join(this.root, this.prefix(taskId) + revision + '.rows') }
  private active(taskId: string): void { if (this.deleted.has(taskId)) throw new Error('任务已删除，派生缓存写入已撤销') }
  private async track<T>(taskId: string, operation: () => Promise<T>): Promise<T> {
    this.active(taskId)
    const jobs = this.operations.get(taskId) ?? new Set<Promise<unknown>>()
    this.operations.set(taskId, jobs)
    const work = operation()
    jobs.add(work)
    return work.finally(() => { jobs.delete(work); if (!jobs.size) this.operations.delete(taskId) })
  }
  /** 文件归属不依赖可损坏的索引；包括旧游标正文、失败证据及在途临时文件。 */
  async remove(taskId: string): Promise<void> {
    this.deleted.add(taskId)
    await Promise.allSettled([...(this.operations.get(taskId) ?? [])])
    if (!await this.directory()) return
    const entries = await fs.readdir(this.root), files = new Set<string>()
    for (const name of entries) {
      if (name.startsWith(this.prefix(taskId))) { files.add(name); continue }
      // 兼容本次未发布实现之前的平铺索引；只按校验通过的任务归属删除，不猜测其它任务。
      if (!/^[a-f\d]{64}\.index\.json$/.test(name)) continue
      let handle: fs.FileHandle | undefined
      try {
        handle = await this.regular(join(this.root, name))
        const envelope = await parseHistoryJSON(await handle.readFile('utf8'))
        if (envelope?.version !== 1 || typeof envelope.payload !== 'string' || envelope.checksum !== hash(envelope.payload)) continue
        const data = await parseHistoryJSON(envelope.payload)
        if (data.taskId !== taskId || !safeRevision(data.revision) || typeof data.identity !== 'string' ||
            name !== hash(JSON.stringify([taskId, data.identity])) + '.index.json') continue
        files.add(name); files.add(data.revision + '.rows')
        for (const candidate of entries) if (candidate.startsWith(name + '.')) files.add(candidate)
      } catch (error) { if (!missing(error)) console.error('[history] 未采用不可验证的旧派生索引归属', error) }
      finally { await handle?.close() }
    }
    for (const name of files) await fs.unlink(join(this.root, name)).catch(error => { if (!missing(error)) throw error })
    for (const [key, revision] of this.generations) if (JSON.parse(key)[0] === taskId) {
      this.generations.delete(key); this.leases.delete(revision); this.superseded.delete(revision); this.failed.delete(revision)
    }
    for (const [revision, file] of this.bodies) if (file === this.body(taskId, revision)) {
      this.bodies.delete(revision); this.leases.delete(revision); this.superseded.delete(revision); this.failed.delete(revision)
    }
  }
  retained(snapshot: HistorySnapshot): void { if (snapshot.disk) this.leases.add(snapshot.revision) }
  released(snapshot: HistorySnapshot): void { this.leases.delete(snapshot.revision); this.collect(snapshot.revision) }
  private collect(revision: string): void {
    if (!safeRevision(revision) || this.leases.has(revision) || !this.superseded.has(revision) || this.failed.has(revision)) return
    this.superseded.delete(revision)
    // 仅删除已替代且无有效游标租约的派生正文，不触碰原始日志或损坏证据。
    const file = this.bodies.get(revision)
    this.bodies.delete(revision)
    if (file) void fs.unlink(file).catch(error => { if (!missing(error)) console.error('[history] 清理旧派生页失败', error) })
  }
  private async preserveIndex(file: string): Promise<void> {
    try {
      const stat = await fs.lstat(file)
      if (stat.isFile() && !stat.isSymbolicLink()) await fs.copyFile(file, file + '.invalid-' + randomUUID(), constants.COPYFILE_EXCL)
    } catch (error) { if (!missing(error)) console.error('[history] 保存失败派生索引证据失败；原件未修改', error) }
  }
  private async priorGeneration(snapshot: HistorySnapshot): Promise<string | undefined> {
    const known = this.generations.get(snapshot.key)
    if (known) return known
    let handle: fs.FileHandle | undefined
    try {
      handle = await this.regular(this.pointer(snapshot.taskId, snapshot.identity))
      const envelope = await parseHistoryJSON(await handle.readFile('utf8'))
      if (envelope?.version !== 1 || typeof envelope.payload !== 'string' || envelope.checksum !== hash(envelope.payload)) throw new Error('旧派生索引校验失败')
      const data = await parseHistoryJSON(envelope.payload)
      if (data.taskId === snapshot.taskId && data.identity === snapshot.identity && safeRevision(data.revision)) {
        this.bodies.set(data.revision, this.body(snapshot.taskId, data.revision))
        return data.revision
      }
    } catch (error) { if (!missing(error)) await this.preserveIndex(this.pointer(snapshot.taskId, snapshot.identity)) }
    finally { await handle?.close() }
  }
  private async directory(create = false): Promise<boolean> {
    if (create) await fs.mkdir(this.root, { recursive: true, mode: 0o700 })
    try {
      const stat = await fs.lstat(this.root)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('派生分页目录不是普通目录')
      return true
    } catch (error) { if (!create && missing(error)) return false; throw error }
  }
  private async regular(file: string): Promise<fs.FileHandle> {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('派生分页文件不是普通文件')
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat()
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || stat.size !== opened.size || stat.mtimeMs !== opened.mtimeMs || stat.ctimeMs !== opened.ctimeMs) {
      await handle.close(); throw new Error('派生分页文件在打开时发生变化')
    }
    return handle
  }
  async measure(row: any): Promise<number> {
    const queue = [row]
    let large = false, count = 0
    while (queue.length) {
      const value = queue.pop()
      if ((typeof value === 'string' && value.length > 64 * 1024) || (Array.isArray(value) && value.length > 128) || ++count > 256) { large = true; break }
      if (value && typeof value === 'object') for (const key of Object.keys(value)) queue.push(value[key])
    }
    return Buffer.byteLength(large ? await stringifyHistoryJSON(row) : JSON.stringify(row), 'utf8')
  }
  read(taskId: string, identity: string, source: string): Promise<HistorySnapshot | undefined> {
    return this.track(taskId, async () => {
      try { return await this.readVerified(taskId, identity, source) }
      catch (error) { if (!this.deleted.has(taskId)) await this.preserveIndex(this.pointer(taskId, identity)); throw error }
    })
  }
  private async readVerified(taskId: string, identity: string, source: string): Promise<HistorySnapshot | undefined> {
    if (!await this.directory()) return
    let handle: fs.FileHandle
    try { handle = await this.regular(this.pointer(taskId, identity)) } catch (error) { if (missing(error)) return; throw error }
    let envelope: any
    try { envelope = await parseHistoryJSON(await handle.readFile('utf8')) } finally { await handle.close() }
    if (envelope?.version !== 1 || typeof envelope.payload !== 'string' || envelope.checksum !== hash(envelope.payload)) throw new Error('派生索引校验失败；已保留原文件')
    const data = await parseHistoryJSON(envelope.payload) as HistorySnapshot
    if (data.taskId !== taskId || data.identity !== identity) return
    this.active(taskId)
    if (safeRevision(data.revision)) {
      this.generations.set(JSON.stringify([taskId, identity]), data.revision)
      this.bodies.set(data.revision, this.body(taskId, data.revision))
    }
    if (data.source !== source) return
    if (!safeRevision(data.revision) || data.rows !== undefined || !Array.isArray(data.groups) || !Array.isArray(data.users) || !Array.isArray(data.warnings) ||
        data.key !== JSON.stringify([taskId, identity]) || !Number.isSafeInteger(data.total) || data.total < 0 || !data.disk || !Array.isArray(data.disk.groups) || data.groups.length !== data.disk.groups.length) throw new Error('派生索引结构无效')
    data.disk.file = this.body(taskId, data.revision) // 绝不相信磁盘索引中的路径。
    let end = 0, offset = 0
    for (let i = 0; i < data.groups.length; i++) {
      if (i % 128 === 0) await tick()
      const group = data.groups[i], disk = data.disk.groups[i]
      if (group.start !== end || !Number.isSafeInteger(group.end) || group.end <= group.start || group.end > data.total ||
          !Number.isFinite(group.bytes) || group.bytes < 0 || !Number.isSafeInteger(group.turns) || group.turns < 0 ||
          disk.offset !== offset || !Number.isSafeInteger(disk.length) || disk.length <= 0 || !/^[a-f\d]{64}$/.test(disk.checksum)) throw new Error('派生索引范围无效')
      end = group.end; offset += disk.length
    }
    if (end !== data.total) throw new Error('派生索引消息总数无效')
    for (const mapping of [data.userGroups, data.targetGroups, data.rowGroups]) if (mapping !== undefined) {
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error('派生身份映射无效')
      let checked = 0
      for (const value of Object.values(mapping)) {
        if (++checked % 256 === 0) await tick()
        if (!Number.isSafeInteger(value) || value < 0 || value >= data.groups.length) throw new Error('派生身份映射范围无效')
      }
    }
    const rows = await this.regular(data.disk.file)
    try { if ((await rows.stat()).size !== offset) throw new Error('派生正文长度与索引不一致') } finally { await rows.close() }
    return data
  }
  write(snapshot: HistorySnapshot): Promise<HistorySnapshot> {
    return this.track(snapshot.taskId, () => this.writeSnapshot(snapshot))
  }
  private async writeSnapshot(snapshot: HistorySnapshot): Promise<HistorySnapshot> {
    await this.directory(true)
    if (!snapshot.rows || !safeRevision(snapshot.revision)) throw new Error('派生缓存没有完整输入')
    const previous = await this.priorGeneration(snapshot)
    this.active(snapshot.taskId)
    const file = this.body(snapshot.taskId, snapshot.revision), temp = file + '.' + randomUUID() + '.tmp'
    this.bodies.set(snapshot.revision, file)
    const handle = await fs.open(temp, 'wx', 0o600)
    const entries: NonNullable<HistorySnapshot['disk']>['groups'] = []
    let offset = 0
    try {
      for (const group of snapshot.groups) {
        const text = await stringifyHistoryJSON(snapshot.rows.slice(group.start, group.end))
        this.active(snapshot.taskId)
        const bytes = Buffer.from(text, 'utf8')
        await handle.writeFile(bytes)
        entries.push({ offset, length: bytes.length, checksum: hash(bytes) }); offset += bytes.length
        await tick()
      }
      await handle.sync()
    } finally { await handle.close() }
    // 同一 revision 永不覆写。失败临时文件原样保留供诊断，不触碰任何源存档。
    this.active(snapshot.taskId)
    await fs.rename(temp, file)
    const { rows: _rows, ...metadata } = snapshot
    const data: HistorySnapshot = { ...metadata, disk: { file, groups: entries } }
    const payload = await stringifyHistoryJSON(data)
    const encoded = await stringifyHistoryJSON({ version: 1, checksum: hash(payload), payload })
    const pointer = this.pointer(snapshot.taskId, snapshot.identity), pending = pointer + '.' + randomUUID() + '.tmp'
    this.active(snapshot.taskId)
    const index = await fs.open(pending, 'wx', 0o600)
    try { await index.writeFile(encoded, 'utf8'); await index.sync() } finally { await index.close() }
    this.active(snapshot.taskId)
    await fs.rename(pending, pointer)
    this.generations.set(snapshot.key, snapshot.revision)
    if (previous && previous !== snapshot.revision) { this.superseded.add(previous); this.collect(previous) }
    return data
  }
  rows(snapshot: HistorySnapshot, first: number, end: number): Promise<any[]> {
    return this.track(snapshot.taskId, () => this.readRows(snapshot, first, end))
  }
  private async readRows(snapshot: HistorySnapshot, first: number, end: number): Promise<any[]> {
    if (first === end) return []
    await this.directory()
    if (!snapshot.disk || !safeRevision(snapshot.revision)) throw new Error('派生正文索引不可用')
    const handle = await this.regular(this.body(snapshot.taskId, snapshot.revision))
    const result: any[] = []
    try {
      for (let i = first; i < end; i++) {
        const entry = snapshot.disk.groups[i], bytes = Buffer.alloc(entry.length)
        let read = 0
        while (read < bytes.length) {
          const chunk = await handle.read(bytes, read, bytes.length - read, entry.offset + read)
          if (!chunk.bytesRead) throw new Error('派生正文不完整；保留源存档，请刷新重建')
          read += chunk.bytesRead
        }
        if (hash(bytes) !== entry.checksum) throw new Error('派生正文校验失败；保留失败文件，请刷新重建')
        const rows = await parseHistoryJSON(bytes.toString('utf8'))
        if (!Array.isArray(rows) || rows.length !== snapshot.groups[i].end - snapshot.groups[i].start) throw new Error('派生正文消息范围不一致')
        for (const row of rows) result.push(row)
      }
    } catch (error) { this.failed.add(snapshot.revision); throw error
    } finally { await handle.close() }
    return result
  }
}
