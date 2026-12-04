// 把 Claude Agent SDK 的消息流（实时 / 历史）统一转换为界面可渲染的时间线条目。
// 渲染进程与主进程都可使用，不依赖任何运行时库。
import { extractAttachments, type FileAttachment } from './attachments'

export type TItem =
  | { kind: 'user'; id: string; text: string; images: string[]; files?: FileAttachment[]; ts: number }
  | { kind: 'text'; id: string; text: string; streaming?: boolean; final?: boolean; msgId?: string; ts: number }
  | { kind: 'thinking'; id: string; text: string; streaming?: boolean; final?: boolean; msgId?: string; ts: number }
  | {
      kind: 'tool'
      id: string // tool_use_id
      name: string
      input: any
      partial?: string
      status: 'running' | 'done' | 'error'
      result?: string
      resultData?: any
      ts: number
      endTs?: number
      children?: TItem[]
      msgId?: string
    }
  | { kind: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string; ts: number }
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
  private toolIndex = new Map<string, TItem & { kind: 'tool' }>()

  constructor(opts: BuilderOptions = {}) {
    this.opts = opts
  }

  setHistoryMode(on: boolean) {
    this.opts = { ...this.opts, history: on }
  }

  /** 追加一条本地创建的用户消息（实时场景，SDK 不回显用户文本） */
  addUser(text: string, images: string[] = [], files: FileAttachment[] = [], ts = Date.now()) {
    this.items = [...this.items, { kind: 'user', id: nid('u'), text, images, files: files.length ? files : undefined, ts }]
  }

  addNotice(level: 'info' | 'warn' | 'error', text: string, ts = Date.now()) {
    this.items = [...this.items, { kind: 'notice', id: nid('n'), level, text, ts }]
  }

  /** 应用一条 SDK 消息，返回是否有变化 */
  apply(m: any): boolean {
    if (!m || typeof m !== 'object') return false
    switch (m.type) {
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
      case 'deskcode_error':
        this.addNotice('error', `任务异常中断：${m.error ?? '未知错误'}`, m.timestamp ? Date.parse(m.timestamp) || Date.now() : Date.now())
        return true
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
            const t: TItem & { kind: 'tool' } = { kind: 'tool', id: b.id, name: b.name, input: b.input ?? {}, partial: '', status: 'running', ts: now, msgId: this.msgId }
            this.toolIndex.set(b.id, t)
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
          const pos = this.items.findIndex((x) => x.id === id)
          if (pos >= 0) {
            const it = this.items[pos] as any
            const next = [...this.items]
            next[pos] = { ...it, text: it.text + (field ?? '') }
            this.items = next
            return true
          }
        }
        if (d?.type === 'input_json_delta') {
          // 找到最近一个 running 的工具（按 msgId 与出现顺序）
          for (let i = this.items.length - 1; i >= 0; i--) {
            const it = this.items[i]
            if (it.kind === 'tool' && it.status === 'running' && it.msgId === this.msgId) {
              const copy = { ...it, partial: (it.partial ?? '') + (d.partial_json ?? '') }
              try {
                copy.input = JSON.parse(copy.partial || '{}')
              } catch {
                /* 尚未完整 */
              }
              this.toolIndex.set(copy.id, copy)
              const next = [...this.items]
              next[i] = copy
              this.items = next
              return true
            }
          }
        }
        return false
      }
      case 'content_block_stop': {
        const id = `s:${this.msgId}:${ev.index}`
        const pos = this.items.findIndex((x) => x.id === id)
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
          const copy: TItem & { kind: 'tool' } = { ...existing, name: b.name, input: b.input ?? {}, partial: undefined }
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
          this.items = [...this.items, { kind: 'user', id: m.uuid ?? nid('u'), text, images, files: files.length ? files : undefined, ts }]
          return true
        }
      }
    } else if (typeof content === 'string' && this.opts.history && !parent) {
      const { text: body, files } = extractAttachments(content)
      const text = this.cleanUserText(body)
      if (text || files.length) {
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
    const rawText = Array.isArray(m.errors) ? m.errors.join('\n') : typeof m.result === 'string' ? m.result : ''
    // 用户中断时 CLI 会带上内部诊断行（[ede_diagnostic] …），不是真正的错误，也不该展示给用户
    const diagnostic = /^\s*\[ede_diagnostic\]/.test(rawText) || /^\s*\[Request interrupted/.test(rawText)
    const isError = !diagnostic && (!!m.is_error || (typeof m.subtype === 'string' && m.subtype.startsWith('error') && m.subtype !== 'error_during_execution'))
    this.items = [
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
      case 'compact_boundary':
        this.addNotice('info', '对话上下文已自动压缩')
        return true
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
