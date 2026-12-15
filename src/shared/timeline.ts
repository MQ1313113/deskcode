// 把 Claude Agent SDK 的消息流（实时 / 历史）统一转换为界面可渲染的时间线条目。
// 渲染进程与主进程都可使用，不依赖任何运行时库。
import { extractAttachments, type FileAttachment } from './attachments'
import { riskDetails } from './context'

export type TItem =
  | { kind: 'user'; id: string; text: string; images: string[]; files?: FileAttachment[]; ts: number }
  | { kind: 'text'; id: string; text: string; streaming?: boolean; final?: boolean; msgId?: string; ts: number }
  | { kind: 'thinking'; id: string; text: string; streaming?: boolean; final?: boolean; msgId?: string; ts: number }
  | {
      kind: 'tool'
      id: string // tool_use_id
      name: string
      input: any
      status: 'running' | 'done' | 'error'
      result?: string
      resultData?: any
      ts: number
      endTs?: number
      children?: TItem[]
      msgId?: string
    }
  | { kind: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string; ts: number }
  | { kind: 'risk'; id: string; text: string; ids: string[]; sessionId?: string; ts: number }
  | { kind: 'session'; id: string; sessionId: string; sessionKind: 'fork' | 'fresh'; ts: number }
  | { kind: 'compact'; id: string; trigger: 'manual' | 'auto' | 'unknown'; phase: 'running' | 'done' | 'error'; before?: number; after?: number; error?: string; ts: number; endTs?: number }
  | {
      kind: 'turn'
      id: string
      subtype: string
      isError: boolean
      costUsd?: number
      durationMs?: number
      numTurns?: number
      text?: string
      ts: number
    }

export interface BuilderOptions {
  history?: boolean // 历史回放：用户文本消息需要显示
  sessionId?: string
}

