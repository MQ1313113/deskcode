// 只合并发给界面的相邻增量。SDK、工具执行、原生历史及审批仍走原始消息。
type Send = (channel: string, payload: any) => void
type Field = 'text' | 'thinking' | 'partial_json'
const LIMIT = 32768

function fieldOf(msg: any): Field | undefined {
  if (msg?.type !== 'stream_event' || msg.parent_tool_use_id || msg.event?.type !== 'content_block_delta') return
  switch (msg.event.delta?.type) {
    case 'text_delta': return 'text'
    case 'thinking_delta': return 'thinking'
    case 'input_json_delta': return 'partial_json'
  }
}

export function streamDisplay(send: Send, focused: () => boolean) {
  const pending = new Map<string, { payload: any; field: Field; timer: ReturnType<typeof setTimeout> }>()
  function flush(id: string) {
    const p = pending.get(id)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(id)
    send('task:event', p.payload)
  }
  function flushAll() {
    for (const id of pending.keys()) flush(id)
  }
  function emit(channel: string, payload: any) {
    const id = payload?.taskId
    const msg = payload?.msg
    const field = channel === 'task:event' && id ? fieldOf(msg) : undefined
    if (!field || typeof msg.event.delta[field] !== 'string') {
      // 分块边界、任务完成、错误或审批到达前先发完该任务的最后一段。
      if (id) flush(id)
      send(channel, payload)
      return
    }
    const chunk: string = msg.event.delta[field]
    const p = pending.get(id)
    if (p) {
      const prev = p.payload.msg
      if (field === p.field && msg.session_id === prev.session_id && msg.event.index === prev.event.index && prev.event.delta[field].length + chunk.length <= LIMIT) {
        prev.event.delta[field] += chunk
        return
      }
      flush(id)
    }
    if (chunk.length >= LIMIT) return send(channel, payload)
    const copy = { ...payload, msg: { ...msg, event: { ...msg.event, delta: { ...msg.event.delta } } } }
    pending.set(id, { payload: copy, field, timer: setTimeout(() => flush(id), focused() ? 55 : 320) })
  }
  return { emit, flushAll }
}
