import { app } from 'electron'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

// 独立展示存档，不参与 SDK 上下文，也不扫描或修改 Claude 原始日志。
// 每个会话一个 UUID.jsonl：首个 checkpoint 原子发布，之后只追加已校验的事务。
// 不做按时间、条数或大小的自动清理；只有显式 delete 才会删除记录。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TYPES = new Set(['user', 'assistant', 'result', 'system'])
type Row = Record<string, any>
type Code = 'ARCHIVE_INVALID_SESSION' | 'ARCHIVE_INVALID_MESSAGE' | 'ARCHIVE_CONFLICT' | 'ARCHIVE_CORRUPT' | 'ARCHIVE_IO'
type ArchiveError = Error & { code: Code; sessionId: string; cause?: unknown }
interface State {
  rows: Row[]
  index: Map<string, number>
  sequence: number
  checksum: string
  stat: fs.Stats
}
interface Transaction {
  version: 1
  sessionId: string
  sequence: number
  previous: string | null
  kind: 'checkpoint' | 'message'
  rows?: Row[]
  message?: Row
}

// 运行时消息最终写入仍同步 fsync；历史读取使用 promises，逐批让出事件循环。
// 显式读取重新验证全部内容；合并可复用指纹未变化的已验证状态，提交前再次检查。
const cache = new Map<string, State>()
const pendingArchives = new Set<Promise<any[]>>()
const deleteEpochs = new Map<string, number>()
const yieldArchive = () => new Promise<void>(resolve => setImmediate(resolve))
interface ArchiveJSONCodec {
  parse(text: string): Promise<any>
  stringify(value: any): Promise<string>
  canonical(value: any): Promise<string>
}
let jsonCodec: ArchiveJSONCodec | undefined
/** 主进程注入 CPU worker；同步运行时落盘路径不变。 */
export function configureArchiveJSON(codec: ArchiveJSONCodec): void { jsonCodec = codec }
function heavy(value: any): boolean {
  const queue = [value]
  let count = 0
  while (queue.length) {
    const item = queue.pop()
    if (typeof item === 'string' && item.length > 64 * 1024) return true
    if (item && typeof item === 'object') {
      if (Array.isArray(item) && item.length > 128) return true
      if (++count > 128) return true
      for (const key of Object.keys(item)) queue.push(item[key])
    }
  }
  return false
}
const stringifyAsync = (value: any) => jsonCodec && heavy(value) ? jsonCodec.stringify(value) : Promise.resolve(JSON.stringify(value))
const canonicalAsync = (value: any) => jsonCodec && heavy(value) ? jsonCodec.canonical(value) : Promise.resolve(canonical(value))
async function copyAsync<T>(value: T): Promise<T> {
  if (!jsonCodec || !heavy(value)) return copy(value)
  return jsonCodec.parse(await jsonCodec.stringify(value))
}
function failure(code: Code, sid: string, message: string, cause?: unknown): ArchiveError {
  return Object.assign(new Error(`会话存档 ${sid}：${message}`), { code, sessionId: sid, cause })
}
function sessionId(sid: string): string {
  if (typeof sid !== 'string' || !UUID.test(sid)) throw failure('ARCHIVE_INVALID_SESSION', String(sid), '会话编号不是有效 UUID')
  return sid.toLowerCase()
}
function isCode(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code
}
function statOrMissing(path: string): fs.Stats | undefined {
  try { return fs.lstatSync(path) } catch (error) {
    if (isCode(error, 'ENOENT')) return undefined
    throw error
  }
}
function location(sid: string, create: boolean): string {
  let dir = app.getPath('userData')
  for (const child of ['data', 'conversations']) {
    dir = join(dir, child)
    let stat = statOrMissing(dir)
    if (!stat && create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) {
        if (!isCode(error, 'EEXIST')) throw error
      }
      stat = statOrMissing(dir)
    }
    // userData 是应用提供的可信根；其下两级目录不允许被软链接重定向。
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw failure('ARCHIVE_IO', sid, `存档目录不是普通目录：${dir}`)
  }
  return join(dir, `${sid}.jsonl`)
}
function guard<T>(sid: string, action: () => T): T {
  try { return action() } catch (error) {
    if (error instanceof Error && 'sessionId' in error && 'code' in error) throw error
    throw failure('ARCHIVE_IO', sid, '本地读写失败；原有日志不会被清空或自动修复', error)
  }
}
async function guardAsync<T>(sid: string, action: () => Promise<T>): Promise<T> {
  try { return await action() } catch (error) {
    if (error instanceof Error && 'sessionId' in error && 'code' in error) throw error
    throw failure('ARCHIVE_IO', sid, '本地读写失败；原有日志不会被清空或自动修复', error)
  }
}
async function statOrMissingAsync(path: string): Promise<fs.Stats | undefined> {
  try { return await fs.promises.lstat(path) } catch (error) {
    if (isCode(error, 'ENOENT')) return undefined
    throw error
  }
}
async function readLocation(sid: string): Promise<string> {
  let dir = app.getPath('userData')
  for (const child of ['data', 'conversations']) {
    dir = join(dir, child)
    const stat = await statOrMissingAsync(dir)
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw failure('ARCHIVE_IO', sid, `存档目录不是普通目录：${dir}`)
  }
  return join(dir, `${sid}.jsonl`)
}
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
function canonical(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
}
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
function key(row: Row): string {
  return typeof row.uuid === 'string' && UUID.test(row.uuid) ? 'uuid:' + row.uuid.toLowerCase() : 'value:' + digest(canonical(row))
}
function eligible(row: any): boolean {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !TYPES.has(row.type)) return false
  if (row.isSidechain || row.isSideChain || row.is_sidechain || row.parent_tool_use_id || row.parent_agent_id || row.teamName || row.team_name) return false
  const boundary = row.type === 'system' && (row.subtype ?? row.message?.subtype) === 'compact_boundary'
  // 内部压缩摘要和元数据不能冒充用户正文；真正的压缩边界仍需展示并可作为锚点。
  return boundary || !(row.isCompactSummary || row.is_compact_summary || row.isMeta || row.is_meta || row.isVisibleInTranscriptOnly)
}
function normalize(sid: string, raw: any, copied = false): Row | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.type !== 'string') {
    throw failure('ARCHIVE_INVALID_MESSAGE', sid, '消息必须是带 type 的对象')
  }
  // 流增量、子代理侧链及其它非完整消息既不落盘，也不能成为历史合并锚点。
  if (!eligible(raw)) return null
  for (const field of ['session_id', 'sessionId']) {
    if (raw[field] !== undefined && raw[field] !== null && (typeof raw[field] !== 'string' || raw[field].toLowerCase() !== sid)) {
      throw failure('ARCHIVE_INVALID_MESSAGE', sid, '消息所属会话与存档编号不一致')
    }
  }
  if (raw.uuid !== undefined && (typeof raw.uuid !== 'string' || !UUID.test(raw.uuid))) {
    throw failure('ARCHIVE_INVALID_MESSAGE', sid, '消息 UUID 无效；不能作为存档身份')
  }
  if ((raw.type === 'user' || raw.type === 'assistant') &&
      (!raw.message || typeof raw.message !== 'object' || (!Array.isArray(raw.message.content) && typeof raw.message.content !== 'string'))) {
    throw failure('ARCHIVE_INVALID_MESSAGE', sid, 'user/assistant 必须包含完整 message.content')
  }
  let row: Row
  try { row = copied ? raw : copy(raw) } catch (error) { throw failure('ARCHIVE_INVALID_MESSAGE', sid, '消息不能无损序列化为 JSON', error) }
  row.session_id = sid
  if (row.uuid) row.uuid = row.uuid.toLowerCase()
  return row
}
const WRAPPERS = new Set(['uuid', 'session_id', 'sessionId', 'timestamp', 'parent_tool_use_id', 'parent_agent_id', 'isSidechain', 'isSideChain', 'is_sidechain', 'isMeta', 'is_meta', 'isCompactSummary', 'is_compact_summary', 'isVisibleInTranscriptOnly'])
function compatible(sid: string, old: Row, incoming: Row): Row {
  // 同 UUID 不是任意改写内容的许可。SDK 历史可能省略运行时字段，但共同载荷必须一致。
  const compare = (a: Row, b: Row, ignored: Set<string>) => {
    for (const field of Object.keys(a)) {
      if (!ignored.has(field) && a[field] !== undefined && b[field] !== undefined && canonical(a[field]) !== canonical(b[field])) {
        throw failure('ARCHIVE_CONFLICT', sid, `同 UUID 消息载荷冲突：${old.uuid ?? '(无 UUID)'} / ${field}`)
      }
    }
  }
  compare(old, incoming, new Set([...WRAPPERS, 'message']))
  if (old.message != null && incoming.message != null) {
    if (typeof old.message === 'object' && typeof incoming.message === 'object') {
      // usage、stop_reason 是 SDK 运行时与历史投影的观测元数据，不是正文身份。
      compare(old.message, incoming.message, new Set(['usage', 'stop_reason', 'stop_sequence']))
    } else if (canonical(old.message) !== canonical(incoming.message)) {
      throw failure('ARCHIVE_CONFLICT', sid, `同 UUID 消息正文冲突：${old.uuid}`)
    }
  }
  const merged = { ...incoming, ...old }
  if (old.message && incoming.message && typeof old.message === 'object' && typeof incoming.message === 'object' && !Array.isArray(old.message) && !Array.isArray(incoming.message)) {
    merged.message = { ...incoming.message, ...old.message }
  }
  return merged
}
async function compatibleAsync(sid: string, old: Row, incoming: Row): Promise<Row> {
  if (!jsonCodec || (!heavy(old) && !heavy(incoming))) return compatible(sid, old, incoming)
  const compare = async (a: Row, b: Row, ignored: Set<string>) => {
    for (const field of Object.keys(a)) {
      if (!ignored.has(field) && a[field] !== undefined && b[field] !== undefined && await canonicalAsync(a[field]) !== await canonicalAsync(b[field])) {
        throw failure('ARCHIVE_CONFLICT', sid, `同 UUID 消息载荷冲突：${old.uuid ?? '(无 UUID)'} / ${field}`)
      }
    }
  }
  await compare(old, incoming, new Set([...WRAPPERS, 'message']))
  if (old.message != null && incoming.message != null) {
    if (typeof old.message === 'object' && typeof incoming.message === 'object') await compare(old.message, incoming.message, new Set(['usage', 'stop_reason', 'stop_sequence']))
    else if (await canonicalAsync(old.message) !== await canonicalAsync(incoming.message)) throw failure('ARCHIVE_CONFLICT', sid, `同 UUID 消息正文冲突：${old.uuid}`)
  }
  const merged = { ...incoming, ...old }
  if (old.message && incoming.message && typeof old.message === 'object' && typeof incoming.message === 'object' && !Array.isArray(old.message) && !Array.isArray(incoming.message)) {
    merged.message = { ...incoming.message, ...old.message }
  }
  return merged
}
async function keyAsync(row: Row): Promise<string> {
  return typeof row.uuid === 'string' && UUID.test(row.uuid) ? 'uuid:' + row.uuid.toLowerCase() : 'value:' + await digestAsync(await canonicalAsync(row))
}
function normalizedRows(sid: string, raw: any[]): Row[] {
  if (!Array.isArray(raw)) throw failure('ARCHIVE_INVALID_MESSAGE', sid, '历史必须是消息数组')
  const rows: Row[] = [], index = new Map<string, number>()
  for (const item of raw) {
    const row = normalize(sid, item)
    if (!row) continue
    const id = key(row), at = index.get(id)
    if (at === undefined) { index.set(id, rows.length); rows.push(row) }
    else rows[at] = compatible(sid, rows[at], row)
  }
  return rows
}
async function normalizedRowsAsync(sid: string, raw: any[]): Promise<Row[]> {
  if (!Array.isArray(raw)) throw failure('ARCHIVE_INVALID_MESSAGE', sid, '历史必须是消息数组')
  const rows: Row[] = [], index = new Map<string, number>()
  for (let i = 0; i < raw.length; i++) {
    if (i % 64 === 0) await yieldArchive()
    if (raw[i] && typeof raw[i] === 'object' && !Array.isArray(raw[i]) && typeof raw[i].type === 'string' && !eligible(raw[i])) continue
    let row: Row | null
    try { row = normalize(sid, await copyAsync(raw[i]), true) }
    catch (error) {
      if (error && typeof error === 'object' && 'sessionId' in error) throw error
      throw failure('ARCHIVE_INVALID_MESSAGE', sid, '消息不能无损序列化为 JSON', error)
    }
    if (!row) continue
    const id = await keyAsync(row), at = index.get(id)
    if (at === undefined) { index.set(id, rows.length); rows.push(row) }
    else rows[at] = await compatibleAsync(sid, rows[at], row)
  }
  return rows
}
async function sameRows(a: Row[], b: Row[]): Promise<boolean> {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (i % 64 === 0) await yieldArchive()
    if (await canonicalAsync(a[i]) !== await canonicalAsync(b[i])) return false
  }
  return true
}
async function copyRows(rows: Row[]): Promise<Row[]> {
  const result: Row[] = []
  for (let i = 0; i < rows.length; i++) {
    if (i % 64 === 0) await yieldArchive()
    result.push(await copyAsync(rows[i]))
  }
  return result
}
function merge(sid: string, old: Row[], incoming: Row[]): Row[] {
  if (!old.length) return incoming
  if (!incoming.length) return old
  if (canonical(old) === canonical(incoming)) return old
  const incomingIndex = new Map(incoming.map((row, index) => [key(row), index]))
  const anchors: [number, number][] = []
  for (let i = 0; i < old.length; i++) {
    const id = key(old[i]), j = incomingIndex.get(id)
    if (id.startsWith('uuid:') && j !== undefined) anchors.push([i, j])
  }
  if (!anchors.length) throw failure('ARCHIVE_CONFLICT', sid, '两段历史没有共同 UUID 锚点，拒绝拼接不同分支')
  const output: Row[] = []
  let a = 0, b = 0
  const gap = (endA: number, endB: number) => {
    const left = old.slice(a, endA), right = incoming.slice(b, endB)
    if (left.length && right.length && canonical(left) !== canonical(right)) {
      // SDK 历史不含 result，常省略 init/status。它们不是另一条对话分支，
      // 保留在锚点后、后续正文前；不能因此丢掉新用户消息，也不能把旧正文拼去新分支。
      const auxiliary = (row: Row) => row.type === 'result' || (row.type === 'system' &&
        (row.subtype ?? row.message?.subtype) !== 'compact_boundary' && !row.compact_metadata && !row.message?.compactMetadata)
      // 首个锚点之前的观测记录依附后一个锚点；其余间隙依附前一个锚点。
      if (left.every(auxiliary) && !right.every(auxiliary)) { output.push(...(a ? [...left, ...right] : [...right, ...left])); return }
      if (right.every(auxiliary) && !left.every(auxiliary)) { output.push(...(a ? [...right, ...left] : [...left, ...right])); return }
      throw failure('ARCHIVE_CONFLICT', sid, '共同锚点之间或两端存在不同分支，无法确认消息先后顺序')
    }
    output.push(...(left.length ? left : right))
  }
  for (const [i, j] of anchors) {
    if (j < b) throw failure('ARCHIVE_CONFLICT', sid, '共同 UUID 顺序不一致，拒绝拼接不同分支')
    gap(i, j)
    output.push(compatible(sid, old[i], incoming[j]))
    a = i + 1; b = j + 1
  }
  gap(old.length, incoming.length)
  // 没有 UUID 的消息只按完全相同的 JSON 去重，绝不拿相似文本当分支锚点。
  return normalizedRows(sid, output)
}
async function mergeAsync(sid: string, old: Row[], incoming: Row[]): Promise<Row[]> {
  if (!old.length) return incoming
  if (!incoming.length || await sameRows(old, incoming)) return old
  const incomingIndex = new Map<string, number>()
  for (let i = 0; i < incoming.length; i++) {
    if (i % 64 === 0) await yieldArchive()
    incomingIndex.set(await keyAsync(incoming[i]), i)
  }
  const anchors: [number, number][] = []
  for (let i = 0; i < old.length; i++) {
    if (i % 64 === 0) await yieldArchive()
    const id = await keyAsync(old[i]), j = incomingIndex.get(id)
    if (id.startsWith('uuid:') && j !== undefined) anchors.push([i, j])
  }
  if (!anchors.length) throw failure('ARCHIVE_CONFLICT', sid, '两段历史没有共同 UUID 锚点，拒绝拼接不同分支')
  const output: Row[] = []
  let a = 0, b = 0
  const auxiliary = (row: Row) => row.type === 'result' || (row.type === 'system' &&
    (row.subtype ?? row.message?.subtype) !== 'compact_boundary' && !row.compact_metadata && !row.message?.compactMetadata)
  const gap = async (endA: number, endB: number) => {
    const left = old.slice(a, endA), right = incoming.slice(b, endB)
    let selected = left.length ? left : right
    if (left.length && right.length && !await sameRows(left, right)) {
      if (left.every(auxiliary) && !right.every(auxiliary)) selected = a ? [...left, ...right] : [...right, ...left]
      else if (right.every(auxiliary) && !left.every(auxiliary)) selected = a ? [...right, ...left] : [...left, ...right]
      else throw failure('ARCHIVE_CONFLICT', sid, '共同锚点之间或两端存在不同分支，无法确认消息先后顺序')
    }
    for (let i = 0; i < selected.length; i++) {
      if (i % 64 === 0) await yieldArchive()
      output.push(selected[i])
    }
  }
  for (let n = 0; n < anchors.length; n++) {
    if (n % 64 === 0) await yieldArchive()
    const [i, j] = anchors[n]
    if (j < b) throw failure('ARCHIVE_CONFLICT', sid, '共同 UUID 顺序不一致，拒绝拼接不同分支')
    await gap(i, j)
    output.push(await compatibleAsync(sid, old[i], incoming[j]))
    a = i + 1; b = j + 1
  }
  await gap(old.length, incoming.length)
  return normalizedRowsAsync(sid, output)
}
function fingerprint(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}
function regular(sid: string, stat: fs.Stats): void {
  if (!stat.isFile() || stat.isSymbolicLink()) throw failure('ARCHIVE_IO', sid, '存档路径不是普通文件；拒绝跟随软链接')
}
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
function load(sid: string, file: string, cached = false): State | undefined {
  const stat = statOrMissing(file)
  if (!stat) { cache.delete(file); return undefined }
  regular(sid, stat)
  const known = cache.get(file)
  if (cached && known && fingerprint(stat, known.stat)) return known
  let fd: number | undefined
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW)
    if (!fingerprint(stat, fs.fstatSync(fd))) throw failure('ARCHIVE_IO', sid, '读取期间存档已被其它写入者更改')
    const text = fs.readFileSync(fd, 'utf8')
    if (!text || !text.endsWith('\n')) throw failure('ARCHIVE_CORRUPT', sid, '日志为空或末尾事务未写完整；已保留原件')
    let rows: Row[] = [], sequence = 0, checksum = ''
    let rowIndex = new Map<string, number>()
    const lines = text.slice(0, -1).split('\n')
    for (let i = 0; i < lines.length; i++) {
      try {
        const envelope = JSON.parse(lines[i]), data = envelope.data as Transaction
        if (!data || envelope.checksum !== digest(JSON.stringify(data)) || data.version !== 1 || data.sessionId !== sid ||
            data.sequence !== i || data.previous !== (i ? checksum : null) || (data.kind !== 'checkpoint' && data.kind !== 'message') ||
            (!i && data.kind !== 'checkpoint')) throw new Error('事务校验或顺序无效')
        if (data.kind === 'checkpoint') {
          const checkpoint = normalizedRows(sid, data.rows!)
          if (canonical(checkpoint) !== canonical(data.rows)) throw new Error('checkpoint 包含无效、重复或侧链消息')
          const merged = i ? merge(sid, rows, checkpoint) : checkpoint
          if (canonical(merged) !== canonical(checkpoint)) throw new Error('checkpoint 丢失了既有消息')
          rows = checkpoint
          rowIndex = new Map(rows.map((row, index) => [key(row), index]))
        } else {
          const row = normalize(sid, data.message)
          if (!row || canonical(row) !== canonical(data.message)) throw new Error('非完整消息事务')
          // 运行时 message 是显式的主链追加，不把它当作一批可任意导入的历史。
          const id = key(row), index = rowIndex.get(id)
          if (index === undefined) { rowIndex.set(id, rows.length); rows.push(row) }
          else rows[index] = compatible(sid, rows[index], row)
        }
        sequence = i; checksum = envelope.checksum
      } catch (error) {
        throw failure('ARCHIVE_CORRUPT', sid, `第 ${i + 1} 行损坏或冲突；拒绝覆盖、截断或跳过原件`, error)
      }
    }
    if (!fingerprint(stat, fs.fstatSync(fd))) throw failure('ARCHIVE_IO', sid, '读取期间存档发生变化')
    const state = { rows, index: rowIndex, sequence, checksum, stat }
    cache.set(file, state)
    return state
  } catch (error) { cache.delete(file); throw error } finally { if (fd !== undefined) fs.closeSync(fd) }
}
async function digestAsync(text: string): Promise<string> {
  const hash = createHash('sha256')
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + 256 * 1024, text.length)
    // 分块不能切断 UTF-16 代理对，否则与同步 checksum 不同。
    if (end < text.length && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--
    hash.update(text.slice(at, end))
    at = end
    if (at < text.length) await yieldArchive()
  }
  return hash.digest('hex')
}
async function loadAsync(sid: string, file: string, cached = false, merging = false): Promise<State | undefined> {
  const stat = await statOrMissingAsync(file)
  if (!stat) { cache.delete(file); return undefined }
  regular(sid, stat)
  const known = cache.get(file)
  if (cached && known && fingerprint(stat, known.stat)) return known
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | NOFOLLOW)
    if (!fingerprint(stat, await handle.stat())) throw failure('ARCHIVE_IO', sid, '读取期间存档已被其它写入者更改')
    const text = await handle.readFile({ encoding: 'utf8' })
    if (!text || !text.endsWith('\n')) throw failure('ARCHIVE_CORRUPT', sid, '日志为空或末尾事务未写完整；已保留原件')
    let rows: Row[] = [], sequence = 0, checksum = '', offset = 0, i = 0
    let rowIndex = new Map<string, number>()
    while (offset < text.length) {
      if (i % 64 === 0) await yieldArchive()
      const end = text.indexOf('\n', offset), line = text.slice(offset, end)
      offset = end + 1
      try {
        const envelope = jsonCodec && line.length > 64 * 1024 ? await jsonCodec.parse(line) : JSON.parse(line), data = envelope.data as Transaction
        if (!data || envelope.checksum !== await digestAsync(await stringifyAsync(data)) || data.version !== 1 || data.sessionId !== sid ||
            data.sequence !== i || data.previous !== (i ? checksum : null) || (data.kind !== 'checkpoint' && data.kind !== 'message') ||
            (!i && data.kind !== 'checkpoint')) throw new Error('事务校验或顺序无效')
        if (data.kind === 'checkpoint') {
          const checkpoint = await normalizedRowsAsync(sid, data.rows!)
          if (!await sameRows(checkpoint, data.rows!)) throw new Error('checkpoint 包含无效、重复或侧链消息')
          const merged = i ? await mergeAsync(sid, rows, checkpoint) : checkpoint
          if (!await sameRows(merged, checkpoint)) throw new Error('checkpoint 丢失了既有消息')
          rows = checkpoint
          rowIndex = new Map<string, number>()
          for (let j = 0; j < rows.length; j++) {
            if (j % 64 === 0) await yieldArchive()
            rowIndex.set(await keyAsync(rows[j]), j)
          }
        } else {
          const row = normalize(sid, await copyAsync(data.message), true)
          if (!row || await canonicalAsync(row) !== await canonicalAsync(data.message)) throw new Error('非完整消息事务')
          const id = await keyAsync(row), at = rowIndex.get(id)
          if (at === undefined) { rowIndex.set(id, rows.length); rows.push(row) }
          else rows[at] = await compatibleAsync(sid, rows[at], row)
        }
        sequence = i; checksum = envelope.checksum
      } catch (error) {
        throw failure('ARCHIVE_CORRUPT', sid, `第 ${i + 1} 行损坏或冲突；拒绝覆盖、截断或跳过原件`, error)
      }
      i++
    }
    const endStat = await handle.stat(), pathStat = await statOrMissingAsync(file)
    const unchanged = fingerprint(stat, endStat) && !!pathStat && fingerprint(stat, pathStat)
    if (!unchanged && !merging) throw failure('ARCHIVE_IO', sid, '读取期间存档发生变化')
    const state = { rows, index: rowIndex, sequence, checksum, stat }
    // 合并允许读到合法的稍旧快照，但绝不覆盖运行时已经追加的较新缓存。
    if (unchanged) cache.set(file, state)
    return state
  } catch (error) { cache.delete(file); throw error } finally { if (handle) await handle.close() }
}
function frame(data: Transaction): { text: string; checksum: string } {
  const checksum = digest(JSON.stringify(data))
  return { text: JSON.stringify({ checksum, data }) + '\n', checksum }
}
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8')
  let offset = 0
  while (offset < bytes.length) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset)
    if (!written) throw new Error('写入未取得进展')
    offset += written
  }
}
function persist(sid: string, file: string, previous: State | undefined, rows: Row[], message?: Row, prepared?: { text: string; checksum: string }, preparedIndex?: Map<string, number>): void {
  const sequence = previous ? previous.sequence + 1 : 0
  const data: Transaction = { version: 1, sessionId: sid, sequence, previous: previous?.checksum ?? null, kind: message && previous ? 'message' : 'checkpoint' }
  if (data.kind === 'message') data.message = message
  else data.rows = rows
  const encoded = prepared ?? frame(data)
  let fd: number | undefined, temp: string | undefined
  try {
    if (previous) {
      // 追加失败可能留下不完整末行；不截断回滚，不掩盖故障，也不破坏原有字节。
      fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | NOFOLLOW)
      if (!fingerprint(previous.stat, fs.fstatSync(fd))) throw failure('ARCHIVE_IO', sid, '追加前存档已变化，请重新读取')
      writeAll(fd, encoded.text)
      fs.fsyncSync(fd)
      const stat = fs.fstatSync(fd)
      fs.closeSync(fd); fd = undefined
      const index = message ? previous.index : preparedIndex ?? new Map(rows.map((row, index) => [key(row), index]))
      if (message) { const id = key(message); index.set(id, index.get(id) ?? rows.length - 1) }
      cache.set(file, { rows, index, sequence, checksum: encoded.checksum, stat })
    } else {
      temp = file + '.' + randomUUID() + '.tmp'
      fd = fs.openSync(temp, 'wx', 0o600)
      writeAll(fd, encoded.text)
      fs.fsyncSync(fd)
      fs.closeSync(fd); fd = undefined
      // 不覆盖既有文件：硬链接原子发布；若其它进程抢先创建，会明确 EEXIST。
      fs.linkSync(temp, file)
      fs.unlinkSync(temp); temp = undefined
      // Windows 不支持对目录调用 fsync；其它平台同步新目录项，增强断电持久性。
      if (process.platform !== 'win32') {
        const dirFd = fs.openSync(join(file, '..'), 'r')
        try { fs.fsyncSync(dirFd) } finally { fs.closeSync(dirFd) }
      }
      cache.delete(file)
    }
  } catch (error) { cache.delete(file); throw error } finally {
    if (fd !== undefined) fs.closeSync(fd)
    // 只清理本次尚未发布的临时文件，不触碰任何会话日志或其它会话。
    if (temp) {
      try { fs.unlinkSync(temp) } catch (error) { if (!isCode(error, 'ENOENT')) throw error }
    }
  }
}

