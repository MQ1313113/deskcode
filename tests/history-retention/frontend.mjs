#!/usr/bin/env node
// node tests/history-retention/frontend.mjs
// 离线：编译真实 store / TimelineBuilder / TaskView，在 VM 中运行；不导入 main、SDK、Electron，绝不调用网络模型。
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { test } from 'node:test'
import { rolldown } from 'rolldown'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const storePath = resolve(repo, 'src/renderer/src/store.ts')
const requireRepo = createRequire(resolve(repo, 'package.json'))
let ts
for (const candidate of [process.env.DESKCODE_TEST_TYPESCRIPT, 'typescript'].filter(Boolean)) {
  try { const compiler = requireRepo(candidate); if (typeof compiler.transpileModule === 'function') { ts = compiler; break } } catch {}
}
async function compile(file, options = {}) {
  const plugins = [...(options.plugins ?? [])]
  if (ts) plugins.push({ name: 'isolated-test-typescript', transform(code, id) {
    if (!/\.tsx?$/.test(id)) return
    const result = ts.transpileModule(code, { fileName: id, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } })
    assert.deepEqual((result.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error), [])
    return result.outputText
  } })
  const bundle = await rolldown({ input: file, platform: 'node', ...options, plugins })
  try { return (await bundle.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
  finally { await bundle.close() }
}
const storeCode = await compile(storePath, {
  external: (id) => id === './api' || id === 'zustand',
  resolve: { alias: { '@shared': resolve(repo, 'src/shared') } },
  plugins: [{ name: 'offline-history-probe', transform(code, id) {
    if (id === storePath) return code + '\nexport const __historyTest = { builders, loaded, historyRequests, historyEvents, historyItemKeys, flushTimelines, builderFor };\n'
  } }]
})
const viewCode = await compile(resolve(repo, 'src/renderer/src/components/TaskView.tsx'), {
  external: () => true, transform: { jsx: { runtime: 'automatic' } }
})
const plain = (value) => JSON.parse(JSON.stringify(value))
function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}
function task(id = 'a', extra = {}) {
  return { id, cwd: '/offline/project', title: id, activeSessionId: id, sessions: [{ id, kind: 'original', at: 1 }], state: 'idle', pendingCount: 0, permissionMode: 'default', model: '', unread: false, ...extra }
}
const user = (uuid, text = uuid, session_id = 'a') => ({ type: 'user', uuid, session_id, message: { content: text } })
const assistant = (uuid, text = uuid, session_id = 'a', extra = {}) => ({ type: 'assistant', uuid, session_id, message: { id: `msg-${uuid}`, content: [{ type: 'text', text }] }, ...extra })
const warning = (message = '磁盘历史部分损坏，只恢复了可读记录') => ({ type: 'deskcode_history_warning', message })
const boundary = (sessionId, at = 2) => ({ type: 'desk_session', kind: 'fresh', sessionId, at })
const full = () => [user('u-1'), assistant('a-1'), user('u-2'), assistant('a-2')]

