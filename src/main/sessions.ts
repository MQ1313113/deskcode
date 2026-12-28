import type { Query, SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { expandCompactHistory, historyWarning } from './compactHistory'
import { archiveConversation, readArchivedConversation } from './conversationArchive'
import type { TaskMeta } from '@shared/types'
import type { ContextInfo, SessionPart } from '@shared/context'

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
type Usage = Awaited<ReturnType<Query['getContextUsage']>>
let localReader: Sdk['getSessionMessages'] | undefined
/** 生产使用后台线程读取本地 SDK 日志；不改变 SDK 当前分支确认的语义。 */
export function configureSessionReader(reader: Sdk['getSessionMessages']): void { localReader = reader }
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

/** 原始会话用于确认当前分支，本地存档独立保留展示原文；异常不再静默返回空数组。 */
export async function readConversation(sdk: Sdk, sessionId: string, cwd?: string): Promise<SessionMessage[]> {
  let archived: SessionMessage[] = []
  const warnings: SessionMessage[] = []
  try { archived = await readArchivedConversation(sessionId) }
  catch (error) {
    console.error('[history] 读取独立存档失败', sessionId, error)
    warnings.push(historyWarning('独立聊天存档读取失败，已保留原文件；当前尝试从 Claude Code 原始会话恢复。'))
  }
  let rows: SessionMessage[] = []
  let readError: unknown
  let succeeded = false
  const getMessages = localReader ?? sdk.getSessionMessages
  if (cwd) {
    try {
      rows = await getMessages(sessionId, { dir: cwd, includeSystemMessages: true })
      succeeded = true
    } catch (error) { readError = error }
  }
  if (!rows.length) {
    try {
      rows = await getMessages(sessionId, { includeSystemMessages: true })
      succeeded = true
    } catch (error) { readError = error }
  }
  if (!rows.length) {
    if (archived.length) return [...archived, ...warnings, historyWarning('暂时无法从 Claude Code 读取会话，当前显示 DeskCode 本地存档；原始文件未被修改。')]
    if (!succeeded || readError !== undefined || warnings.length) throw new Error('历史记录读取失败，原有记录未被清空。请重试，并检查本地会话目录及磁盘空间。', { cause: readError })
    return []
  }
  const restored = await expandCompactHistory(sessionId, rows, cwd)
  const notices = restored.filter((row: any) => row.type === 'deskcode_history_warning')
  const complete = restored.filter((row: any) => row.type !== 'deskcode_history_warning')
  try {
    // archive 返回最终合并/提交后的副本；复用已验证指纹，不再第三次全文件读取。
    // 上面的 SDK 原始会话读取仍必须执行，以确认当前分支，不能只相信展示缓存。
    const saved = await archiveConversation(sessionId, complete)
    return [...saved, ...warnings, ...notices]
  } catch (error) {
    console.error('[history] 合并或保存独立存档失败', sessionId, error)
    // 分支不确定时宁可提示、保留原件，也不无锚点拼接或覆盖已有历史。
    return [...(archived.length ? archived : complete), ...warnings, ...notices,
      historyWarning(archived.length ? '原始会话与本地存档暂时无法安全合并，当前保留已有存档；请重试，两个原文件均未被覆盖。' : '聊天原文已读出，但独立存档保存失败；请检查磁盘空间和目录权限。')]
  }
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