let seq = 0
const nid = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`

function stripSystemTags(t: string): string {
  return t
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g, '')
    .trim()
}

function toolResultToText(content: any): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c
        if (c?.type === 'text') return c.text ?? ''
        if (c?.type === 'image') return '[图片]'
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return JSON.stringify(content)
}

export class TimelineBuilder {
  items: TItem[] = []
  private msgId = '' // 当前流式消息 id
  private opts: BuilderOptions
  private toolBlocks = new Map<number, { id: string; parts: string[] }>()
  private toolIndex = new Map<string, TItem & { kind: 'tool' }>()
  private riskKeys = new Set<string>()
  private sessionId: string
  private statusCompactId = ''

  constructor(opts: BuilderOptions = {}) {
    this.opts = opts
    this.sessionId = opts.sessionId ?? ''
  }

  setHistoryMode(on: boolean) {
    this.opts = { ...this.opts, history: on }
  }

  /** 追加一条本地创建的用户消息（实时场景，SDK 不回显用户文本） */
  addUser(text: string, images: string[] = [], files: FileAttachment[] = [], ts = Date.now()) {
    this.riskKeys.clear()
    this.items = [...this.items, { kind: 'user', id: nid('u'), text, images, files: files.length ? files : undefined, ts }]
  }

  addNotice(level: 'info' | 'warn' | 'error', text: string) {
    // 只在已确认为实际错误的通道识别；普通用户/assistant 文本绝不参与。
    const risk = level === 'error' && this.addRisk(text)
    if (level === 'error' && this.items.some((x) => x.kind === 'compact' && x.phase === 'running')) this.finishCompact('error', undefined, risk ? '压缩请求被供应商拒绝，请查看错误详情。' : text)
    if (risk) return
    this.items = [...this.items, { kind: 'notice', id: nid('n'), level, text, ts: Date.now() }]
  }

  private addRisk(text: string, ts = Date.now()): boolean {
    const details = riskDetails(text)
    if (!details) return false
    // SDK assistant 与 result 常携带同一错误的不同编号子集；同一轮合并而非按整串编号去重。
    const key = 'provider-403'
    if (!this.riskKeys.has(key)) {
      this.riskKeys.add(key)
      this.items = [...this.items, { kind: 'risk', id: nid('risk'), text, ids: details.ids, sessionId: this.sessionId || undefined, ts }]
    } else {
      const pos = this.items.findLastIndex((x) => x.kind === 'risk')
      const old = this.items[pos]
      if (old?.kind === 'risk') this.items = this.items.map((x, i) => i === pos ? { ...old, ids: [...new Set([...old.ids, ...details.ids])], text: text.length > old.text.length ? text : old.text } : x)
    }
    return true
  }

  /** 手动操作先显示进度；完成只根据原生边界 / 明确成功状态，不根据请求已受理。 */
  beginCompact(trigger: 'manual' | 'auto' | 'unknown', before?: number, ts = Date.now()) {
    if (this.items.some((x) => x.kind === 'compact' && x.phase === 'running')) return
    this.statusCompactId = ''
    this.items = [...this.items, { kind: 'compact', id: nid('compact'), trigger, phase: 'running', before, ts }]
  }

  finishCompact(phase: 'done' | 'error', after?: number, error?: string, before?: number, trigger?: 'manual' | 'auto' | 'unknown', ts = Date.now()) {
    const pos = this.items.findLastIndex((x) => x.kind === 'compact' && x.phase === 'running')
    if (pos < 0) {
      this.items = [...this.items, { kind: 'compact', id: nid('compact'), trigger: trigger ?? 'unknown', phase, before, after, error, ts, endTs: ts }]
      return
    }
    const it = this.items[pos] as Extract<TItem, { kind: 'compact' }>
    this.items = this.items.map((x, i) => i === pos ? { ...it, phase, before: before ?? it.before, after, error, trigger: trigger ?? it.trigger, endTs: ts } : x)
  }

  updateCompactUsage(after: number) {
    const pos = this.items.findLastIndex((x) => x.kind === 'compact')
    const it = this.items[pos]
    if (it?.kind !== 'compact' || it.phase !== 'done' || it.after != null) return
    this.items = this.items.map((x, i) => i === pos ? { ...it, after } : x)
  }

  /** 应用一条 SDK 消息，返回是否有变化 */
  apply(m: any): boolean {
    if (!m || typeof m !== 'object') return false
    if (!m.parent_tool_use_id && typeof m.session_id === 'string') this.sessionId = m.session_id
    switch (m.type) {
      case 'desk_session':
        if (m.kind !== 'fork' && m.kind !== 'fresh') return false
        this.riskKeys.clear()
        this.msgId = ''
        this.sessionId = m.sessionId
        this.statusCompactId = ''
        this.toolBlocks.clear()
        this.toolIndex.clear()
        this.items = [...this.items, { kind: 'session', id: `session:${m.sessionId}:${m.at}`, sessionId: m.sessionId, sessionKind: m.kind, ts: m.at }]
        return true
      case 'stream_event':
        return this.onStream(m)
      case 'assistant':
        return this.onAssistant(m)
      case 'user':
        return this.onUser(m)
      case 'result':
        return this.onResult(m)
      case 'system':
        return this.onSystem(m)
      default:
        return false
    }
  }

  // ---------- 内部：容器定位（支持子代理嵌套） ----------
  private container(parent: string | null | undefined): TItem[] {
    if (parent) {
      const t = this.toolIndex.get(parent)
      if (t) {
        if (!t.children) t.children = []
        return t.children
      }
    }
    return this.items
  }

  private commit(parent: string | null | undefined) {
    // 触发 React 重渲染：浅拷贝受影响的路径
    if (parent) {
      const t = this.toolIndex.get(parent)
      if (t) {
        const copy = { ...t, children: t.children ? [...t.children] : [] }
        this.replaceTool(copy)
      }
    }
    this.items = [...this.items]
  }

  private replaceTool(copy: TItem & { kind: 'tool' }) {
    this.toolIndex.set(copy.id, copy)
    const swap = (arr: TItem[]): boolean => {
      for (let i = 0; i < arr.length; i++) {
        const it = arr[i]
        if (it.kind === 'tool') {
          if (it.id === copy.id) {
            arr[i] = copy
            return true
          }
          if (it.children && swap(it.children)) {
            arr[i] = { ...it }
            return true
          }
        }
      }
      return false
    }
    swap(this.items)
  }

  // ---------- 流式事件 ----------
  private onStream(m: any): boolean {
    if (m.parent_tool_use_id) return false
    const ev = m.event
    if (!ev) return false
    const now = Date.now()
    switch (ev.type) {
      case 'message_start':
        this.toolBlocks.clear()
        this.msgId = ev.message?.id ?? ''
        return false
      case 'content_block_start': {
        const b = ev.content_block
        const idx = ev.index
        if (b?.type === 'text') {
          this.items = [...this.items, { kind: 'text', id: `s:${this.msgId}:${idx}`, text: '', streaming: true, msgId: this.msgId, ts: now }]
          return true
        }
        if (b?.type === 'thinking') {
          this.items = [...this.items, { kind: 'thinking', id: `s:${this.msgId}:${idx}`, text: '', streaming: true, msgId: this.msgId, ts: now }]
          return true
        }
        if (b?.type === 'tool_use') {
          if (!this.toolIndex.has(b.id)) {
            const t: TItem & { kind: 'tool' } = { kind: 'tool', id: b.id, name: b.name, input: b.input ?? {}, status: 'running', ts: now, msgId: this.msgId }
            this.toolIndex.set(b.id, t)
            this.toolBlocks.set(idx, { id: b.id, parts: [] })
            this.items = [...this.items, t]
            return true
          }
        }
        return false
      }
      case 'content_block_delta': {
        const d = ev.delta
        const idx = ev.index
        const id = `s:${this.msgId}:${idx}`
        if (d?.type === 'text_delta' || d?.type === 'thinking_delta') {
          const field = d.type === 'text_delta' ? d.text : d.thinking
          const pos = this.items.findLastIndex((x) => x.id === id)
          if (pos >= 0) {
            const it = this.items[pos] as any
            const next = [...this.items]
            next[pos] = { ...it, text: it.text + (field ?? '') }
            this.items = next
            return true
          }
        }
        if (d?.type === 'input_json_delta') {
          // 不完整的 JSON 没有可展示的字段。按块收集，避免每片都抛解析异常、拷贝整条时间线。
          const block = this.toolBlocks.get(idx)
          if (block && typeof d.partial_json === 'string') block.parts.push(d.partial_json)
        }
        return false
      }
      case 'content_block_stop': {
        const block = this.toolBlocks.get(ev.index)
        if (block) {
          this.toolBlocks.delete(ev.index)
          const tool = this.toolIndex.get(block.id)
          if (!tool || tool.status !== 'running' || !block.parts.length) return false
          let input: unknown
          try { input = JSON.parse(block.parts.join('')) } catch { return false }
          if (!input || typeof input !== 'object' || Array.isArray(input)) return false
          this.replaceTool({ ...tool, input })
          this.items = [...this.items]
          return true
        }
        const id = `s:${this.msgId}:${ev.index}`
        const pos = this.items.findLastIndex((x) => x.id === id)
        if (pos >= 0) {
          const next = [...this.items]
          next[pos] = { ...(next[pos] as any), streaming: false }
          this.items = next
          return true
        }
        return false
      }
      default:
        return false
    }
  }

  // ---------- 完整 assistant 消息 ----------
  private onAssistant(m: any): boolean {
    const parent: string | null = m.parent_tool_use_id ?? null
    const msg = m.message
    const blocks: any[] = Array.isArray(msg?.content) ? msg.content : typeof msg?.content === 'string' ? [{ type: 'text', text: msg.content }] : []
    const mid: string = msg?.id ?? ''
    const ts = m.timestamp ? Date.parse(m.timestamp) || Date.now() : Date.now()
    const actualError = m.error || msg?.error
    const errorText = [typeof actualError === 'string' ? actualError : actualError ? JSON.stringify(actualError) : '', ...blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '')].join('\n')
    if (actualError && this.addRisk(errorText, ts)) {
      if (this.items.some((x) => x.kind === 'compact' && x.phase === 'running')) this.finishCompact('error', undefined, '压缩请求被供应商拒绝，请查看错误详情。')
      this.items = this.items.filter((x) => !((x.kind === 'text' || x.kind === 'thinking') && x.msgId === mid && !x.final))
      return true
    }
    let changed = false
    const arr = this.container(parent)

    blocks.forEach((b, i) => {
      if (b.type === 'text') {
        const text: string = b.text ?? ''
        if (!text.trim()) {
          // 丢弃对应的流式占位
          const pos = arr.findIndex((x) => x.kind === 'text' && x.streaming !== undefined && !x.final && x.msgId === mid)
          if (pos >= 0 && !parent) {
            arr.splice(pos, 1)
            changed = true
          }
          return
        }
        const pos = parent ? -1 : arr.findIndex((x) => x.kind === 'text' && !x.final && x.msgId === mid && x.id.startsWith('s:'))
        const item: TItem = { kind: 'text', id: `${m.uuid ?? nid('a')}:${i}`, text, final: true, msgId: mid, ts }
        if (pos >= 0) arr[pos] = item
        else arr.push(item)
        changed = true
      } else if (b.type === 'thinking') {
        const text: string = b.thinking ?? ''
        const pos = parent ? -1 : arr.findIndex((x) => x.kind === 'thinking' && !x.final && x.msgId === mid && x.id.startsWith('s:'))
        if (!text.trim()) {
          if (pos >= 0) {
            arr.splice(pos, 1)
            changed = true
          }
          return
        }
        const item: TItem = { kind: 'thinking', id: `${m.uuid ?? nid('t')}:${i}`, text, final: true, msgId: mid, ts }
        if (pos >= 0) arr[pos] = item
        else arr.push(item)
        changed = true
      } else if (b.type === 'tool_use') {
        const existing = this.toolIndex.get(b.id)
        if (existing) {
          for (const [index, block] of this.toolBlocks) if (block.id === b.id) this.toolBlocks.delete(index)
          const copy: TItem & { kind: 'tool' } = { ...existing, name: b.name, input: b.input ?? {} }
          this.replaceTool(copy)
          // 若 existing 位于 arr 内，replaceTool 已处理；否则忽略
        } else {
          const t: TItem & { kind: 'tool' } = { kind: 'tool', id: b.id, name: b.name, input: b.input ?? {}, status: 'running', ts, msgId: mid }
          this.toolIndex.set(b.id, t)
          arr.push(t)
        }
        changed = true
      }
    })
    if (changed) this.commit(parent)
    if (m.error && m.error !== 'unknown') {
      this.addNotice('error', `模型返回错误：${m.error}`)
      changed = true
    }
    return changed
  }

  // ---------- user 消息：工具结果 / 历史中的用户文本 ----------
  private onUser(m: any): boolean {
    const msg = m.message
    const content = msg?.content
    const parent: string | null = m.parent_tool_use_id ?? null
    let changed = false
    const ts = m.timestamp ? Date.parse(m.timestamp) || Date.now() : Date.now()

    if (Array.isArray(content)) {
      const texts: string[] = []
      const images: string[] = []
      for (const b of content) {
        if (b.type === 'tool_result') {
          const t = this.toolIndex.get(b.tool_use_id)
          if (t) {
            const copy: TItem & { kind: 'tool' } = {
              ...t,
              status: b.is_error ? 'error' : 'done',
              result: toolResultToText(b.content),
              resultData: m.tool_use_result ?? m.toolUseResult,
              endTs: ts
            }
            this.replaceTool(copy)
            changed = true
          }
        } else if (b.type === 'text') {
          texts.push(b.text ?? '')
        } else if (b.type === 'image' && b.source?.type === 'base64') {
          images.push(`data:${b.source.media_type};base64,${b.source.data}`)
        }
      }
      if (this.opts.history && !parent && (texts.length || images.length)) {
        const { text: body, files } = extractAttachments(texts.join('\n'))
        const text = this.cleanUserText(body)
        if (text || images.length || files.length) {
          this.riskKeys.clear()
          this.items = [...this.items, { kind: 'user', id: m.uuid ?? nid('u'), text, images, files: files.length ? files : undefined, ts }]
          return true
        }
      }
    } else if (typeof content === 'string' && this.opts.history && !parent) {
      const { text: body, files } = extractAttachments(content)
      const text = this.cleanUserText(body)
      if (text || files.length) {
        this.riskKeys.clear()
        this.items = [...this.items, { kind: 'user', id: m.uuid ?? nid('u'), text, images: [], files: files.length ? files : undefined, ts }]
        return true
      }
    }
    if (changed) this.items = [...this.items]
    return changed
  }

  private cleanUserText(raw: string): string {
    let t = stripSystemTags(raw)
    if (!t) return ''
    if (t.startsWith('Caveat: The messages below were generated by the user while running local commands')) return ''
    if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) return ''
    const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(t)
    if (cmd) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)
      return `${cmd[1].trim()} ${args ? args[1].trim() : ''}`.trim()
    }
    if (t.startsWith('[Request interrupted by user')) return ''
    return t
  }

  private onResult(m: any): boolean {
    this.toolBlocks.clear()
    const rawText = Array.isArray(m.errors) ? m.errors.join('\n') : typeof m.result === 'string' ? m.result : ''
    // 用户中断时 CLI 会带上内部诊断行（[ede_diagnostic] …），不是真正的错误，也不该展示给用户
    const diagnostic = /^\s*\[ede_diagnostic\]/.test(rawText) || /^\s*\[Request interrupted/.test(rawText)
    const isError = !diagnostic && (!!m.is_error || (typeof m.subtype === 'string' && m.subtype.startsWith('error') && m.subtype !== 'error_during_execution'))
    const risk = isError && this.addRisk(rawText)
    if (isError && this.items.some((x) => x.kind === 'compact' && x.phase === 'running')) this.finishCompact('error', undefined, risk ? '压缩请求被供应商拒绝，请查看错误详情。' : rawText || '原生压缩未完成')
    if (!risk) this.items = [
      ...this.items,
      {
        kind: 'turn',
        id: m.uuid ?? nid('r'),
        subtype: m.subtype ?? 'success',
        isError,
        costUsd: m.total_cost_usd,
        durationMs: m.duration_ms,
        numTurns: m.num_turns,
        text: isError ? rawText : undefined,
        ts: Date.now()
      }
    ]
    // 收尾：把仍在 running 的工具标为完成/中断（如被打断）
    if (m.subtype === 'error_during_execution') {
      this.items = this.items.map((x) => (x.kind === 'tool' && x.status === 'running' ? ({ ...x, status: 'error', result: x.result ?? '已中断' } as TItem) : x))
    }
    // 流式残留占位清理
    this.items = this.items.filter((x) => !((x.kind === 'text' || x.kind === 'thinking') && x.streaming && !x.final && !x.text.trim()))
    return true
  }

  private onSystem(m: any): boolean {
    switch (m.subtype) {
      case 'status':
        if (m.status === 'compacting') {
          this.beginCompact('unknown')
          return true
        }
        if (m.compact_result) {
          // compact_boundary 已结束的压缩不再追加第二条。
          const last = this.items.findLast((x) => x.kind === 'compact')
          if (last?.kind === 'compact' && last.phase !== 'running') return false
          this.finishCompact(m.compact_result === 'success' ? 'done' : 'error', undefined, m.compact_error)
          if (m.compact_result === 'success') this.statusCompactId = this.items.findLast((x) => x.kind === 'compact')?.id ?? ''
          return true
        }
        return false
      case 'compact_boundary': {
        const md = m.compact_metadata ?? {}
        const trigger = md.trigger === 'auto' ? 'auto' : md.trigger === 'manual' ? 'manual' : undefined
        const before = typeof md.pre_tokens === 'number' && Number.isFinite(md.pre_tokens) ? md.pre_tokens : undefined
        const after = typeof md.post_tokens === 'number' && Number.isFinite(md.post_tokens) ? md.post_tokens : undefined
        const ts = m.timestamp ? Date.parse(m.timestamp) || Date.now() : Date.now()
        if (m.uuid && this.items.some((x) => x.kind === 'compact' && x.id === m.uuid)) return false
        const statusItem = this.statusCompactId && this.items.find((x) => x.id === this.statusCompactId)
        if (statusItem && statusItem.kind === 'compact' && statusItem.phase === 'done') {
          this.items = this.items.map((x) => x.id === statusItem.id ? { ...statusItem, before: before ?? statusItem.before, after: after ?? statusItem.after, trigger: trigger ?? statusItem.trigger } : x)
        } else this.finishCompact('done', after, undefined, before, trigger, ts)
        this.statusCompactId = ''
        if (m.uuid) {
          const pos = this.items.findLastIndex((x) => x.kind === 'compact')
          this.items = this.items.map((x, i) => i === pos ? { ...x, id: m.uuid } : x)
        }
        return true
      }
      case 'api_retry':
        this.addNotice('warn', `接口请求失败，正在重试（第 ${m.attempt ?? '?'} 次）${m.error ? '：' + m.error : ''}`)
        return true
      default:
        return false
    }
  }
}

/** 计算时间线里涉及的文件改动 */
export interface FileChange {
  path: string
  tool: string
  edits: { old: string; new: string }[]
  isNew: boolean
  status: 'running' | 'done' | 'error'
}

export function collectFileChanges(items: TItem[]): FileChange[] {
  const map = new Map<string, FileChange>()
    const visit = (arr: TItem[]) => {
      for (const it of arr) {
        if (it.kind !== 'tool') continue
        if (it.children) visit(it.children)
      const inp = it.input ?? {}
      const path: string | undefined = inp.file_path ?? inp.notebook_path
      if (!path || it.status === 'error') continue
      let edits: { old: string; new: string }[] = []
      let isNew = false
      if (it.name === 'Edit') edits = [{ old: inp.old_string ?? '', new: inp.new_string ?? '' }]
      else if (it.name === 'MultiEdit') edits = (inp.edits ?? []).map((e: any) => ({ old: e.old_string ?? '', new: e.new_string ?? '' }))
      else if (it.name === 'Write') {
        edits = [{ old: '', new: inp.content ?? '' }]
        isNew = true
      } else if (it.name === 'NotebookEdit') edits = [{ old: '', new: inp.new_source ?? '' }]
      else continue
      const prev = map.get(path)
      if (prev) {
        prev.edits.push(...edits)
        prev.status = it.status
        prev.isNew = prev.isNew && isNew
      } else map.set(path, { path, tool: it.name, edits, isNew, status: it.status })
    }
  }
  visit(items)
  return [...map.values()]
}

export interface TodoItem {
  content: string
  status: string
  activeForm?: string
}

/** 汇总任务清单：兼容旧版 TodoWrite 与新版 TaskCreate / TaskUpdate */
export function latestTodos(items: TItem[]): TodoItem[] | null {
  let legacy: TodoItem[] | null = null
  const v2: (TodoItem & { id: string })[] = []
  const visit = (arr: TItem[]) => {
    for (const it of arr) {
      if (it.kind === 'session') {
        legacy = null
        v2.length = 0
        continue
      }
      if (it.kind !== 'tool') continue
      if (it.name === 'TodoWrite' && Array.isArray(it.input?.todos)) legacy = it.input.todos
      else if (it.name === 'TaskCreate' && it.input?.subject) {
        const m = /#?(\d+)/.exec(it.result ?? '')
        v2.push({ id: m ? m[1] : String(v2.length + 1), content: it.input.subject, activeForm: it.input.activeForm, status: 'pending' })
      } else if (it.name === 'TaskUpdate' && it.input?.taskId != null) {
        const t = v2.find((x) => x.id === String(it.input.taskId))
        if (t) {
          if (it.input.status) t.status = it.input.status === 'deleted' ? 'deleted' : it.input.status
          if (it.input.subject) t.content = it.input.subject
        }
      }
      if (it.children) visit(it.children)
    }
  }
  visit(items)
  if (v2.length) return v2.filter((t) => t.status !== 'deleted')
  return legacy
}
