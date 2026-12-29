#!/usr/bin/env node
// node --test tests/history-pagination/session-window.mjs — 复用真实前端VM，不构建、不联网。
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { test } from 'node:test'
import { rolldown } from 'rolldown'
import { readFile } from 'node:fs/promises'

// 只加载既有脚手架的定义，不注册/改写既有测试，也不替换组件或historyWindow业务函数。
const frontendUrl = new URL('./frontend.mjs', import.meta.url)
const frontend = await readFile(frontendUrl, 'utf8')
const definitions = frontend.slice(frontend.indexOf('const repo ='), frontend.indexOf("\n test('"))
const hooks = frontend.slice(frontend.indexOf('function hookRuntime()'), frontend.indexOf("\ntest('真实TaskView等待旧页"))
const events = frontend.slice(frontend.indexOf('const toolUse ='), frontend.indexOf("\ntest('refresh完整工具结果"))
assert.ok(definitions.includes('async function fixture(') && definitions.includes('function renderView('))
assert.ok(hooks.includes('function viewRuntime(') && hooks.includes('const microtasks ='))
const loadHarness = vm.runInThisContext(`(async ({ assert, dirname, resolve, fileURLToPath, createRequire, vm, rolldown, readFile }) => {
${definitions.replaceAll('import.meta.url', JSON.stringify(frontendUrl.href))}
${events}
${hooks}
return { fixture, task, user, assistant, directory, page, customPage, toolUse, toolResult, renderView, walk, domRoot, viewRuntime, deferred, microtasks }
})`, { filename: 'session-window-harness.cjs' })
const { fixture, task, user, assistant, directory, page, customPage, toolUse, toolResult, renderView, walk, domRoot, viewRuntime, deferred, microtasks } = await loadHarness({ assert, dirname, resolve, fileURLToPath, createRequire, vm, rolldown, readFile })
const mounted = (tree) => walk(tree).filter((node) => node.type === 'TimelineList').flatMap((node) => node.props.items)
const boundary = (sessionId, at = 2) => ({ type: 'desk_session', sessionId, kind: 'fresh', at })
const jump = (f, sessionId, seq = 1) => f.store.setState({ sessionJump: { taskId: 'a', ...(sessionId ? { sessionId } : {}), seq } })
const bounded = (items, maximum = 60) => assert.ok(items.filter((item) => item.kind === 'user').length <= maximum, '仅完整不可分执行组可超过缓冲上限')
const hasBoundary = (items, sessionId) => items.some((item) => item.kind === 'session' && item.sessionId === sessionId)

async function sessionFixture(position = 2, full = true) {
  const f = await fixture()
  const rows = []
  if (position === 1) rows.push(boundary('s2'))
  for (let i = 1; i <= 120; i++) {
    rows.push(user(i, '重复正文', i < position ? 'a' : 's2'), assistant(i, `完整回复${i}`, i < position ? 'a' : 's2'))
    if (i + 1 === position || (position === 121 && i === 120)) rows.push(boundary('s2'))
  }
  if (full) { f.history = async () => rows; await f.state().reloadHistory('a') }
  else await f.load(customPage(rows, directory(120).map((item, index) => ({ ...item, sessionId: index + 1 < position ? 'a' : 's2' }))))
  assert.equal(f.state().historyPaging.a.full, full)
  return f
}

// 与审计探针相同：120轮full缓存中的s2边界远离默认最新30轮。
test('审计回归：full120轮中早期s2边界参与真实TaskView选窗，且不全量挂载', async () => {
  const f = await sessionFixture(2)
  const before = mounted(renderView(f.store))
  assert.equal(before.filter((item) => item.kind === 'user').length, 30)
  assert.equal(before[0].id, 'u91'); assert.equal(hasBoundary(before, 's2'), false)
  const calls = f.calls.length, fullCalls = f.fullCalls.length
  jump(f, 's2')
  const items = mounted(renderView(f.store))
  assert.ok(hasBoundary(items, 's2')); bounded(items)
  assert.ok(items.some((item) => item.id === 'u1'))
  assert.ok(items.some((item) => item.id === 'a2:0' && item.text === '完整回复2'))
  assert.equal(f.calls.length, calls); assert.equal(f.fullCalls.length, fullCalls)
})

