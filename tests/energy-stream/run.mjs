// Node 22.15+：node tests/energy-stream/run.mjs。无需启动模型、桌面或写入生产构建。
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'

registerHooks({ resolve(spec, context, next) {
  if (spec.startsWith('./') && !spec.endsWith('.ts') && context.parentURL?.includes('/src/shared/')) return next(spec + '.ts', context)
  return next(spec, context)
} })
const { TimelineBuilder } = await import('../../src/shared/timeline.ts')
const { streamDisplay } = await import('../../src/main/streamDisplay.ts')
const stream = (event, session_id = 's') => ({ type: 'stream_event', session_id, event })
const part = (text, index = 0, session = 's') => stream({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, session)
const recorded = (fg = true) => {
  const log = []
  const display = streamDisplay((channel, p) => log.push({ channel, ...p }), () => fg)
  const send = (msg, taskId = 'a') => display.emit('task:event', { msg, taskId })
  return { log, send, ...display }
}

test('相邻增量合并且不修改原对象；最终输出完整', () => {
  const { send, log, flushAll } = recorded()
  const chunk = part('汉字')
  for (let k = 0; k < 800; k++) send(chunk)
  send({ type: 'result' })
  flushAll()
  assert.equal(chunk.event.delta.text, '汉字')
  assert.equal(log.length, 2)
  assert.equal(log[0].msg.event.delta.text, '汉字'.repeat(800))
  assert.equal(log[1].msg.type, 'result')
})
test('不同任务、分块、会话与思考隔离，审批不必等待计时器', () => {
  const { log, send, emit, flushAll } = recorded(false)
  send(part('1')); send(part('乙'), 'b'); send(part('2', 1)); send(part('3', 1, 'new'))
  send(stream({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '思' } }, 'new'))
  send(stream({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '考' } }, 'new'))
  emit('perm:request', {taskId: 'a', requestId: 'confirm'})
  assert.equal(log.at(-1).requestId, 'confirm')
  assert.equal(log.at(-2).msg.event.delta.thinking, '思考')
  assert.deepEqual(log.slice(0,3).map(p => p.msg.event.delta.text), ['1','2','3'])
  flushAll(); assert.equal(log.at(-1).taskId, 'b'); assert.equal(log.at(-1).msg.event.delta.text, '乙')
})
test('超大分片不继续积压；子任务原样传递，错误前排空', () => {
  const { send, log } = recorded()
  send(part('字'.repeat(20000))); send(part('码'.repeat(18000))); send(part('大'.repeat(33000)))
  assert.equal(log.length, 3)
  const child = { ...part('子'), parent_tool_use_id: 'sub' }
  send(child); assert.equal(log.at(-1).msg, child)
  send(part('末尾')); send({ type: 'deskcode_error', error: '中断' })
  assert.equal(log.at(-2).msg.event.delta.text, '末尾'); assert.equal(log.at(-1).msg.type, 'deskcode_error')
})
test('前台定时排空，恢复窗口可强制排空且不重复发送', async () => {
  const fg = recorded(), bg = recorded(false)
  fg.send(part('前台')); bg.send(part('后台')); bg.flushAll()
  await wait(400)
  assert.equal(fg.log.length, 1); assert.equal(bg.log.length, 1)
})
function tools() {
  const b = new TimelineBuilder()
  const send = (event) => b.apply(stream(event))
  send({ type: 'message_start', message: { id: 'msg' } })
  const start = (index) => send({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'tool'+index, name: 'Write', input: {} } })
  const delta = (index, partial_json) => send({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
  const stop = index => send({ type: 'content_block_stop', index })
  return { b, start, delta, stop }
}
test('长工具参数只在块结束时更新，交错分块各归其位', () => {
  const { b, start, delta, stop } = tools()
  start(0); start(1)
  const before = b.items
  delta(0, '{"content":"'); delta(1,'{"file_path":"乙"}')
  for (let i = 0; i < 2000; i++) assert.equal(delta(0, '甲'), false)
  delta(0, '"}')
  assert.equal(b.items, before)
  assert.equal(stop(1), true); assert.equal(stop(0), true)
  assert.equal(b.items[0].input.content, '甲'.repeat(2000)); assert.equal(b.items[1].input.file_path, '乙')
})
test('工具参数不完整时等待正式消息，迟到的停止事件不覆盖正式输入', () => {
  const { b, start, delta, stop } = tools()
  start(0); delta(0, '{'); assert.equal(stop(0), false)
  start(1); delta(1, '{"content":"旧"}')
  b.apply({ type: 'assistant', message: { id:'msg', content:[0,1].map(i => ({ type:'tool_use', name:'Write', id:'tool'+i, input:{content:'正式'+i} })) } })
  stop(1); assert.deepEqual(b.items.map(it => it.input.content), ['正式0','正式1'])
})
