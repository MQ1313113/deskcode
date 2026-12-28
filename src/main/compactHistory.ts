import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { createReadStream } from 'node:fs'
import { readdir, lstat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { setImmediate as yieldHistory } from 'node:timers/promises'
import { homedir } from 'node:os'
import { loadShellEnv } from './claude'

const validSession = (id: string) => /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
export const historyWarning = (message: string): SessionMessage => ({ type: 'deskcode_history_warning', message } as unknown as SessionMessage)
const isBoundary = (row: any) => row?.type === 'system' && row.subtype === 'compact_boundary'

interface HistoryParsing {
  parse(text: string): Promise<any>
  restore(sessionId: string, rows: SessionMessage[], byId: Map<string, any>, code: string): Promise<SessionMessage[]>
}
let backgroundParsing: HistoryParsing | undefined
export function configureHistoryParsing(parser: HistoryParsing): void { backgroundParsing = parser }

/** 只沿 SDK 当前分支中实际存在的压缩边界追溯，不按磁盘顺序拼入撤回分支。 */
export function restoreCompactRows(sid: string, rows: SessionMessage[], byId: Map<string, any>): SessionMessage[] {
  // 自包含，生产环境将此同一函数交给 worker；不维护第二套分支恢复算法。
  const isBoundary = (row: any) => row?.type === 'system' && row.subtype === 'compact_boundary'
  const historyWarning = (message: string): SessionMessage => ({ type: 'deskcode_history_warning', message } as unknown as SessionMessage)
  const visible = rows.filter((m: any) => !m.isCompactSummary)
  const canonical = new Map(visible.map((m) => [m.uuid, m]))
  const emitted = new Set<string>()
  const output: SessionMessage[] = []
  let incomplete = false
  let foundBoundary = false
  const convert = (row: any): SessionMessage | undefined => {
    if (row.isSidechain || row.teamName || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return
    const known = canonical.get(row.uuid)
    if (isBoundary(row)) {
      const md = row.compactMetadata ?? {}
      return { ...known, type: 'system', uuid: row.uuid, session_id: sid, timestamp: row.timestamp,
        parent_tool_use_id: null, parent_agent_id: null, message: row.message,
        subtype: 'compact_boundary', compact_metadata: { trigger: md.trigger, pre_tokens: md.preTokens, post_tokens: md.postTokens }
      } as SessionMessage
    }
    if (known) return known
    if ((row.type !== 'user' && row.type !== 'assistant') || !row.message) return
    return { type: row.type, uuid: row.uuid, session_id: sid, timestamp: row.timestamp,
      parent_tool_use_id: null, parent_agent_id: null, message: row.message } as SessionMessage
  }
  const push = (row: SessionMessage) => {
    if (row.uuid && emitted.has(row.uuid)) return
    if (row.uuid) emitted.add(row.uuid)
    output.push(row)
  }
  const ancestors = (start: string | null | undefined) => {
    const chain: any[] = []
    const visited = new Set<string>()
    let id = start
    while (id) {
      if (visited.has(id)) { incomplete = true; break }
      visited.add(id)
      const record = byId.get(id)
      if (!record || record.isSidechain || record.teamName) { incomplete = true; break }
      chain.push(record)
      if (isBoundary(record)) {
        foundBoundary = true
        // 显式 null 不可被当作 falsy 而错误改走另一条分支。
        id = record.logicalParentUuid !== undefined ? record.logicalParentUuid : record.parentUuid
        if (!id) incomplete = true
      } else id = record.parentUuid
    }
    for (const record of chain.reverse()) {
      const converted = convert(record)
      if (converted) push(converted)
    }
  }
  for (const row of visible) {
    const raw = byId.get(row.uuid)
    if (isBoundary(raw)) {
      foundBoundary = true
      const parent = raw.logicalParentUuid !== undefined ? raw.logicalParentUuid : raw.parentUuid
      if (!parent) incomplete = true
      ancestors(parent)
      push(convert(raw) ?? row)
    } else push(row)
  }
  // 有些 SDK 版本不返回 system 边界。只从本轮已确认 UUID 追到边界，绝不猜最后一个磁盘分支。
  if (!foundBoundary) {
    const seed = [...visible].reverse().find((row) => byId.has(row.uuid))
    if (seed) {
      const chain: any[] = []
      const seen = new Set<string>()
      let raw = byId.get(seed.uuid)
      while (raw && !seen.has(raw.uuid) && !raw.isSidechain && !raw.teamName) {
        seen.add(raw.uuid); chain.push(raw)
        if (isBoundary(raw)) break
        raw = byId.get(raw.parentUuid)
      }
      const boundary = chain.find(isBoundary)
      if (boundary) {
        foundBoundary = true
        const tail = output.splice(0)
        emitted.clear()
        const parent = boundary.logicalParentUuid !== undefined ? boundary.logicalParentUuid : boundary.parentUuid
        if (!parent) incomplete = true
        ancestors(parent)
        const converted = convert(boundary)
        if (converted) push(converted)
        for (const row of tail) push(row)
      }
    }
  }
  if (rows.some((row: any) => row.isCompactSummary) && !foundBoundary) incomplete = true
  if (incomplete) output.push(historyWarning('此会话的部分早期记录尚未完整恢复。已保留可读取内容和本地存档；请勿删除原始会话文件。'))
  return output
}

/** 不设置 64MB 静默截断线；逐行读取，兼容运行中尚未写完的最后一行。 */
export async function expandCompactHistory(sid: string, rows: SessionMessage[], cwd?: string): Promise<SessionMessage[]> {
  if (!validSession(sid)) return rows
  const visible = rows.filter((row: any) => !row.isCompactSummary)
  let base: string
  try { base = process.env.CLAUDE_CONFIG_DIR || (await loadShellEnv()).CLAUDE_CONFIG_DIR || join(homedir(), '.claude') }
  catch { base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') }
  const root = join(base, 'projects')
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const encoded = cwd?.replace(/[^a-zA-Z0-9]/g, '-')
    entries.sort((a, b) => Number(b.name === encoded) - Number(a.name === encoded))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const file = join(root, entry.name, `${sid}.jsonl`)
      const stat = await lstat(file).catch(() => null)
      if (!stat?.isFile()) continue
      const byId = new Map<string, any>()
      const input = createReadStream(file, { encoding: 'utf8' })
      const lines = createInterface({ input, crlfDelay: Infinity })
      let malformed = false
      let pendingInvalid = false
      let parsed = 0
      try {
        for await (const line of lines) {
          if (++parsed % 128 === 0) await yieldHistory()
          if (!line.trim()) continue
          // 只允许最后一条未写完；中间坏行必须明确提示。
          if (pendingInvalid) malformed = true
          pendingInvalid = false
          try {
            const row = backgroundParsing && line.length > 64 * 1024 ? await backgroundParsing.parse(line) : JSON.parse(line)
            if (row.sessionId === sid && row.uuid && !row.isSidechain && !row.teamName) byId.set(row.uuid, row)
          } catch { pendingInvalid = true }
        }
      } finally { lines.close(); input.destroy() }
      if (rows.length && !rows.some((row) => byId.has(row.uuid))) continue
      if (!rows.length) continue // 无 SDK 分支锚点，不从全目录猜测当前分支。
      const result = backgroundParsing ? await backgroundParsing.restore(sid, rows, byId, restoreCompactRows.toString()) : restoreCompactRows(sid, rows, byId)
      if (malformed) result.push(historyWarning('原始历史中有无法解析的记录，当前展示可能不完整；原文件未被修改。'))
      return result
    }
  } catch (error) {
    console.error('[history] 读取原始会话失败', sid, error)
    return [...visible, historyWarning('读取原始历史失败，当前可能仅显示部分对话；原文件未被修改，请重试。')]
  }
  if (rows.some((row: any) => row.isCompactSummary)) return [...visible, historyWarning('暂时找不到压缩前的原始会话记录，当前可能仅显示部分对话。')]
  return visible
}