function create(initializer) {
  let state
  const setState = (patch) => { state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) } }
  const store = (selector) => selector(state)
  store.getState = () => state
  store.setState = setState
  state = initializer(setState, store.getState)
  return store
}
async function fixture(initial = [task()]) {
  const events = new Map(), timers = new Map()
  let serial = 0
  const f = { rows: [], historyCalls: [], initial }
  const api = {
    on: (name, fn) => events.set(name, fn),
    app: { info: async () => ({ version: '0.3.21', platform: 'linux', arch: 'x64', home: '/offline', userData: '/offline/profile' }) },
    settings: { get: async () => ({ setupDone: true, notifySound: false, defaultPermissionMode: 'default', defaultModel: '' }) },
    tasks: {
      list: async () => structuredClone(f.initial), pending: async () => [], commands: async () => [],
      history: (id) => { f.historyCalls.push(id); return f.history ? f.history(id) : Promise.resolve(structuredClone(f.rows)) },
      context: async () => null, runDir: async () => '/offline/project', send: async () => ({ ok: true })
    },
    projects: { recent: async () => [], isTrusted: async () => true, state: async () => ({ mine: [], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {} }) },
    update: { state: async () => null }, env: { check: async () => ({ ready: true }) },
    notify: { list: async () => [] }, services: { list: async () => ({ services: [], bg: [] }) },
    organize: { state: async () => null }, models: { list: async () => ({ models: [], source: 'fallback', updatedAt: 0 }) },
    ui: { setActiveTask: async () => {} }, git: { info: async () => null }, files: { outputs: async () => [] }
  }
  const module = { exports: {} }
  const context = vm.createContext({
    module, exports: module.exports, console,
    require(id) {
      if (id === './api') return { api, errMsg: (error) => String(error?.message || error) }
      if (id === 'zustand') return { create }
      throw new Error(`禁止未隔离依赖：${id}`)
    },
    fetch() { throw new Error('本测试禁止网络') },
    document: { hidden: false, hasFocus: () => true, addEventListener() {}, documentElement: { dataset: {}, classList: { toggle() {} } } },
    window: { addEventListener() {} }, performance: { now: () => 0 }, crypto: { randomUUID: () => 'offline-id' },
    setTimeout(callback, delay) { const id = ++serial; timers.set(id, { callback, delay }); return id },
    clearTimeout(id) { timers.delete(id) }
  })
  vm.runInContext(storeCode, context, { filename: 'actual-history-store.cjs', timeout: 2000 })
  f.store = module.exports.useStore
  f.probe = module.exports.__historyTest
  f.state = () => f.store.getState()
  await f.state().init()
  f.store.setState({ activeId: initial[0]?.id ?? null, view: 'task' })
  f.emit = (msg, taskId = 'a') => events.get('task:event')({ taskId, msg })
  f.reload = (rows = f.rows, id = 'a') => { f.rows = rows; return f.state().reloadHistory(id) }
  f.items = (id = 'a') => f.state().timelines[id] ?? []
  f.messages = (id = 'a') => Array.from(f.items(id)).filter((item) => ['user', 'text', 'thinking', 'tool', 'session'].includes(item.kind))
  f.pending = (id = 'a') => {
    const gate = deferred()
    f.history = () => gate.promise
    return { ...gate, result: f.state().reloadHistory(id) }
  }
  f.view = () => renderView(f.store)
  return f
}
function renderView(store) {
  const jsx = (type, props, key) => ({ type, props, key })
  const noop = () => {}
  const React = { memo: (fn) => fn, useMemo: (fn) => fn(), useCallback: (fn) => fn, useEffect: noop, useLayoutEffect: noop, useRef: (current) => ({ current }), useState: (initial) => [initial, noop] }
  const module = { exports: {} }
  const dependencies = {
    react: React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    'lucide-react': new Proxy({}, { get: (_, name) => `icon:${String(name)}` }),
    '../store': { useStore: store, selectActiveTask: (s) => s.tasks.find((t) => t.id === s.activeId), EMPTY_ITEMS: [] },
    '../utils': { baseName: (p) => p.split('/').at(-1), homeShort: (p) => p, cx: (...values) => values.filter(Boolean).join(' ') },
    '../api': {}, '../highlight': {}, './Cards': {}, './Composer': {}, './Markdown': { MdCtx: { Provider: 'provider' } },
    './Preview': {}, './RightPanel': {}, './SearchPalette': {}, './Services': {}, './Timeline': { TimelineList: 'TimelineList' },
    './ui': { Spinner: 'Spinner' }, './TaskSetup': { MEM_SHORT: { project: '项目记忆' } }, './SessionControls': {}, './MessageNavigator': {}
  }
  vm.runInNewContext(viewCode, { module, exports: module.exports, require: (id) => {
    assert.ok(id in dependencies, `禁止未隔离 UI 依赖：${id}`)
    return dependencies[id]
  } }, { filename: 'actual-TaskView.cjs', timeout: 1000 })
  return module.exports.TaskView()
}
function walk(node) {
  if (Array.isArray(node)) return node.flatMap(walk)
  if (!node || typeof node !== 'object') return []
  return [node, ...walk(node.props?.children)]
}
function textOf(node) {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node == null || typeof node === 'boolean') return ''
  return typeof node === 'object' ? textOf(node.props?.children) : String(node)
}
function retry(tree) { return walk(tree).find((node) => node.type === 'button' && textOf(node) === '重试加载历史') }
function unchangedNavigation(f) {
  const s = f.state()
  return plain({ activeId: s.activeId, view: s.view, followSendSeq: s.followSendSeq, jump: s.jump, sessionJump: s.sessionJump, tasks: s.tasks })
}

