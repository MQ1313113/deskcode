import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'

export interface LegacySessionBoundary {
  origin: 'classic-0.3' | 'workbench-0.4'
  resumable: boolean
  reason: string
}
export interface DeskSessionInfo {
  sessionId: string
  cwd: string
  createdAt: number
  lastModified: number
  customTitle: string
  firstPrompt: string
  summary: string
  gitBranch?: string
  resumeSessionId?: string
  messageCount: number
  /** A preserved reference is not proof that the current CLI can restore it. */
  legacy?: LegacySessionBoundary
}
export interface RegisterDeskSessionInput { taskId: string; cwd: string; title?: string; createdAt?: number; gitBranch?: string }
interface RecordData { info: DeskSessionInfo; deleted: boolean; messages: any[]; keys: string[] }
interface Envelope { version: 1; checksum: string; data: RecordData }
const MAX_FILE = 64 * 1024 * 1024
const MAX_MESSAGE = 8 * 1024 * 1024
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const plain = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const idOK = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(v)
const conversationTypes = new Set(['user', 'assistant', 'result', 'deskcode_error'])
const contentTypes = new Set(['text', 'image', 'document', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking'])
const cwdOK = (v: unknown): v is string => typeof v === 'string' && isAbsolute(v) && !/[\u0000-\u001f\u007f-\u009f]/.test(v)
const timeOK = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const canonicalCwd = (cwd: string) => { if (!cwdOK(cwd)) throw new DeskHistoryError('INVALID_CWD'); return normalize(cwd) }
export class DeskHistoryError extends Error {
  constructor(public readonly code: string) { super(`Classic history: ${code}`); this.name = 'DeskHistoryError' }
}
const SECRET_KEY = /^(?:authorization|proxy-authorization|api[-_]?key|apiKeyEnc|access[-_]?token|refresh[-_]?token|auth[-_]?token|password|passwd|secret|client[-_]?secret|credentials?|cookie|set-cookie|(?:anthropic|openai)[-_](?:api[-_]?key|auth[-_]?token))$/i
/** Best effort redaction, not a general-purpose secret detector. Never persist provider configuration/control envelopes. */
export function redactDeskHistoryText(value: string): string {
  return value.replace(/\b(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[REDACTED]')
    .replace(/\b((?:(?:ANTHROPIC|OPENAI)_(?:API_KEY|AUTH_TOKEN)|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|client[_-]?secret))\s*["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s\/@:]+:[^\s\/@]+@/gi, '$1[REDACTED]@')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
}
function sanitize(value: any, depth = 0): any {
  if (depth > 40) throw new DeskHistoryError('MESSAGE_TOO_DEEP')
  if (typeof value === 'string') return redactDeskHistoryText(value)
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1))
  if (plain(value)) {
    const out: Record<string, any> = {}
    for (const [key, v] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key) || SECRET_KEY.test(key)) continue
      if (v !== undefined) out[key] = sanitize(v, depth + 1)
    }
    return out
  }
  throw new DeskHistoryError('INVALID_MESSAGE')
}
function textOf(raw: any): string {
  const content = raw.message?.content
  return typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b: any) => b?.type === 'text').map((b: any) => b.text || '').join('\n') : ''
}
function validData(data: any): data is RecordData {
  const info = data?.info
  return plain(data) && plain(info) && idOK(info.sessionId) && cwdOK(info.cwd) && timeOK(info.createdAt) && timeOK(info.lastModified)
    && ['customTitle', 'firstPrompt', 'summary'].every((k) => typeof info[k] === 'string')
    && (info.resumeSessionId === undefined || idOK(info.resumeSessionId)) && typeof data.deleted === 'boolean'
    && (info.legacy === undefined || (plain(info.legacy) && ['classic-0.3', 'workbench-0.4'].includes(info.legacy.origin) && typeof info.legacy.resumable === 'boolean' && typeof info.legacy.reason === 'string'))
    && Array.isArray(data.messages) && Array.isArray(data.keys) && data.messages.length === data.keys.length
    && data.keys.every((key: unknown) => typeof key === 'string') && info.messageCount === data.messages.length
    && data.messages.every((m: any) => plain(m) && conversationTypes.has(m.type) && (['result', 'deskcode_error'].includes(m.type) || plain(m.message)) && idOK(m.uuid))
}

