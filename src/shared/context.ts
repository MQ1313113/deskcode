/** 仅向界面提供统计数字，绝不转发设置、文件路径或提示词内容。 */
export interface ContextInfo {
  sessionId: string
  used: number
  max: number
  percent: number
  model: string
  auto: boolean
  threshold?: number
  categories: { name: string; tokens: number }[]
  count: number
  at: number
  estimated: boolean
}

export type SessionKind = 'fresh' | 'fork'
export interface SessionPart {
  id: string
  kind: SessionKind | 'original'
  at: number
  /** SDK 复制时会重写 UUID。记下副本中最后一条继承消息，不按消息数量截断。 */
  inheritedEnd?: string
}
export type SessionAction = { ok: boolean; error?: string }

/** 只供实际错误通道调用。普通的鉴权、地区、额度、仓库 403 不能提示复制会话。 */
export function riskDetails(text: string): { ids: string[] } | null {
  if (typeof text !== 'string' || !/\b403\b/.test(text) || !/(?:反滥用机制|anti[- ]abuse mechanism)/i.test(text)) return null
  const ids = new Set<string>()
  for (const match of text.matchAll(/\brequest(?:_ori)?[ _-]id\s*[:：]\s*([a-z0-9_-]{6,128})/gi)) ids.add(match[1])
  return { ids: [...ids].slice(0, 4) }
}