for (const prior of [false, true]) {
  test(`历史读取异常：${prior ? '已有完整记录' : '首次加载为空'}不清空、不标 loaded，中文错误可重试`, async () => {
    const f = await fixture()
    if (prior) await f.reload(full())
    const old = f.items(), navigation = unchangedNavigation(f)
    const pending = f.pending()
    pending.reject(new Error('offline read failed'))
    await pending.result
    assert.equal(f.state().timelines.a, prior ? old : undefined)
    assert.equal(f.probe.loaded.has('a'), false)
    assert.equal(f.state().loadingHistory.a, false)
    assert.match(f.state().historyIssue.a.message, /历史记录加载失败.*offline read failed/)
    const view = f.view()
    assert.match(textOf(view), /已有内容已保留，请重试加载/)
    assert.doesNotMatch(textOf(view), /这个会话还没有可显示的内容/)
    assert.ok(walk(view).some((node) => node.props?.role === 'alert'))
    const button = retry(view)
    assert.ok(button)
    f.history = undefined; f.rows = full()
    button.props.onClick()
    for (let i = 0; i < 8; i++) await Promise.resolve()
    assert.equal(f.state().historyIssue.a, undefined)
    assert.equal(f.probe.loaded.has('a'), true)
    assert.equal(f.messages().length, 4)
    assert.deepEqual(unchangedNavigation(f), navigation)
  })
}

test('之前已成功加载，读取失败后再次 openTask 仍会自动重试', async () => {
  const f = await fixture(); await f.reload(full())
  f.history = async () => { throw new Error('offline') }
  await f.state().reloadHistory('a')
  const calls = f.historyCalls.length
  f.history = undefined
  await f.state().openTask('a')
  assert.equal(f.historyCalls.length, calls + 1)
  assert.equal(f.state().historyIssue.a, undefined)
})

test('失败发布加载期间实时事件；保留原构建器和工具索引', async () => {
  const f = await fixture(); await f.reload(full())
  const builder = f.probe.builders.get('a'), pending = f.pending()
  f.emit(assistant('live', '读盘期间收到的消息'))
  pending.reject(new Error('offline'))
  await pending.result
  assert.equal(f.probe.builders.get('a'), builder)
  assert.equal(f.messages().at(-1).text, '读盘期间收到的消息')
})

test('后端 warning 必须转为 warn notice，后面的历史新消息和实时消息均保留', async () => {
  const f = await fixture()
  const pending = f.pending()
  f.emit(assistant('live'))
  pending.resolve([warning(), user('u-new'), assistant('a-new')])
  await pending.result
  assert.deepEqual(f.messages().map((item) => item.id), ['u-new', 'a-new:0', 'live:0'])
  assert.ok(f.items().some((item) => item.kind === 'notice' && item.level === 'warn' && item.text === warning().message))
  assert.equal(f.state().historyIssue.a.level, 'warn')
  assert.equal(f.probe.loaded.has('a'), false)
  assert.ok(retry(f.view()))
})

test('warning 回包覆盖全部既有身份时，可接纳历史中新增的消息而不是只因 warning 丢弃回包', async () => {
  const f = await fixture(); await f.reload(full())
  await f.reload([warning(), ...full(), user('u-3'), assistant('a-3')])
  assert.equal(f.messages().length, 6)
  assert.equal(f.messages().at(-1).id, 'a-3:0')
  assert.equal(f.probe.loaded.has('a'), false)
})

for (const mode of ['suffix', 'middle', 'empty', 'different-branch', 'warning']) {
  test(`不完整回包 ${mode}：保留旧历史及实时事件，不按相同正文拼接`, async () => {
    const f = await fixture(); await f.reload(full())
    const builder = f.probe.builders.get('a'), oldIds = f.messages().map((item) => item.id)
    const pending = f.pending()
    f.emit(assistant('live', '正文完全相同'))
    let rows
    if (mode === 'suffix') rows = full().slice(0, 2)
    if (mode === 'middle') rows = [full()[0], ...full().slice(2), user('u-other'), assistant('a-other')]
    if (mode === 'empty') rows = []
    if (mode === 'different-branch') rows = [boundary('other'), user('u-1', '正文完全相同', 'other'), assistant('a-1', '正文完全相同', 'other'), user('u-2', '正文完全相同', 'other'), assistant('a-2', '正文完全相同', 'other')]
    if (mode === 'warning') rows = [warning(), ...full().slice(-2)]
    pending.resolve(rows); await pending.result
    assert.equal(f.probe.builders.get('a'), builder)
    assert.deepEqual(f.messages().map((item) => item.id), [...oldIds, 'live:0'])
    assert.equal(f.messages().filter((item) => item.id === 'live:0').length, 1)
    assert.match(f.state().historyIssue.a.message, /不完整或消息数量回退/)
    assert.equal(f.probe.loaded.has('a'), false)
  })
}