/** One main-process writer. No SDK, CLI directory discovery, network, account or shell-profile reads. */
export function createDeskHistory(profileDirectory: string) {
  if (!cwdOK(profileDirectory)) throw new DeskHistoryError('INVALID_PROFILE')
  const root = join(profileDirectory, 'data', 'classic-history-v1')
  const warnings = new Map<string, string>()
  const fileFor = (id: string) => { if (!idOK(id)) throw new DeskHistoryError('INVALID_TASK_ID'); return join(root, `${digest(id)}.json`) }
  function safeRoot(create = false): boolean {
    // Only app-owned components are checked/created; never follow an injected history/data symlink.
    for (const directory of [profileDirectory, join(profileDirectory, 'data'), root]) {
      try {
        const st = lstatSync(directory)
        if (!st.isDirectory() || st.isSymbolicLink()) throw new DeskHistoryError('UNSAFE_DIRECTORY')
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error
        if (!create) return false
        mkdirSync(directory, { mode: 0o700 })
      }
    }
    return true
  }
  function read(id: string): { data: RecordData; checksum: string } | undefined {
    const file = fileFor(id)
    if (!safeRoot()) return undefined
    let fd: number | undefined
    try {
      const st = lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE) throw new DeskHistoryError('UNSAFE_FILE')
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      const envelope: Envelope = JSON.parse(readFileSync(fd, 'utf8'))
      if (envelope.version !== 1 || !validData(envelope.data) || envelope.data.info.sessionId !== id || envelope.checksum !== digest(JSON.stringify(envelope.data))) throw new DeskHistoryError('CORRUPT_FILE')
      return { data: envelope.data, checksum: envelope.checksum }
    } catch (error: any) {
      if (error?.code === 'ENOENT') return undefined
      warnings.set(id, error instanceof DeskHistoryError ? error.code : 'READ_FAILED')
      throw error instanceof DeskHistoryError ? error : new DeskHistoryError('READ_FAILED')
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  function write(id: string, data: RecordData, expected?: string) {
    safeRoot(true)
    const file = fileFor(id)
    const before = read(id)
    if (before?.checksum !== expected) throw new DeskHistoryError('CONCURRENT_CHANGE')
    const body = JSON.stringify(data)
    const contents = JSON.stringify({ version: 1, checksum: digest(body), data })
    if (Buffer.byteLength(contents) > MAX_FILE) throw new DeskHistoryError('SESSION_TOO_LARGE')
    const temp = join(root, `.${digest(id)}-${randomUUID()}.tmp`)
    let fd: number | undefined
    try {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
      writeFileSync(fd, contents, 'utf8'); fsyncSync(fd); closeSync(fd); fd = undefined
      if (read(id)?.checksum !== expected) throw new DeskHistoryError('CONCURRENT_CHANGE')
      renameSync(temp, file)
      // File fsync is portable; directory fsync is best effort (not supported on Windows).
      let dir: number | undefined
      try { dir = openSync(root, constants.O_RDONLY); fsyncSync(dir) } catch { /* unsupported */ } finally { if (dir !== undefined) closeSync(dir) }
    } finally {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temp) } catch { /* temp was renamed or never created */ }
    }
  }
  function owned(id: string, cwd?: string) {
    const record = read(id)
    if (!record || record.data.deleted) return undefined
    if (cwd !== undefined && canonicalCwd(cwd) !== record.data.info.cwd) throw new DeskHistoryError('TASK_CWD_MISMATCH')
    return record
  }
  function getDeskSessionInfo(id: string): DeskSessionInfo | undefined { return owned(id)?.data.info }
  // 只缓存验证过的非敏感会话摘要。原子替换、大小或时间戳变动都会使摘要失效。
  const metaCache = new Map<string, { stamp: string; info?: DeskSessionInfo }>()
  function listDeskSessions(options: { limit?: number; dir?: string } = {}): DeskSessionInfo[] {
    if (!safeRoot()) return []
    const result: DeskSessionInfo[] = []
    const dir = options.dir === undefined ? undefined : canonicalCwd(options.dir)
    const names = new Set(readdirSync(root))
    for (const key of metaCache.keys()) if (!names.has(key)) metaCache.delete(key)
    for (const file of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue
      // Get the id from a bounded app-owned record, then verify filename + complete checksum through read().
      let fd: number | undefined
      try {
        const path = join(root, file); const st = lstatSync(path)
        if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE) throw new DeskHistoryError('UNSAFE_FILE')
        const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
        const cached = metaCache.get(file)
        if (cached?.stamp === stamp) { if (cached.info && (dir === undefined || dir === cached.info.cwd)) result.push({ ...cached.info }); continue }
        fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
        const value = JSON.parse(readFileSync(fd, 'utf8'))
        const id: unknown = value?.data?.info?.sessionId
        if (!idOK(id) || file !== `${digest(id)}.json`) throw new DeskHistoryError('CORRUPT_FILE')
        if (value.version !== 1 || !validData(value.data) || value.checksum !== digest(JSON.stringify(value.data))) throw new DeskHistoryError('CORRUPT_FILE')
        const info = value.data.deleted ? undefined : value.data.info as DeskSessionInfo
        metaCache.set(file, { stamp, info })
        if (info && (dir === undefined || dir === info.cwd)) result.push({ ...info })
      } catch (error) { warnings.set(file, error instanceof DeskHistoryError ? error.code : 'READ_FAILED') }
      finally { if (fd !== undefined) closeSync(fd) }
    }
    const limit = options.limit === undefined ? result.length : Math.max(0, Math.floor(options.limit))
    return result.sort((a, b) => b.lastModified - a.lastModified || a.sessionId.localeCompare(b.sessionId)).slice(0, limit)
  }
  function registerDeskSession(input: RegisterDeskSessionInput): DeskSessionInfo {
    const cwd = canonicalCwd(input.cwd)
    const prev = read(input.taskId)
    if (prev?.data.deleted) throw new DeskHistoryError('TASK_DELETED')
    if (prev) { if (prev.data.info.cwd !== cwd) throw new DeskHistoryError('TASK_CWD_MISMATCH'); return prev.data.info }
    if (input.createdAt !== undefined && !timeOK(input.createdAt)) throw new DeskHistoryError('INVALID_TIME')
    const at = input.createdAt ?? Date.now()
    const info: DeskSessionInfo = { sessionId: input.taskId, cwd, createdAt: at, lastModified: at, customTitle: redactDeskHistoryText(input.title || ''), firstPrompt: '', summary: '', messageCount: 0 }
    if (input.gitBranch) info.gitBranch = redactDeskHistoryText(input.gitBranch)
    write(input.taskId, { info, deleted: false, messages: [], keys: [] })
    return info
  }
  function getDeskSessionMessages(id: string, options: { dir?: string } = {}): any[] { return owned(id, options.dir)?.data.messages ?? [] }
  function appendDeskSessionMessage(id: string, cwd: string, raw: unknown): boolean {
    const record = owned(id, cwd)
    if (!record) return false
    if (!appendToRecord(record.data, raw)) return false
    write(id, record.data, record.checksum)
    return true
  }
  function appendToRecord(data: RecordData, raw: unknown, seen?: Set<string>): boolean {
    if (!plain(raw) || !conversationTypes.has(raw.type) || raw.isSidechain || raw.isMeta || raw.isCompactSummary) return false
    const info = data.info
    const id = info.sessionId
    if (raw.session_id !== undefined && raw.session_id !== id && raw.session_id !== info.resumeSessionId) return false
    if (raw.taskId !== undefined && raw.taskId !== id) return false
    if (raw.cwd !== undefined && canonicalCwd(raw.cwd) !== info.cwd) return false
    const isConversation = raw.type === 'user' || raw.type === 'assistant'
    if (isConversation && !plain(raw.message)) return false
    const content = raw.message?.content
    if (isConversation && (!(typeof content === 'string' || Array.isArray(content)) || (raw.message.role && raw.message.role !== raw.type))) return false
    if (Array.isArray(content) && content.some((block) => !plain(block) || !contentTypes.has(block.type))) return false
    if (Buffer.byteLength(JSON.stringify(raw)) > MAX_MESSAGE) throw new DeskHistoryError('MESSAGE_TOO_LARGE')
    // Whitelist conversation envelope fields; system/provider/protocol metadata can never leak into history.
    const payload: Record<string, any> = isConversation ? { message: { role: raw.type, content } } : {}
    if (!isConversation) for (const field of ['subtype', 'result', 'is_error', 'duration_ms', 'duration_api_ms', 'num_turns', 'total_cost_usd', 'usage', 'modelUsage', 'errors', 'error']) if (raw[field] !== undefined) payload[field] = raw[field]
    const clean = sanitize(payload)
    const suppliedId = idOK(raw.uuid) ? raw.uuid : idOK(raw.message?.id) ? raw.message.id : undefined
    const key = suppliedId ? `id:${raw.type}:${suppliedId}` : `body:${digest(JSON.stringify({ type: raw.type, ...clean }))}`
    if (seen ? seen.has(key) : data.keys.includes(key)) return false
    seen?.add(key)
    const uuid = suppliedId || digest(`${id}:${key}`)
    const saved: any = { type: raw.type, uuid, session_id: id, ...clean, timestamp: typeof raw.timestamp === 'string' && Number.isFinite(Date.parse(raw.timestamp)) ? raw.timestamp : new Date().toISOString() }
    if (raw.parent_tool_use_id === null || idOK(raw.parent_tool_use_id)) saved.parent_tool_use_id = raw.parent_tool_use_id
    if (isConversation && plain(raw.message)) {
      if (raw.message.usage !== undefined) saved.message.usage = sanitize(raw.message.usage)
      if (typeof raw.message.model === 'string') saved.message.model = redactDeskHistoryText(raw.message.model)
      if (suppliedId) saved.message.id = suppliedId
    }
    if (raw.type === 'user' && raw.tool_use_result !== undefined) saved.tool_use_result = sanitize(raw.tool_use_result)
    data.messages.push(saved); data.keys.push(key)
    info.messageCount = data.messages.length
    info.lastModified = Math.max(Date.now(), info.lastModified)
    const text = textOf(saved).replace(/\s+/g, ' ').trim()
    if (saved.type === 'user' && !info.firstPrompt && text) info.firstPrompt = text.slice(0, 500)
    if (saved.type === 'assistant' && text) info.summary = text.slice(0, 500)
    return true
  }
  /** Migration-only, one durable write, never overwrites an existing record/tombstone. */
  function importLegacyDeskSession(input: RegisterDeskSessionInput, messages: unknown[], boundary: LegacySessionBoundary, updatedAt?: number): void {
    if (read(input.taskId)) return
    const at = input.createdAt ?? 0
    if (!timeOK(at) || (updatedAt !== undefined && !timeOK(updatedAt))) throw new DeskHistoryError('INVALID_TIME')
    const info: DeskSessionInfo = { sessionId: input.taskId, cwd: canonicalCwd(input.cwd), createdAt: at, lastModified: updatedAt ?? at, customTitle: redactDeskHistoryText(input.title || ''), firstPrompt: '', summary: '', messageCount: 0, legacy: boundary }
    if (boundary.resumable) info.resumeSessionId = input.taskId
    const data: RecordData = { info, deleted: false, messages: [], keys: [] }
    const seen = new Set<string>()
    for (const message of messages) if (!appendToRecord(data, message, seen)) throw new DeskHistoryError('INVALID_LEGACY_MESSAGE')
    info.lastModified = updatedAt ?? at
    write(input.taskId, data)
  }
  function renameDeskSession(id: string, title: string): boolean {
    const record = owned(id)
    if (!record || typeof title !== 'string' || !title.trim()) return false
    record.data.info.customTitle = redactDeskHistoryText(title.trim()).slice(0, 500)
    record.data.info.lastModified = Math.max(Date.now(), record.data.info.lastModified)
    write(id, record.data, record.checksum); return true
  }
  function deleteDeskSession(id: string): boolean {
    const record = owned(id)
    if (!record) return false
    // Tombstone prevents a late CLI event from recreating a deleted task. Never touch CLI source/workspace.
    record.data.deleted = true; record.data.messages = []; record.data.keys = []; record.data.info.messageCount = 0
    record.data.info.customTitle = ''; record.data.info.firstPrompt = ''; record.data.info.summary = ''
    write(id, record.data, record.checksum); return true
  }
  function setDeskSessionResumeId(id: string, cwd: string, resumeSessionId: string): boolean {
    const record = owned(id, cwd)
    if (!record || !idOK(resumeSessionId)) return false
    if (record.data.info.resumeSessionId && record.data.info.resumeSessionId !== resumeSessionId) throw new DeskHistoryError('RESUME_ID_MISMATCH')
    if (listDeskSessions().some((s) => s.sessionId !== id && (s.sessionId === resumeSessionId || s.resumeSessionId === resumeSessionId))) throw new DeskHistoryError('RESUME_ID_IN_USE')
    record.data.info.resumeSessionId = resumeSessionId
    write(id, record.data, record.checksum); return true
  }
  function relocateDeskSession(id: string, fromCwd: string, toCwd: string): boolean {
    const record = owned(id, fromCwd)
    if (!record) return false
    record.data.info.cwd = canonicalCwd(toCwd)
    write(id, record.data, record.checksum); return true
  }
  function getDeskHistoryWarnings() { return [...warnings].map(([record, code]) => ({ record, code })) }
  return { registerDeskSession, listDeskSessions, getDeskSessionInfo, getDeskSessionMessages, appendDeskSessionMessage, importLegacyDeskSession, renameDeskSession, deleteDeskSession, setDeskSessionResumeId, relocateDeskSession, getDeskHistoryWarnings }
}
export type DeskHistory = ReturnType<typeof createDeskHistory>
