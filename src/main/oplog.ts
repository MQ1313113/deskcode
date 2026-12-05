import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dataDir } from './store'
import type { OpLogEntry } from '@shared/types'

const MAX_BYTES = 8 * 1024 * 1024

let listeners: ((e: OpLogEntry) => void)[] = []
export function onOpLog(cb: (e: OpLogEntry) => void) {
  listeners.push(cb)
}

const file = () => join(dataDir(), 'oplog.jsonl')

function rotateIfNeeded() {
  try {
    const f = file()
    if (existsSync(f) && statSync(f).size > MAX_BYTES) renameSync(f, join(dataDir(), `oplog-${Date.now()}.jsonl`))
  } catch {
    /* ignore */
  }
}

/** 记录一条操作。所有用户操作、智能体的工具调用、系统事件都会落盘，可在「操作记录」页查看与导出。 */
export function oplog(actor: OpLogEntry['actor'], action: string, extra: { taskId?: string; cwd?: string; detail?: string } = {}) {
  const entry: OpLogEntry = {
    id: randomUUID(),
    ts: Date.now(),
    actor,
    action,
    taskId: extra.taskId,
    cwd: extra.cwd,
    detail: extra.detail ? extra.detail.slice(0, 600) : undefined
  }
  try {
    rotateIfNeeded()
    appendFileSync(file(), JSON.stringify(entry) + '\n', 'utf8')
  } catch (e) {
    console.error('[oplog] 写入失败', e)
  }
  for (const l of listeners) l(entry)
  return entry
}

export interface OpLogQuery {
  taskId?: string
  actor?: OpLogEntry['actor']
  search?: string
  limit?: number
}

export function readOpLog(q: OpLogQuery = {}): OpLogEntry[] {
  const f = file()
  if (!existsSync(f)) return []
  const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean)
  const out: OpLogEntry[] = []
  const s = q.search?.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e = JSON.parse(lines[i]) as OpLogEntry
      if (q.taskId && e.taskId !== q.taskId) continue
      if (q.actor && e.actor !== q.actor) continue
      if (s && !(`${e.action} ${e.detail ?? ''} ${e.cwd ?? ''}`.toLowerCase().includes(s))) continue
      out.push(e)
      if (out.length >= (q.limit ?? 500)) break
    } catch {
      /* 跳过损坏行 */
    }
  }
  return out
}

export function exportOpLogCsv(): string {
  const rows = readOpLog({ limit: 100000 }).reverse()
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
  return ['时间,操作者,动作,任务ID,目录,详情', ...rows.map((r) => [new Date(r.ts).toISOString(), r.actor, r.action, r.taskId, r.cwd, r.detail].map(esc).join(','))].join('\n')
}

/** 给工具调用生成简短、可读、不泄露大段内容的摘要 */
export function summarizeToolInput(name: string, input: any): string {
  if (!input || typeof input !== 'object') return ''
  switch (name) {
    case 'Bash':
      return String(input.command ?? '').slice(0, 300)
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return String(input.file_path ?? input.notebook_path ?? '')
    case 'Glob':
    case 'Grep':
      return String(input.pattern ?? '')
    case 'WebFetch':
      return String(input.url ?? '')
    case 'WebSearch':
      return String(input.query ?? '')
    case 'mcp__deskcode__service_start':
    case 'mcp__deskcode__service_stop':
    case 'mcp__deskcode__service_restart':
    case 'mcp__deskcode__service_logs':
      return String(input.service ?? '')
    case 'mcp__deskcode__service_add':
      return `${String(input.name ?? '')} · ${String(input.command ?? '')}`.slice(0, 300)
    default:
      try {
        return JSON.stringify(input).slice(0, 200)
      } catch {
        return ''
      }
  }
}
