/** 本地串行派发：即使旧 CLI 不回传 uuid，也只有一个已派发输入可被 result 完成。 */
export interface TurnInput { uuid: string }
export interface TurnResult {
  uuid?: string
  result_index?: number
  user_message_uuid?: string
  user_message_uuids?: string[]
  queued_turn_count?: number
  startup_failure_reason?: unknown
}

export class TaskTurns<T extends TurnInput> {
  private queue: T[] = []
  active: T | undefined
  sdkQueuedCount = 0
  private closed = false
  private resultIds = new Set<string>()
  private resultIndex = -1

  get queuedCount(): number { return this.queue.length + this.sdkQueuedCount }
  get turnActive(): boolean { return !!this.active || this.sdkQueuedCount > 0 }
  get count(): number { return this.queue.length + (this.active ? 1 : 0) + this.sdkQueuedCount }
  enqueue(input: T): void {
    if (this.closed) throw new Error('会话已关闭，本条消息未发送，请重试。')
    this.queue.push(input)
  }
  takeNext(): T | undefined {
    if (this.closed || this.active || this.sdkQueuedCount > 0) return undefined
    this.active = this.queue.shift()
    return this.active
  }
  finish(result: TurnResult): { accepted: boolean; input?: T } {
    if (this.closed || (result.uuid && this.resultIds.has(result.uuid))) return { accepted: false }
    if (typeof result.result_index === 'number' && result.result_index <= this.resultIndex) return { accepted: false }
    const ids = [...(Array.isArray(result.user_message_uuids) ? result.user_message_uuids : []), ...(result.user_message_uuid ? [result.user_message_uuid] : [])]
    const hasIdentity = result.user_message_uuid !== undefined || result.user_message_uuids !== undefined
    // 字段存在却不含当前 uuid 时，绝不按先后次序猜；尤其不能完成尚未派发的新输入。
    if (this.active ? (hasIdentity ? !ids.includes(this.active.uuid) : result.startup_failure_reason !== undefined) : this.sdkQueuedCount === 0) return { accepted: false }
    const input = this.active
    this.active = undefined
    if (result.uuid) this.resultIds.add(result.uuid)
    if (typeof result.result_index === 'number') this.resultIndex = result.result_index
    this.sdkQueuedCount = typeof result.queued_turn_count === 'number' && Number.isFinite(result.queued_turn_count) ? Math.max(0, Math.floor(result.queued_turn_count)) : 0
    return { accepted: true, input }
  }
  /** 只在进程明确关闭时取消未派发输入；不在普通 result 上清队列。 */
  close(): number {
    const cancelled = this.queue.length
    this.closed = true
    this.queue = []
    this.active = undefined
    this.sdkQueuedCount = 0
    return cancelled
  }
}