test('缺失历史用户 UUID 即使总条数增加也不能被其他身份的消息掩盖', async () => {
  const f = await fixture(); await f.reload([user('original-user')])
  await f.reload([user('other-user', 'original-user'), assistant('new-assistant')])
  assert.equal(f.messages()[0].id, 'original-user')
  assert.equal(f.messages().length, 1)
  assert.equal(f.state().historyIssue.a.level, 'warn')
})

test('已有本地临时 user id 不凭正文匹配 uuid，同条数完整回放可正常替换', async () => {
  const f = await fixture()
  const builder = f.probe.builderFor('a')
  builder.addUser('本地用户输入')
  f.probe.flushTimelines()
  await f.reload([user('disk-user-uuid', '正文不同也不作匹配依据')])
  assert.equal(f.messages()[0].id, 'disk-user-uuid')
  assert.equal(f.state().historyIssue.a, undefined)
})

test('SDK 不返回 result 回合统计不误判为用户消息丢失', async () => {
  const f = await fixture(); await f.reload(full())
  f.emit({ type: 'result', uuid: 'result-only-live', subtype: 'success' })
  await f.reload(full())
  assert.equal(f.messages().length, 4)
  assert.equal(f.state().historyIssue.a, undefined)
})

test('子代理工具内容丢失必须保留，不因顶层条数相同误判完整', async () => {
  const f = await fixture()
  const parent = { type: 'assistant', uuid: 'parent', message: { id: 'parent-msg', content: [{ type: 'tool_use', id: 'agent-tool', name: 'Agent', input: {} }] } }
  const child = assistant('child', '子代理历史', 'a', { parent_tool_use_id: 'agent-tool' })
  await f.reload([parent, child])
  const builder = f.probe.builders.get('a')
  await f.reload([parent])
  assert.equal(f.probe.builders.get('a'), builder)
  assert.equal(f.items().find((item) => item.id === 'agent-tool').children[0].text, '子代理历史')
  assert.equal(f.state().historyIssue.a.level, 'warn')
})

test('UUID 去重包含会话与子代理范围；相同 uuid 的不同分支实时消息不被误丢', async () => {
  const f = await fixture([task('a', { activeSessionId: 'branch', sessions: [{ id: 'a', kind: 'original', at: 1 }, { id: 'branch', kind: 'fresh', at: 2 }] })])
  const pending = f.pending()
  f.emit(assistant('shared-uuid', '新分支消息', 'branch'))
  pending.resolve([assistant('shared-uuid', '原分支消息', 'a'), boundary('branch')])
  await pending.result
  assert.deepEqual(plain(f.items().filter((item) => item.kind === 'text').map((item) => item.text)), ['原分支消息', '新分支消息'])
})

test('同一 uuid 的历史/实时完整消息只出现一次，加载期间的新消息继续追加', async () => {
  const f = await fixture(); await f.reload(full())
  const pending = f.pending()
  f.emit(assistant('a-3')); f.emit(assistant('a-4'))
  pending.resolve([...full(), assistant('a-3')]); await pending.result
  assert.equal(f.items().filter((item) => item.id === 'a-3:0').length, 1)
  assert.equal(f.items().filter((item) => item.id === 'a-4:0').length, 1)
  assert.equal(f.state().historyIssue.a, undefined)
})

test('流式加载失败/回退不重复回放 delta，保留工具索引并可接收后续增量', async () => {
  const f = await fixture(); await f.reload(full())
  f.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'streaming' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '前' } } })
  const pending = f.pending()
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '中' } } })
  pending.resolve(full().slice(0, 2)); await pending.result
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后' } } })
  f.probe.flushTimelines()
  assert.equal(f.items().find((item) => item.msgId === 'streaming').text, '前中后')
})

for (const stale of ['success', 'failure']) {
  test(`并发重载旧请求 ${stale} 不覆盖新请求及 loading/error 状态`, async () => {
    const f = await fixture()
    const older = f.pending(), newer = f.pending()
    if (stale === 'failure') older.reject(new Error('旧失败'))
    else older.resolve([user('old')])
    await older.result
    assert.equal(f.state().loadingHistory.a, true)
    assert.equal(f.state().historyIssue.a, undefined)
    newer.resolve([user('new')]); await newer.result
    assert.equal(f.messages()[0].id, 'new')
    assert.equal(f.state().loadingHistory.a, false)
    assert.equal(f.state().historyIssue.a, undefined)
    assert.equal(f.probe.historyEvents.has('a'), false)
  })
}