/** 不存在时返回 []；损坏/权限/IO 错误 reject，绝不把失败伪装成空历史。返回值可安全修改。 */
export async function readArchivedConversation(sid: string): Promise<any[]> {
  sid = sessionId(sid)
  return guardAsync(sid, async () => {
    const file = await readLocation(sid)
    const state = await loadAsync(sid, file)
    return copyRows(state?.rows.slice() ?? [])
  })
}

/** 保存成功读出的同会话历史。保留已验证前缀及较完整字段；空数组不清空历史。
 * 没有共同 UUID、顺序冲突或正文冲突均 reject，不猜测分支、不拿文本/时间戳作锚点。
 */
export async function archiveConversation(sid: string, rows: any[]): Promise<any[]> {
  sid = sessionId(sid)
  const epoch = deleteEpochs.get(sid) ?? 0
  const operation = guardAsync(sid, async () => {
    const incoming = await normalizedRowsAsync(sid, rows)
    const file = await readLocation(sid)
    for (let attempt = 0; attempt < 4; attempt++) {
      const previous = await loadAsync(sid, file, true, true)
      const old = previous?.rows.slice() ?? []
      const prepared = await mergeAsync(sid, old, incoming)
      const changed = !await sameRows(prepared, old)
      let encoded: { text: string; checksum: string } | undefined
      const index = new Map<string, number>()
      if (prepared.length && changed) {
        for (let i = 0; i < prepared.length; i++) {
          if (i % 64 === 0) await yieldArchive()
          index.set(await keyAsync(prepared[i]), i)
        }
        const data: Transaction = { version: 1, sessionId: sid, sequence: previous ? previous.sequence + 1 : 0,
          previous: previous?.checksum ?? null, kind: 'checkpoint', rows: prepared }
        const body = await stringifyAsync(data), checksum = await digestAsync(body)
        encoded = { text: '{"checksum":' + JSON.stringify(checksum) + ',"data":' + body + '}\n', checksum }
      }
      // 最终检查、写入/fsync 之间不 await。运行时追加导致重试异步验证，
      // 不再退回同步解析/重合并巨型 checkpoint，也不覆盖其新主链消息。
      const saved = guard(sid, () => {
        if ((deleteEpochs.get(sid) ?? 0) !== epoch) return []
        const target = location(sid, incoming.length > 0), stat = statOrMissing(target)
        if (stat) regular(sid, stat)
        const stable = (!previous && !stat) || (!!previous && !!stat && fingerprint(previous.stat, stat))
        if (!stable) return undefined
        if (prepared.length && changed) persist(sid, target, previous, prepared, undefined, encoded, index)
        return prepared.slice()
      })
      if (saved) return copyRows(saved)
      await yieldArchive()
    }
    throw failure('ARCHIVE_IO', sid, '历史合并期间来源持续变化，已保留原件，请稍后重试')
  })
  pendingArchives.add(operation)
  try { return await operation } finally { pendingArchives.delete(operation) }
}

