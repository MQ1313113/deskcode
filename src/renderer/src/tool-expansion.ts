import type { TItem } from '@shared/timeline'

/** 只缓存显式操作；自动展开仍由 ToolCard 当前的工具类型/状态决定。 */
export const TOOL_EXPANSION_LIMIT = 1024

export class ToolExpansionCache {
  private readonly entries = new Map<string, { open: boolean; forcedSeq: number }>()

  constructor(private readonly limit = TOOL_EXPANSION_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('工具展开缓存容量必须为正整数')
  }

  get size() { return this.entries.size }

  read(key: string): boolean | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    this.touch(key, entry)
    return entry.open
  }

  setManual(key: string, open: boolean) {
    this.touch(key, { open, forcedSeq: this.entries.get(key)?.forcedSeq ?? 0 })
  }

  /** 同一次搜索不因重挂载覆盖之后的手动折叠；新的搜索仍可强制展开。 */
  force(key: string, seq: number): boolean {
    if (!Number.isSafeInteger(seq) || seq <= 0) return false
    const entry = this.entries.get(key)
    if (entry && seq <= entry.forcedSeq) return false
    this.touch(key, { open: true, forcedSeq: seq })
    return true
  }

  private touch(key: string, entry: { open: boolean; forcedSeq: number }) {
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!)
  }
}

export const toolExpansion = new ToolExpansionCache()

// JSON 数组避免分隔符碰撞；scope 包含会话 ID 与所有父工具 ID，不包含正文或分页索引。
export const sessionToolScope = (sessionId: string) => JSON.stringify([sessionId])
export const childToolScope = (scope: string, toolId: string) => JSON.stringify([...JSON.parse(scope), toolId])
export const toolExpansionKey = (taskId: string, scope: string, toolId: string) => JSON.stringify([taskId, scope, toolId])

/** 只扫描已缓存的条目身份，不挂载正文；窗口前的会话边界也参与 scope 判定。 */
export function timelineToolScopes(items: readonly TItem[], initialScope: string, renderedItems: readonly TItem[] = items): Map<TItem, string> {
  const scopes = new Map<TItem, string>()
  const positions = new Map<TItem, number>()
  const [, ...parents] = JSON.parse(initialScope) as string[]
  let scope = initialScope
  for (const [index, item] of items.entries()) {
    if (item.kind === 'session') scope = JSON.stringify([item.sessionId, ...parents])
    scopes.set(item, scope)
    positions.set(item, index)
  }
  if (renderedItems === items) return scopes

  // TaskView 可能仅复制工具为不可变快照。以窗口中保留引用的用户/会话为锚点，
  // 再按相邻顺序匹配工具；不能只按 tool ID 匹配，否则跨会话重复 ID 会串状态。
  const anchor = renderedItems.findIndex((item) => positions.has(item))
  let cursor = anchor < 0 ? 0 : Math.max(0, positions.get(renderedItems[anchor])! - anchor)
  const same = (a: TItem, b: TItem) => a.kind === b.kind && a.id === b.id &&
    (a.kind !== 'tool' || b.kind !== 'tool' || (a.msgId === b.msgId && a.ts === b.ts))
  for (const item of renderedItems) {
    const position = positions.get(item)
    if (position != null) { cursor = position + 1; continue }
    let match = cursor
    while (match < items.length && !same(items[match], item)) match++
    if (match < items.length) {
      scopes.set(item, scopes.get(items[match])!)
      cursor = match + 1
    }
  }
  return scopes
}

/** 与历史搜索按 ID 首次命中的顺序一致，只强制展开实际目标的会话/父路径。 */
export function findToolScope(items: readonly TItem[], initialScope: string, toolId: string): string | undefined {
  const [, ...parents] = JSON.parse(initialScope) as string[]
  let scope = initialScope
  for (const item of items) {
    if (item.kind === 'session') scope = JSON.stringify([item.sessionId, ...parents])
    if (item.kind !== 'tool') continue
    if (item.id === toolId) return scope
    if (item.children) {
      const found = findToolScope(item.children, childToolScope(scope, item.id), toolId)
      if (found != null) return found
    }
  }
  return undefined
}
