// queryConfirm 的本地许可账本。仅活在一个 Runtime 内，不落盘、不跨任务/模式。
import { createHash } from 'node:crypto'

export type QueryToolDecision = { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }
export const QUERY_APPROVAL_MS = 5 * 60_000
export const queryDeny = (message: string): QueryToolDecision => ({ behavior: 'deny', message })

function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  return '{' + Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canonical((v as any)[k])).join(',') + '}'
}
export function querySignature(tool: string, input: Record<string, unknown>): string {
  return createHash('sha256').update(tool + '\n' + canonical(input)).digest('hex')
}
interface Action {
  signature: string
  input: Record<string, unknown>
  promise: Promise<QueryToolDecision>
  expires: number
  sdkSeen: boolean
  internalSeen: boolean
  denied: boolean
  binding?: string
}

export class QueryGuardRuntime {
  private actions = new Map<string, Action>()
  private finished = new Set<string>()
  private closed = false

  /** 重放同一 id 不再提问，但输入变化、已完成、过期和关闭一律拒绝。 */
  begin(id: string, tool: string, input: Record<string, unknown>, ask: () => Promise<QueryToolDecision>, binding?: string): Promise<QueryToolDecision> {
    if (this.closed || !id || this.finished.has(id)) return Promise.resolve(queryDeny('该动作已结束或已取消，请重新发起。'))
    const signature = querySignature(tool, input)
    const old = this.actions.get(id)
    if (old) return old.signature === signature && old.binding === binding && old.expires > Date.now() && !old.denied && !old.sdkSeen ? old.promise : Promise.resolve(queryDeny('工具输入已变化或许可已失效，请重新发起。'))
    // 先放入账本再调用 ask，避免同步回调/重放重复卡片。
    let resolve!: (d: QueryToolDecision) => void
    const promise = new Promise<QueryToolDecision>((r) => { resolve = r })
    const a: Action = { signature, input: structuredClone(input), promise, expires: Date.now() + QUERY_APPROVAL_MS, sdkSeen: false, internalSeen: false, denied: false, binding }
    this.actions.set(id, a)
    void Promise.resolve().then(ask).then((d) => {
      if (this.closed || a.denied || a.expires <= Date.now() || this.actions.get(id) !== a) resolve(queryDeny('许可已取消或已过期。'))
      else {
        a.denied = d.behavior !== 'allow'
        resolve(d.behavior === 'allow' ? { behavior: 'allow', updatedInput: structuredClone(a.input) } : d)
      }
    }, () => { a.denied = true; resolve(queryDeny('本地确认失败，未执行。')) })
    return promise
  }

  /** SDK 的 ask 仅复用执行前已经明确批准的动作，不给新 id 无条件 allow。 */
  async sdk(id: string, tool: string, input: Record<string, unknown>): Promise<QueryToolDecision> {
    const a = this.lookup(id, tool, input)
    if (!a || a.sdkSeen) return queryDeny('该工具没有有效的执行前许可或本次许可已经使用，请重新发起。')
    a.sdkSeen = true
    const d = await a.promise
    if (this.closed || a.denied || a.expires <= Date.now() || this.actions.get(id) !== a) return queryDeny('许可已取消或已过期。')
    return d
  }

  /** MCP 内部变更操作只能消费已通过 SDK ask 的同一原始调用一次。 */
  async internal(tool: string, input: Record<string, unknown>, binding?: string): Promise<QueryToolDecision> {
    if (this.closed) return queryDeny('任务已结束或模式已改变。')
    const signature = querySignature(tool, input)
    const matches = [...this.actions.values()].filter((a) => a.signature === signature && a.binding === binding && a.sdkSeen && !a.internalSeen && !a.denied && a.expires > Date.now())
    // SDK MCP 不提供 tool_use_id；两个相同输入并发时无法可靠对应，宁可拒绝。
    if (matches.length !== 1) return queryDeny('无法唯一对应本次工具的许可，请单独重新发起该操作。')
    const a = matches[0]
    a.internalSeen = true // 在 await 前消费，禁止并发重复执行。
    const d = await a.promise
    return this.closed || a.denied || a.expires <= Date.now() ? queryDeny('许可已取消或已过期。') : d
  }

  has(id: string, tool: string, input: Record<string, unknown>): boolean { return !!this.lookup(id, tool, input) }
  cancel(id: string) { const a = this.actions.get(id); if (a) a.denied = true }
  finish(id: string) { this.cancel(id); this.actions.delete(id); this.finished.add(id) }
  finishTurn() { for (const id of this.actions.keys()) this.finish(id) }
  close() { this.closed = true; for (const a of this.actions.values()) a.denied = true; this.actions.clear() }
  private lookup(id: string, tool: string, input: Record<string, unknown>): Action | undefined {
    const a = this.actions.get(id)
    return !this.closed && a && !a.denied && a.expires > Date.now() && a.signature === querySignature(tool, input) ? a : undefined
  }
}