/** 同步落盘完整主链消息；成功返回即已 fsync，失败同步 throw，由调用方显示错误。
 * 只用于运行时事件顺序，不可将未知分支/批量原始日志逐条传入以绕过历史合并验证。
 * UUID 相同的重放不重复追加，载荷冲突报错。旧消息没有 UUID 时仅按完全相同 JSON 去重。
 */
export function recordConversationMessage(sid: string, msg: any): void {
  sid = sessionId(sid)
  guard(sid, () => {
    const row = normalize(sid, msg)
    if (!row) return
    const file = location(sid, true), previous = load(sid, file, true)
    // 当前同步事务没有让出主线程；失败会使缓存失效，因此无需每次复制全部历史。
    const rows = previous?.rows ?? [], at = previous?.index.get(key(row))
    if (at === undefined) rows.push(row)
    else {
      const merged = compatible(sid, rows[at], row)
      if (canonical(merged) === canonical(rows[at])) return
      rows[at] = merged
    }
    persist(sid, file, previous, rows, row)
  })
}

/** 显式删除可移除损坏日志；不自动修复、不删除其它会话、SDK 原始记录或失败现场。 */
export async function deleteArchivedConversation(sid: string): Promise<void> {
  sid = sessionId(sid)
  guard(sid, () => {
    const file = location(sid, false), stat = statOrMissing(file)
    if (stat) { regular(sid, stat); fs.unlinkSync(file) }
    cache.delete(file)
    deleteEpochs.set(sid, (deleteEpochs.get(sid) ?? 0) + 1)
  })
}

/** 退出屏障：等待先前发起的历史合并完成；运行时写入返回即已 fsync。
 * 写入失败由对应 API 显式 throw/reject；调用方仍须逐个 catch，flush 不吞错或重试。
 * 删除同样同步完成事务，因此 await delete 之后没有旧队列重新创建文件。
 */
export async function flushConversationArchives(): Promise<void> {
  const failures: unknown[] = []
  while (pendingArchives.size) {
    const settled = await Promise.allSettled([...pendingArchives])
    for (const result of settled) if (result.status === 'rejected') failures.push(result.reason)
  }
  if (failures.length) throw new AggregateError(failures, '部分历史存档保存失败。')
}