for (const full of [true, false]) for (const position of [1, 2, 31, 61, 91, 120, 121]) {
  test(`${full ? 'full' : 'partial'}缓存边界位置${position}：首尾与切页边缘都包含目标和完整邻轮`, async () => {
    const f = await sessionFixture(position, full)
    jump(f, 's2')
    const items = mounted(renderView(f.store))
    assert.ok(hasBoundary(items, 's2'), `边界${position}必须挂载`); bounded(items)
    const i = Math.min(120, Math.max(1, position - 1))
    assert.ok(items.some((item) => item.id === `u${i}`))
    assert.ok(items.some((item) => item.id === `a${i}:0`))
    assert.equal(f.calls.length, full ? 0 : 1)
    assert.equal(f.fullCalls.length, full ? 1 : 0)
  })
}

test('未指定sessionId选择缓存最后边界，而非当前DOM中的最后边界', async () => {
  const f = await fixture()
  f.history = async () => [boundary('first', 1), ...page(1, 9).messages, boundary('last', 2), ...page(10, 120).messages]
  await f.state().reloadHistory('a'); jump(f)
  const items = mounted(renderView(f.store))
  assert.ok(hasBoundary(items, 'last')); bounded(items)
})

// 真实组件hooks使用只由TimelineList实际选窗内容构造的DOM，避免假节点掩盖漏挂载。
function mountedRuntime(f) {
  const root = domRoot({ border: 0, height: 12000 })
  const view = viewRuntime(f.store, root)
  const render = view.view.bind(view)
  const nodes = new Map()
  view.view = () => {
    const tree = render(), items = mounted(tree)
    root.nodes.length = 0
    for (const [index, item] of items.entries()) {
      let node = nodes.get(item.id)
      if (!node) {
        node = root.add(item.id, index * 100)
        node.scrollIntoView = () => { node.scrolls = (node.scrolls ?? 0) + 1; root.scrollTop = index * 100 }
        if (item.kind === 'session') node.dataset.sessionId = item.sessionId
        nodes.set(item.id, node)
      } else root.nodes.push(node)
    }
    root.querySelectorAll = (selector) => selector === '[data-session-id]' ? root.nodes.filter((node) => node.dataset.sessionId) : root.nodes
    return tree
  }
  view.view(); view.layout(); view.effects()
  return { root, view, nodes }
}

test('真实sessionJump滚到挂载边界并高亮；清目标后仍保留相邻窗口，回到底部恢复30轮', async () => {
  const f = await sessionFixture(2), { root, view, nodes } = mountedRuntime(f)
  jump(f, 's2'); view.view(); view.layout(); view.effects(); view.timer(80)
  const marker = f.items().find((item) => item.kind === 'session' && item.sessionId === 's2')
  assert.equal(nodes.get(marker.id).scrolls, 1)
  assert.equal(nodes.get(marker.id).classList.contains('flash'), true)
  assert.equal(f.state().sessionJump, null)
  const top = root.scrollTop
  view.view(); view.layout(); view.effects()
  assert.ok(hasBoundary(mounted(view.tree), 's2')); bounded(mounted(view.tree))
  assert.equal(root.scrollTop, top, '清目标不能切回最新窗口或抢回贴底')
  const latest = walk(view.tree).find((node) => node.props?.className === 'jump')
  assert.ok(latest); latest.props.onClick(); view.view(); view.layout(); view.effects()
  const items = mounted(view.tree)
  assert.equal(items.filter((item) => item.kind === 'user').length, 30)
  assert.equal(items[0].id, 'u91'); assert.equal(root.scrollTop, root.scrollHeight)
  view.dispose()
})

test('缓存有边界但DOM尚未挂载时不滚顶部/清目标，挂载后重试精确定位', async () => {
  const f = await sessionFixture(2), { root, view } = mountedRuntime(f)
  jump(f, 's2'); view.view(); view.layout(); view.effects()
  const query = root.querySelectorAll
  root.querySelectorAll = (selector) => selector === '[data-session-id]' ? [] : query(selector)
  root.scrollTop = 321; view.timer(80)
  assert.equal(root.scrollTop, 321); assert.equal(f.state().sessionJump?.sessionId, 's2')
  root.querySelectorAll = query; view.timer(150)
  assert.equal(f.state().sessionJump, null)
  assert.ok(root.nodes.some((node) => node.dataset.sessionId === 's2' && node.classList.contains('flash')))
  view.dispose()
})

