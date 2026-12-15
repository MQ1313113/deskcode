import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { readdir, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { loadShellEnv } from './claude'

/** SDK 只返回最近一次压缩后的上下文。仅当它返回了压缩摘要时，按边界 UUID 验证并补齐本地展示历史。
 * 不按文件顺序扫入全部消息：不能混入已撤回的分支、子代理、内部摘要或其它会话。
 */
export async function expandCompactHistory(sid: string, rows: SessionMessage[]): Promise<SessionMessage[]> {
  if (!rows.some((m: any) => m.isCompactSummary) || !/^[a-f\d-]{36}$/i.test(sid)) return rows
  const visible = rows.filter((m: any) => !m.isCompactSummary)
  const anchor = rows.find((m) => m.type === 'system')?.uuid
  if (!anchor) return visible
  try {
    const dir = join(process.env.CLAUDE_CONFIG_DIR || (await loadShellEnv()).CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(dir, entry.name, `${sid}.jsonl`)
      const stat = await lstat(file).catch(() => null)
      if (!stat?.isFile() || stat.size > 64 * 1024 * 1024) continue
      const byId = new Map<string, any>()
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line) continue
        try {
          const item = JSON.parse(line)
          if (item.sessionId === sid && item.uuid && !item.isSidechain) byId.set(item.uuid, item)
        } catch { /* 忽略未写完的末行 */ }
      }
      let record = byId.get(anchor)
      if (record?.subtype !== 'compact_boundary') continue
      const result: SessionMessage[] = []
      const visited = new Set<string>()
      const tail = visible.filter((m) => m.uuid !== anchor)
      const kept = new Set(tail.map((m) => m.uuid))
      while (record && !visited.has(record.uuid)) {
        visited.add(record.uuid)
        const { type, uuid, timestamp, message } = record
        const common = { type, uuid, timestamp, session_id: sid, parent_tool_use_id: null, parent_agent_id: null }
        const boundary = type === 'system' && record.subtype === 'compact_boundary'
        if (boundary) {
          const md = record.compactMetadata ?? {}
          result.push({ ...common, message, subtype: 'compact_boundary', compact_metadata: {
            trigger: md.trigger, pre_tokens: md.preTokens, post_tokens: md.postTokens
          } } as SessionMessage)
        } else if (!kept.has(uuid) && (type === 'user' || type === 'assistant') && message && !record.isMeta && !record.isCompactSummary && !record.isVisibleInTranscriptOnly) {
          result.push({ ...common, message })
        }
        record = byId.get(boundary ? record.logicalParentUuid : record.parentUuid)
      }
      return result.reverse().concat(tail)
    }
  } catch { /* 旧记录已清理、或本机存储格式变化：保留 SDK 可展示的消息 */ }
  return visible
}
