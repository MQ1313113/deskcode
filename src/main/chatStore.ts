import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatEntry, ChatSettings } from '../shared/chat'

export const CHAT_LIMITS = { entryChars: 32 * 1024, taskBytes: 512 * 1024, taskEntries: 600, totalBytes: 8 * 1024 * 1024, tasks: 1000, fileBytes: 12 * 1024 * 1024 } as const
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const bytes = (entry: ChatEntry) => Buffer.byteLength(entry.text, 'utf8') + 128

/** Defence in depth, not a claim to recognize every arbitrary secret. Native input is never stored. */
export function readableText(text: string): string {
  return text.replace(/-----BEGIN [^-\n]*(?:PRIVATE KEY|SECRET)[^-\n]*-----[\s\S]*?(?:-----END [^-\n]+-----|$)/gi, '[敏感内容已省略]')
    .replace(/((?:api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|password|passwd|secret|credential|authorization|bearer)\s*(?:[=:]|\s)\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;\n]+)/gi, '$1[已隐去]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐去]@')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .slice(-CHAT_LIMITS.entryChars)
}

type Saved = { schema: 1; settings: ChatSettings; tasks: Record<string, ChatEntry[]> }

export class ChatStore {
  private readonly file: string
  private saved: Saved = { schema: 1, settings: { executable: '', args: [] }, tasks: {} }
  private dirty = false
  private timer?: ReturnType<typeof setTimeout>
  private fault: Error | null = null
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true })
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error('聊天数据目录不能是链接。')
    this.file = join(directory, 'chat-v1.json')
    try {
      const stat = lstatSync(this.file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > CHAT_LIMITS.fileBytes) throw new Error('聊天历史不是普通小型 JSON 文件。')
      const fd = openSync(this.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const st = fstatSync(fd)
        if (!st.isFile() || st.size > CHAT_LIMITS.fileBytes) throw new Error('聊天历史文件无效。')
        const raw: unknown = JSON.parse(readFileSync(fd, 'utf8'))
        if (!record(raw) || raw.schema !== 1 || !record(raw.settings) || typeof raw.settings.executable !== 'string' || !Array.isArray(raw.settings.args) || raw.settings.args.some((arg) => typeof arg !== 'string') || !record(raw.tasks) || Object.keys(raw.tasks).length > CHAT_LIMITS.tasks) throw new Error('聊天历史格式无效。')
        const tasks: Record<string, ChatEntry[]> = {}
        for (const [id, values] of Object.entries(raw.tasks)) {
          if (!ID.test(id) || !Array.isArray(values) || values.length > CHAT_LIMITS.taskEntries) throw new Error('聊天历史任务无效。')
          tasks[id] = values.map((entry): ChatEntry => {
            if (!record(entry) || !ID.test(String(entry.id)) || !['user', 'output', 'notice'].includes(String(entry.kind)) || typeof entry.text !== 'string' || entry.text.length > CHAT_LIMITS.entryChars || typeof entry.at !== 'number' || !Number.isFinite(entry.at)) throw new Error('聊天历史条目无效。')
            return { id: entry.id as string, kind: entry.kind as ChatEntry['kind'], text: readableText(entry.text), at: entry.at }
          })
        }
        this.saved = { schema: 1, settings: { executable: raw.settings.executable, args: [...raw.settings.args] as string[] }, tasks }
        this.prune()
      } finally { closeSync(fd) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.fault = new Error('聊天历史无法安全读取；原文件已保留。请备份 userData/chat-v1.json 后检查或更名，重启后重试。')
    }
  }
  assertWritable(): void { if (this.fault) throw this.fault }
  settings(): ChatSettings { this.assertWritable(); return { executable: this.saved.settings.executable, args: [...this.saved.settings.args] } }
  configure(settings: ChatSettings): void { this.assertWritable(); this.saved.settings = { executable: settings.executable, args: [...settings.args] }; this.changed(); this.flush() }
  entries(id: string): ChatEntry[] { this.assertWritable(); return (this.saved.tasks[id] || []).map((entry) => ({ ...entry })) }
  append(id: string, kind: ChatEntry['kind'], text: string): string {
    this.assertWritable()
    if (!ID.test(id)) throw new Error('无效的聊天任务编号。')
    const entry: ChatEntry = { id: randomUUID(), kind, text: readableText(text), at: Date.now() }
    const entries = this.saved.tasks[id] ||= []
    entries.push(entry); this.prune(); this.changed()
    return entry.id
  }
  replace(id: string, entryId: string, text: string): void {
    this.assertWritable()
    const entry = this.saved.tasks[id]?.find((entry) => entry.id === entryId)
    if (!entry) return
    entry.text = readableText(text); this.prune(); this.changed()
  }
  remove(id: string): void { this.assertWritable(); delete this.saved.tasks[id]; this.changed(); this.flush() }
  search(q: unknown, allowed: Set<string>): Array<{ id: string; text: string }> {
    this.assertWritable()
    if (typeof q !== 'string' || q.length > 200 || /[\u0000-\u001f\u007f]/.test(q)) throw new Error('搜索词必须是最多 200 个普通字符。')
    const query = q.trim().toLocaleLowerCase()
    if (!query) return []
    const results: Array<{ id: string; text: string; at: number }> = []
    for (const [id, entries] of Object.entries(this.saved.tasks)) {
      if (!allowed.has(id)) continue
      for (const entry of entries) {
        const at = entry.text.toLocaleLowerCase().indexOf(query)
        if (at !== -1) results.push({ id, text: entry.text.slice(Math.max(0, at - 80), at + query.length + 180), at: entry.at })
      }
    }
    return results.sort((a, b) => b.at - a.at).slice(0, 100).map(({ id, text }) => ({ id, text }))
  }
  private prune(): void {
    for (const entries of Object.values(this.saved.tasks)) {
      let size = entries.reduce((n, entry) => n + bytes(entry), 0)
      while (entries.length && (entries.length > CHAT_LIMITS.taskEntries || size > CHAT_LIMITS.taskBytes)) size -= bytes(entries.shift()!)
    }
    let total = Object.values(this.saved.tasks).flat().reduce((n, entry) => n + bytes(entry), 0)
    while (total > CHAT_LIMITS.totalBytes) {
      const oldest = Object.values(this.saved.tasks).filter((entries) => entries.length).sort((a, b) => a[0].at - b[0].at)[0]
      if (!oldest) break
      total -= bytes(oldest.shift()!)
    }
    for (const [id, entries] of Object.entries(this.saved.tasks)) if (!entries.length) delete this.saved.tasks[id]
    const ids = Object.keys(this.saved.tasks)
    while (ids.length > CHAT_LIMITS.tasks) delete this.saved.tasks[ids.shift()!]
  }
  private changed(): void {
    this.dirty = true
    if (!this.timer) { this.timer = setTimeout(() => { this.timer = undefined; try { this.flush() } catch { /* surfaced on next state/send; never overwrite a fault */ } }, 900); this.timer.unref() }
  }
  flush(): void {
    this.assertWritable()
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (!this.dirty) return
    const text = JSON.stringify(this.saved) + '\n'
    if (Buffer.byteLength(text) > CHAT_LIMITS.fileBytes) throw new Error('聊天历史超过安全大小上限。')
    const temporary = `${this.file}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(temporary, 'wx', 0o600); writeFileSync(fd, text); fsyncSync(fd); closeSync(fd); fd = undefined
      try { const st = lstatSync(this.file); if (!st.isFile() || st.isSymbolicLink()) throw new Error('聊天历史路径被替换，拒绝覆盖。') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      renameSync(temporary, this.file); this.dirty = false
    } catch (error) { this.fault = new Error('聊天历史写入失败；请备份原文件并检查磁盘权限或空间。', { cause: error }); throw this.fault } finally {
      if (fd !== undefined) closeSync(fd)
      try { unlinkSync(temporary) } catch { /* renamed */ }
    }
  }
}