test('无缓存边界保持showSessions完整读取协议，不新增分页目标请求', async () => {
  const f = await fixture(); await f.load()
  const gate = deferred(); f.history = () => gate.promise
  const showing = f.state().showSessions('a', 's2')
  await microtasks()
  assert.equal(f.fullCalls.length, 1); assert.equal(f.calls.length, 1)
  assert.equal(f.state().sessionJump, null)
  const { view } = mountedRuntime(f)
  assert.equal(mounted(view.tree).filter((item) => item.kind === 'user').length, 30)
  gate.resolve([user(1), assistant(1), boundary('s2'), ...page(2, 120).messages]); await showing
  view.view(); view.layout(); view.effects(); view.timer(80)
  assert.ok(hasBoundary(mounted(view.tree), 's2'))
  assert.equal(f.calls.length, 1); assert.equal(f.fullCalls.length, 1)
  assert.equal(f.state().sessionJump, null); view.dispose()
})

test('会话定位等待partial页完成，不提前清目标，旧任务/旧seq计时器不能消费新跳转', async () => {
  const f = await sessionFixture(2, false), { root, view } = mountedRuntime(f)
  jump(f, 's2'); f.store.setState({ historyPaging: { ...f.state().historyPaging, a: { ...f.state().historyPaging.a, loading: true } } })
  view.view(); view.layout(); view.effects(); root.scrollTop = 321; view.timer(80)
  assert.equal(f.state().sessionJump?.seq, 1); assert.equal(root.scrollTop, 321)
  f.store.setState({ historyPaging: { ...f.state().historyPaging, a: { ...f.state().historyPaging.a, loading: false } } })
  view.view(); view.layout(); view.effects(); jump(f, 's2', 2); view.timer(80)
  assert.equal(f.state().sessionJump?.seq, 2, '旧seq不得清除新目标')
  view.view(); view.layout(); view.effects(); f.store.setState({ activeId: 'b' }); root.scrollTop = 456; view.timer(80)
  assert.equal(root.scrollTop, 456); assert.equal(f.state().sessionJump?.seq, 2)
  view.dispose()
})

for (const full of [true, false]) test(`${full ? 'full' : 'partial'}超长不可拆组：边界前邻轮及后续81轮工具执行组均保留`, async () => {
  const f = await fixture()
  const rows = [...page(1, 9).messages, boundary('s2'), user(10), toolUse('session-group'), ...page(11, 90).messages, toolResult('session-group', '整组完整结果'), ...page(91, 120).messages]
  if (full) { f.history = async () => rows; await f.state().reloadHistory('a') }
  else await f.load(customPage(rows, directory(120)))
  const before = JSON.stringify(f.items())
  // 真实historyWindow验证目标窗口的完整执行组，不只断言用户数量。
  const window = f.window(f.items(), 'u38', 60)
  assert.ok(window.items.some((item) => item.id === 'u10'))
  assert.ok(window.items.some((item) => item.id === 'u90'))
  const { view } = mountedRuntime(f)
  jump(f, 's2'); view.view(); view.layout(); view.effects(); view.timer(80)
  assert.ok(hasBoundary(mounted(view.tree), 's2'))
  assert.ok(mounted(view.tree).some((item) => item.id === 'u9'))
  for (let i = 10; i <= 90; i++) {
    assert.ok(mounted(view.tree).some((item) => item.id === `u${i}`), `不可拆user${i}`)
    if (i > 10) assert.ok(mounted(view.tree).some((item) => item.id === `a${i}:0`), `不可拆回复${i}`)
  }
  assert.ok(mounted(view.tree).some((item) => item.id === 'session-group' && item.result === '整组完整结果'))
  view.view(); view.layout(); view.effects()
  assert.ok(hasBoundary(mounted(view.tree), 's2'), '清目标后超长组也不能吞掉边界')
  assert.equal(JSON.stringify(f.items()), before, '不裁剪/变更缓存原文'); view.dispose()
})

test('会话跳转后消息id定位仍优先打开目标窗口，普通切回恢复最新30轮', async () => {
  const f = await sessionFixture(2), { view } = mountedRuntime(f)
  jump(f, 's2'); view.view(); view.layout(); view.effects(); view.timer(80)
  await f.state().jumpTo({ taskId: 'a', id: 'u110', q: '重复正文', kind: 'u' })
  view.view(); view.layout(); view.effects(); view.timer(80); await microtasks()
  assert.ok(mounted(view.tree).some((item) => item.id === 'u110')); bounded(mounted(view.tree))
  f.store.setState({ activeId: 'b' }); view.view(); view.layout(); view.effects()
  f.store.setState({ activeId: 'a' }); view.view(); view.layout(); view.effects(); view.view()
  assert.equal(mounted(view.tree).filter((item) => item.kind === 'user').length, 30)
  assert.equal(mounted(view.tree)[0].id, 'u91'); view.dispose()
})