test('较新请求先完成后，旧失败不能清除 loaded 或写入错误', async () => {
  const f = await fixture(), older = f.pending(), newer = f.pending()
  newer.resolve(full()); await newer.result
  older.reject(new Error('late failure')); await older.result
  assert.equal(f.probe.loaded.has('a'), true)
  assert.equal(f.state().historyIssue.a, undefined)
  assert.equal(f.messages().length, 4)
})

test('非法非数组历史按明确可重试错误处理，不清空已有内容', async () => {
  const f = await fixture(); await f.reload(full())
  const items = f.items()
  await f.reload({ unexpected: 'shape' })
  assert.equal(f.items(), items)
  assert.match(f.state().historyIssue.a.message, /历史数据格式无效/)
})

test('空历史真正成功时仍显示正常空态；加载时保留 TimelineList、错误重试禁用', async () => {
  const f = await fixture(); await f.reload([])
  assert.match(textOf(f.view()), /这个会话还没有可显示的内容/)
  f.store.setState({ historyIssue: { a: { level: 'error', message: '离线错误' } }, loadingHistory: { a: true } })
  const view = f.view()
  assert.equal(retry(view).props.disabled, true)
  assert.ok(walk(view).find((node) => node.type === 'TimelineList'))
})

test('实时存档写入故障只显示 warn，不写成任务异常、不改变 FIFO 状态', async () => {
  const f = await fixture(); await f.reload(full())
  const before = unchangedNavigation(f)
  f.emit(warning('本地聊天存档写入失败：离线磁盘已满'))
  f.probe.flushTimelines()
  const notice = f.items().at(-1)
  assert.equal(notice.kind, 'notice')
  assert.equal(notice.level, 'warn')
  assert.match(notice.text, /本地聊天存档写入失败/)
  assert.doesNotMatch(notice.text, /任务异常中断/)
  assert.deepEqual(unchangedNavigation(f), before)
})

test('加载期间实时存档警告在新构建器重放，后续消息不丢、不误标任务 error', async () => {
  const f = await fixture(); await f.reload(full())
  const before = unchangedNavigation(f), pending = f.pending()
  f.emit(warning('本地聊天存档写入失败'))
  f.emit(assistant('after-warning'))
  pending.resolve(full()); await pending.result
  assert.equal(f.items().filter((item) => item.kind === 'notice' && item.level === 'warn' && item.text === '本地聊天存档写入失败').length, 1)
  assert.equal(f.messages().at(-1).id, 'after-warning:0')
  assert.deepEqual(unchangedNavigation(f), before)
  assert.ok(!f.items().some((item) => item.kind === 'notice' && item.level === 'error'))
})

test('首次加载前已有活动分支实时消息，仍能纳入此前完整历史而不串分支', async () => {
  const f = await fixture([task('a', { activeSessionId: 'branch' })])
  f.emit(assistant('branch-live', '活动分支', 'branch'))
  await f.reload([...full(), boundary('branch'), assistant('branch-live', '活动分支', 'branch')])
  assert.equal(f.messages().length, 6)
  assert.equal(f.state().historyIssue.a, undefined)
  assert.equal(f.probe.loaded.has('a'), true)
})

test('相同 msgId 多块中的一块丢失不能由另一条新回复的条数掩盖', async () => {
  const f = await fixture()
  const old = assistant('multiblock')
  old.message.content.push({ type: 'text', text: '第二块' })
  await f.reload([old])
  await f.reload([assistant('multiblock'), assistant('different')])
  assert.deepEqual(f.messages().map((item) => item.id), ['multiblock:0', 'multiblock:1'])
  assert.equal(f.state().historyIssue.a.level, 'warn')
})

test('工具完成结果被回包遗漏，保留结果及内部工具索引，后续结果仍能更新', async () => {
  const f = await fixture()
  const tool = { type: 'assistant', uuid: 'tool-message', message: { id: 'tool-mid', content: [{ type: 'tool_use', id: 'tool-id', name: 'Read', input: { file_path: '/offline/read.txt' } }] } }
  const result = { type: 'user', uuid: 'tool-result', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-id', content: '完整工具结果' }] } }
  await f.reload([tool, result])
  const builder = f.probe.builders.get('a')
  await f.reload([tool])
  assert.equal(f.probe.builders.get('a'), builder)
  assert.equal(f.items().find((item) => item.id === 'tool-id').result, '完整工具结果')
  f.emit({ ...result, uuid: 'tool-result-later', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-id', content: '后续权威工具结果' }] } })
  f.probe.flushTimelines()
  assert.equal(f.items().find((item) => item.id === 'tool-id').result, '后续权威工具结果')
})
