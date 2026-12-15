import type { Query, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { expandCompactHistory } from './compactHistory'
import type { TaskMeta } from '@shared/types'
import type { ContextInfo, SessionPart } from '@shared/context'

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
type Usage = Awaited<ReturnType<Query['getContextUsage']>>
export const sessionOf = (taskId: string, meta?: TaskMeta) => meta?.activeSessionId || taskId
export function getParts(taskId: string, meta?: TaskMeta): SessionPart[] {
  return meta?.sessions?.length ? meta.sessions : [{ id: taskId, kind: 'original', at: meta?.createdAt ?? 0 }]
}

/** 旧任务无需迁移；只给确实在 DeskCode 内切换过的会话建立反向索引。 */
export function sessionOwners(metas: Record<string, TaskMeta>): Map<string, string> {
  const owners = new Map<string, string>()
  for (const meta of Object.values(metas)) {
    for (const part of meta.sessions ?? []) if (part.id !== meta.id) owners.set(part.id, meta.id)
  }
  return owners
}

/** 保留原有的按编号查找后备路径，以支持重命名项目、整理工作目录。 */
export async function readConversation(sdk: Sdk, sessionId: string, cwd?: string): Promise<SessionMessage[]> {
  if (cwd) {
    try {
      const rows = await sdk.getSessionMessages(sessionId, { dir: cwd, includeSystemMessages: true })
      if (rows.length) return expandCompactHistory(sessionId, rows)
    } catch { /* 继续在本机按编号查询 */ }
  }
  try { return await expandCompactHistory(sessionId, await sdk.getSessionMessages(sessionId, { includeSystemMessages: true })) } catch { return [] }
}

const names: Record<string, string> = {
  system_prompt: '系统提示词', system_tools: '系统工具', mcp_tools: '外部工具', mcp_instructions: '外部工具说明',
  custom_agents: '自定义智能体', memory_files: '记忆文件', skills: '技能', messages: '对话与工具结果'
}
const valid = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0

export function summarizeContext(raw: Usage, sessionId: string, count: number, full: boolean): ContextInfo | null {
  if (!raw || !valid(raw.totalTokens) || !valid(raw.maxTokens) || !raw.maxTokens || typeof raw.isAutoCompactEnabled !== 'boolean') return null
  const used = raw.totalTokens
  const max = raw.maxTokens
  const categories: ContextInfo['categories'] = []
  for (const row of full ? raw.categories ?? [] : []) {
    if (row.kind !== 'used' || row.isDeferred || !valid(row.tokens) || !row.tokens) continue
    const name = names[row.id ?? ''] || '其他用量'
    const existing = categories.find((item) => item.name === name)
    if (existing) existing.tokens += row.tokens
    else categories.push({ name, tokens: row.tokens })
  }
  return {
    sessionId, used, max, percent: valid(raw.percentage) ? raw.percentage : Math.round(used / max * 100), model: String(raw.model ?? '').slice(0, 200),
    auto: raw.isAutoCompactEnabled,
    threshold: raw.isAutoCompactEnabled && valid(raw.autoCompactThreshold) ? raw.autoCompactThreshold / max * 100 : undefined,
    categories, count, at: Date.now(), estimated: !full
  }
}
