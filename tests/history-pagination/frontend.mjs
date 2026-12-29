#!/usr/bin/env node
// node tests/history-pagination/frontend.mjs — 编译真实 renderer store/TimelineBuilder；禁止网络、SDK、模型 API。
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { test } from 'node:test'
import { rolldown } from 'rolldown'
import { readFile } from 'node:fs/promises'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(resolve(repo, 'package.json'))
let ts
for (const candidate of [process.env.DESKCODE_TEST_TYPESCRIPT, 'typescript'].filter(Boolean)) {
  try { const value = requireRepo(candidate); if (typeof value.transpileModule === 'function') { ts = value; break } } catch {}
}
const storePath = resolve(repo, 'src/renderer/src/store.ts')
async function compile(input, extra = {}) {
  const plugins = [...(extra.plugins ?? [])]
  if (ts) plugins.push({ name: 'offline-ts', transform(code, id) {
    if (!/\.tsx?$/.test(id)) return
    const result = ts.transpileModule(code, { fileName: id, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } })
    assert.deepEqual((result.diagnostics ?? []).filter((d) => d.category === ts.DiagnosticCategory.Error), [])
    return result.outputText
  } })
  const bundle = await rolldown({ input, platform: 'node', ...extra, plugins })
  try { return (await bundle.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
  finally { await bundle.close() }
}
const storeCode = await compile(storePath, {
  external: (id) => id === './api' || id === 'zustand',
  resolve: { alias: { '@shared': resolve(repo, 'src/shared') } },
  plugins: [{ name: 'page-probe', transform(code, id) {
    if (id === storePath) return code + '\nexport const __pageTest = { builders, loaded, pageCache, pageJobs, historyRequests, pageEventKeys, itemSessions, itemGroups, flushTimelines, builderFor };\n'
  } }]
})
const viewPath = resolve(repo, 'src/renderer/src/components/TaskView.tsx')
const viewCode = await compile(viewPath, { external: () => true, transform: { jsx: { runtime: 'automatic' } }, plugins: [{ name: 'view-probe', transform(code, id) {
  if (id === viewPath) return code + '\nexport const __viewTest = { readingAnchor, restoreAnchor, readingPositions, findTarget };\n'
} }] })
const navigationCode = await compile(resolve(repo, 'src/renderer/src/components/MessageNavigator.tsx'), { external: () => true, transform: { jsx: { runtime: 'automatic' } } })
const plain = (value) => JSON.parse(JSON.stringify(value))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const task = (id = 'a', extra = {}) => ({ id, title: id, cwd: '/offline', activeSessionId: id, sessions: [{ id, kind: 'original', at: 1 }], state: 'idle', pendingCount: 0, permissionMode: 'default', model: '', ...extra })
const user = (i, text = '重复正文', session_id = 'a') => ({ type: 'user', uuid: `u${i}`, session_id, message: { content: text } })
const assistant = (i, text = `回复${i}`, session_id = 'a') => ({ type: 'assistant', uuid: `a${i}`, session_id, message: { id: `m${i}`, content: [{ type: 'text', text }] } })
const directory = (total = 120) => Array.from({ length: total }, (_, i) => ({ kind: 'user', id: `u${i + 1}`, text: '重复正文', images: 0, ts: i, sessionId: 'a' }))
function page(from = 91, to = 120, extra = {}) {
  return { messages: Array.from({ length: to - from + 1 }, (_, i) => [user(from + i), assistant(from + i)]).flat(), users: directory(), before: from > 1 ? `before-${from}` : null, hasMore: from > 1, revision: 'r1', warnings: [], start: (from - 1) * 2, end: to * 2, total: 240, ...extra }
}
function create(initializer) {
  let state
  const set = (value) => { state = { ...state, ...(typeof value === 'function' ? value(state) : value) } }
  const store = (selector) => selector(state)
  store.getState = () => state; store.setState = set
  state = initializer(set, store.getState)
  return store
}
async function fixture(initial = [task(), task('b')]) {
  const handlers = new Map(), timers = new Map()
  let serial = 0
  const f = { calls: [], fullCalls: [], ancillary: [], next: page(), initial }
  const api = {
    on: (name, callback) => handlers.set(name, callback),
    app: { info: async () => ({ platform: 'linux', home: '/offline' }) },
    settings: { get: async () => ({ setupDone: true, notifySound: false, defaultPermissionMode: 'default', defaultModel: '' }) },
    tasks: {
      list: async () => structuredClone(f.initial), pending: async () => [], commands: async () => [], context: async (id) => { f.ancillary.push(['context', id]); return null },
      historyPage: (id, request) => { f.calls.push({ id, request: plain(request) }); return f.request ? f.request(id, request) : Promise.resolve(structuredClone(f.next)) },
      history: async (id) => { f.fullCalls.push(id); return f.history ? f.history(id) : structuredClone(page(1, 120).messages) },
      runDir: async () => '/offline', send: async () => f.sendResult ?? ({ ok: true }),
      recover: async () => ({ ok: true }), compact: async () => ({ ok: true })
    },
    projects: { recent: async () => [], isTrusted: async () => true, state: async () => ({ mine: [], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {} }) },
    update: { state: async () => null }, env: { check: async () => ({ ready: true }) },
    notify: { list: async () => [] }, services: { list: async () => ({ services: [], bg: [] }) },
    organize: { state: async () => null }, models: { list: async () => ({ models: [], source: 'fallback', updatedAt: 0 }) },
    ui: { setActiveTask: async () => {} }, git: { info: async (cwd) => { f.ancillary.push(['git', cwd]); return null } }, files: { outputs: async (id) => { f.ancillary.push(['outputs', id]); return [] } }
  }
  const module = { exports: {} }
  vm.runInNewContext(storeCode, {
    module, exports: module.exports, console,
    require(id) { if (id === './api') return { api, errMsg: (error) => String(error?.message || error) }; if (id === 'zustand') return { create }; throw new Error(`禁止依赖 ${id}`) },
    fetch() { throw new Error('禁止网络') },
    document: { hidden: false, hasFocus: () => true, addEventListener() {}, documentElement: { dataset: {}, classList: { toggle() {} } } },
    window: { addEventListener() {} }, performance: { now: () => 0 }, crypto: { randomUUID: () => 'offline-id' },
    setTimeout(callback, delay) { if (delay <= 16) return setTimeout(callback, delay); const id = ++serial; timers.set(id, callback); return id }, clearTimeout(id) { timers.delete(id) }
  }, { filename: 'actual-pagination-store.cjs', timeout: 3000 })
  f.store = module.exports.useStore; f.probe = module.exports.__pageTest; f.window = module.exports.historyWindow
  f.state = () => f.store.getState(); f.items = (id = 'a') => f.state().timelines[id] ?? []
  await f.state().init(); f.store.setState({ activeId: 'a', view: 'task' })
  f.emit = (msg, taskId = 'a') => handlers.get('task:event')({ taskId, msg })
  f.load = (value = f.next, request = {}, id = 'a') => { f.next = value; return f.state().loadHistoryPage(id, request) }
  return f
}
function renderView(store, runtime) {
  const jsx = (type, props, key) => ({ type, props, key }), noop = () => {}
  const React = runtime?.React ?? { memo: (fn) => fn, useMemo: (fn) => fn(), useCallback: (fn) => fn, useEffect: noop, useLayoutEffect: noop, useRef: (current) => ({ current }), useState: (initial) => [initial, noop] }
  const module = { exports: {} }
  const deps = {
    react: React, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': new Proxy({}, { get: (_, name) => `icon:${String(name)}` }),
    '../store': { useStore: store, selectActiveTask: (s) => s.tasks.find((t) => t.id === s.activeId), EMPTY_ITEMS: [] },
    '../utils': { baseName: (p) => p, homeShort: (p) => p, cx: (...x) => x.filter(Boolean).join(' ') }, '../api': {}, '../highlight': { clearHighlight: noop, collectRanges: () => [], setHighlight: noop, tokensOf: () => [] },
    './Cards': {}, './Composer': { Composer: 'Composer' }, './Markdown': { MdCtx: { Provider: 'provider' } }, './Preview': {}, './RightPanel': {}, './SearchPalette': {}, './Services': {},
    './Timeline': { TimelineList: 'TimelineList' }, './ui': {}, './TaskSetup': { MEM_SHORT: {} }, './SessionControls': {}, './MessageNavigator': { MessageNavigator: 'MessageNavigator' }
  }
  vm.runInNewContext(viewCode, { module, exports: module.exports, ...runtime?.globals, require(id) { assert.ok(id in deps, `禁止 UI 依赖 ${id}`); return deps[id] } })
  if (runtime) return () => module.exports.TaskView()
  const tree = module.exports.TaskView()
  tree.__probe = module.exports.__viewTest
  return tree
}
function walk(node) { if (Array.isArray(node)) return node.flatMap(walk); if (!node || typeof node !== 'object') return []; return [node, ...walk(node.props?.children)] }

 test('首开仅近30轮，目录包含全120条身份；切回已读任务不重新读盘', async () => {
  const f = await fixture(); await f.state().openTask('a')
  assert.equal(f.items().filter((x) => x.kind === 'user').length, 30)
  assert.equal(f.state().historyPaging.a.users.length, 120)
  assert.equal(f.fullCalls.length, 0); assert.equal(f.probe.loaded.has('a'), false)
  await f.state().openTask('b'); await f.state().openTask('a')
  assert.equal(f.calls.filter((x) => x.id === 'a').length, 1)
})

test('上翻只前插完整轮次、身份去重；不调用旧全快照缺失保护', async () => {
  const f = await fixture(); await f.load(); const builder = f.probe.builders.get('a')
  await f.load(page(61, 95), { before: 'before-91' })
  assert.equal(f.probe.builders.get('a'), builder)
  assert.equal(f.items().filter((x) => x.kind === 'user').length, 60)
  assert.deepEqual(plain(f.items().filter((x) => x.kind === 'user').map((x) => x.id)), Array.from({ length: 60 }, (_, i) => `u${i + 61}`))
  assert.equal(f.state().historyIssue.a, undefined)
  assert.equal(f.state().historyPaging.a.before, 'before-61')
})

test('同方向并发上翻只读一次，已读 before 回包走缓存', async () => {
  const f = await fixture(); await f.load(); const gate = deferred(); f.request = () => gate.promise
  const first = f.state().loadHistoryPage('a', { before: 'before-91' })
  const second = f.state().loadHistoryPage('a', { before: 'before-91' })
  assert.equal(f.calls.length, 2); gate.resolve(page(61, 90)); assert.equal(await first, true); assert.equal(await second, true)
  f.request = undefined; await f.state().loadHistoryPage('a', { before: 'before-91' })
  assert.equal(f.calls.length, 2)
  assert.equal(f.probe.pageJobs.has('a'), false)
  f.next = page(31, 60); await f.state().loadHistoryPage('a', { before: 'before-61' })
  assert.equal(f.calls.length, 3); assert.ok(f.items().some((item) => item.id === 'u31'))
})

test('分页与分批构建期间保留实时 delta 和工具索引，不重放增量', async () => {
  const f = await fixture(); await f.load()
  f.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'live-mid' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '前' } } })
  const b = f.probe.builders.get('a'), gate = deferred(); f.request = () => gate.promise
  const pending = f.state().loadHistoryPage('a', { before: 'before-91' })
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '中' } } })
  gate.resolve(page(1, 90)); await pending
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后' } } }); f.probe.flushTimelines()
  assert.equal(f.probe.builders.get('a'), b)
  assert.equal(f.items().find((x) => x.msgId === 'live-mid').text, '前中后')
  assert.equal(f.items().filter((x) => x.msgId === 'live-mid').length, 1)
})

test('实时 UUID 与加载历史去重，后续重复完整事件不重复追加', async () => {
  const f = await fixture(); const gate = deferred(); f.request = () => gate.promise
  const pending = f.state().loadHistoryPage('a'); f.emit(assistant(120)); gate.resolve(page()); await pending
  f.emit(assistant(120)); f.probe.flushTimelines()
  assert.equal(f.items().filter((x) => x.id === 'a120:0').length, 1)
})

test('本地临时 user 不按相同正文丢弃；分页 loading 不阻止发送', async () => {
  const f = await fixture(); await f.load(); const gate = deferred(); f.request = () => gate.promise
  const pending = f.state().loadHistoryPage('a', { before: 'before-91' })
  assert.equal(f.state().loadingHistory.a, undefined)
  assert.equal(await f.state().sendMessage('重复正文', [], []), true)
  const local = f.items().findLast((x) => x.kind === 'user').id
  gate.resolve(page(61, 90)); await pending
  assert.ok(f.items().some((x) => x.id === local)); assert.ok(f.items().some((x) => x.id === 'u120'))
  const composer = walk(renderView(f.store)).find((x) => x.type === 'Composer')
  assert.equal(composer.props.sessionBusy, false)
})

for (const failure of ['reject', 'warning', 'shape']) test(`分页${failure}保留既有历史和实时 builder，不标成功、不伪造任务异常`, async () => {
  const f = await fixture(); await f.load(); const b = f.probe.builders.get('a'), state = f.state().tasks[0].state
  if (failure === 'reject') f.request = async () => { throw new Error('磁盘离线') }
  const result = await f.load(failure === 'warning' ? page(61, 90, { warnings: [{ message: '记录只恢复了一部分' }] }) : failure === 'shape' ? {} : page(61, 90), { before: 'before-91' })
  assert.equal(result, false); assert.equal(f.probe.builders.get('a'), b); assert.ok(f.items().some((x) => x.id === 'u120'))
  assert.ok(f.state().historyIssue.a); assert.equal(f.state().historyPaging.a.loading, false)
  assert.equal(f.state().tasks[0].state, state); assert.equal(f.probe.loaded.has('a'), false)
  assert.doesNotMatch(f.state().historyIssue.a.message, /任务异常中断/)
})

for (const result of ['success', 'failure']) test(`过期上翻${result}不覆盖新的 refresh／busy／错误`, async () => {
  const f = await fixture(); await f.load(); const gates = [deferred(), deferred()]; let index = 0; f.request = () => gates[index++].promise
  const old = f.state().loadHistoryPage('a', { before: 'before-91' }), fresh = f.state().loadHistoryPage('a', { refresh: true })
  gates[1].resolve(page(91, 120, { revision: 'r2' })); await fresh
  if (result === 'failure') gates[0].reject(new Error('旧请求失败')); else gates[0].resolve(page(61, 90))
  await old; assert.equal(f.state().historyPaging.a.revision, 'r2'); assert.equal(f.state().historyPaging.a.loading, false)
  assert.equal(f.state().historyIssue.a, undefined); assert.equal(f.items().filter((x) => x.kind === 'user').length, 30)
})

test('revision 不一致显式保留旧页，重试走 refresh 而不是偷偷拼接', async () => {
  const f = await fixture(); await f.load(); assert.equal(await f.load(page(61, 90, { revision: 'r2' }), { before: 'before-91' }), false)
  assert.equal(f.items().filter((x) => x.kind === 'user').length, 30); assert.match(f.state().historyIssue.a.message, /HISTORY_CURSOR_EXPIRED/)
  f.next = page(91, 120, { revision: 'r2' }); await f.state().retryHistory('a')
  assert.deepEqual(f.calls.at(-1).request, { refresh: true }); assert.equal(f.state().historyIssue.a, undefined)
})

test('会话身份改变使旧页回包失效', async () => {
  const f = await fixture(); const gate = deferred(); f.request = () => gate.promise
  const pending = f.state().loadHistoryPage('a'); f.store.setState({ tasks: [task('a', { activeSessionId: 'changed' })] })
  gate.resolve(page()); assert.equal(await pending, false); assert.equal(f.items().length, 0)
})

test('全历史搜索按 id 请求目标页；重复正文不定位已载近页', async () => {
  const f = await fixture(); await f.load(); f.next = page(1, 30, { targetFound: true })
  await f.state().jumpTo({ taskId: 'a', id: 'u2', kind: 'u', q: '重复正文' })
  assert.deepEqual(f.calls.at(-1).request, { target: { id: 'u2', kind: 'u', q: '重复正文' } })
  assert.equal(f.state().jump.id, 'u2'); assert.ok(f.items().some((x) => x.id === 'u2'))
  const calls = f.calls.length; await f.state().jumpTo({ taskId: 'a', id: 'u3', kind: 'u', q: '重复正文' }); assert.equal(f.calls.length, calls)
})

test('目标页找不到不伪称成功跳转，错误仍可重试', async () => {
  const f = await fixture(); await f.load(); f.next = page(91, 120, { targetFound: false })
  await f.state().jumpTo({ taskId: 'a', id: 'missing', kind: 'u', q: '重复正文' })
  assert.equal(f.state().jump, null); assert.match(f.state().toastMsg, /未能载入目标/)
})

test('缓存120轮只挂载最多60完整轮；未显示消息仍可定位到窗口', async () => {
  const f = await fixture(); await f.load(); await f.load(page(1, 90), { before: 'before-91' })
  const w = f.window(f.items()); assert.equal(w.items.filter((x) => x.kind === 'user').length, 60); assert.equal(w.start, 60)
  assert.equal(w.items[0].id, 'u61'); assert.equal(w.items.at(-1).id, 'a120:0')
  const tree = renderView(f.store), timeline = walk(tree).find((x) => x.type === 'TimelineList'), nav = walk(tree).find((x) => x.type === 'MessageNavigator')
  assert.equal(timeline.props.items.filter((x) => x.kind === 'user').length, 30); assert.equal(nav.props.messages.length, 120)
  await f.state().jumpTo({ taskId: 'a', id: 'u2', q: '重复正文', kind: 'u' })
  const target = walk(renderView(f.store)).find((x) => x.type === 'TimelineList')
  assert.ok(target.props.items.some((x) => x.id === 'u2')); assert.ok(target.props.items.filter((x) => x.kind === 'user').length <= 60)
})

test('showSessions 始终使用完整 reloadHistory 兼容入口', async () => {
  const f = await fixture(); await f.load(); await f.state().showSessions('a')
  assert.equal(f.fullCalls.length, 1); assert.equal(f.probe.loaded.has('a'), true)
  assert.equal(f.state().historyPaging.a.full, true); assert.equal(f.items().filter((x) => x.kind === 'user').length, 120)
})

test('TaskView 普通进入默认最新，阅读锚点仅供本次上翻；followLatest 不订阅 loading 改变', async () => {
  const source = await readFile(resolve(repo, 'src/renderer/src/components/TaskView.tsx'), 'utf8')
  assert.match(source, /rememberPosition\(task\.id/); assert.doesNotMatch(source, /restoreAnchor\(root, saved\)/)
  assert.match(source, /readingPositions\.size > 24/)
  assert.match(source, /pendingAnchor\.current/); assert.doesNotMatch(source, /useLayoutEffect\(followLatest,\s*\[[^\]]*loading/)
  assert.match(source, /return null \/\/ 给定身份/)
})

test('真实 TaskView 锚点辅助函数在前插800像素后保持相同屏幕位置；切回恢复已读位置', async () => {
  const f = await fixture(); await f.load()
  const probe = renderView(f.store).__probe
  let inserted = 0
  const root = { scrollTop: 200, getBoundingClientRect: () => ({ top: 100 }), querySelectorAll: () => [node], querySelector: () => node }
  const node = { dataset: { tid: 'u100' }, getBoundingClientRect: () => ({ top: 340 + inserted - root.scrollTop, bottom: 390 + inserted - root.scrollTop }) }
  const anchor = probe.readingAnchor(root); assert.equal(anchor.id, 'u100'); assert.equal(anchor.offset, 40)
  // CSS.escape 是真实浏览器提供的纯身份转义；VM 通过只含普通字符的测试值提供。
  inserted = 800
  // 函数运行于 VM；重新导入相同真实模块并注入 CSS。
  const module = { exports: {} }, noop = () => {}, jsx = () => null
  const react = { memo: (fn) => fn, useMemo: noop, useCallback: noop, useEffect: noop, useLayoutEffect: noop, useRef: noop, useState: noop }
  vm.runInNewContext(viewCode, { module, exports: module.exports, CSS: { escape: (id) => id }, require(id) { if (id === 'react') return react; if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx }; return {} } })
  const actual = module.exports.__viewTest
  actual.restoreAnchor(root, anchor); assert.equal(root.scrollTop, 1000); assert.equal(node.getBoundingClientRect().top - 100, 40)
  actual.readingPositions.set('a', { ...anchor, endId: 'u120' }); root.scrollTop = 0
  actual.restoreAnchor(root, actual.readingPositions.get('a')); assert.equal(root.scrollTop, 1000)
})

test('真实我的消息组件支持数量式附件摘要，1万条目录只挂载64行', async () => {
  const module = { exports: {} }, noop = () => {}, jsx = (type, props, key) => ({ type, props, key })
  const React = { memo: (fn) => fn, useMemo: (fn) => fn(), useEffect: noop, useRef: (current) => ({ current }), useState: (initial) => [initial, noop], useId: () => 'offline-navigation' }
  vm.runInNewContext(navigationCode, { module, exports: module.exports, require(id) {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx }
    if (id === '../utils') return { cx: (...items) => items.filter(Boolean).join(' ') }
    if (id.endsWith('.css')) return {}
    throw new Error(`禁止依赖 ${id}`)
  } })
  assert.equal(module.exports.messageSummary({ kind: 'user', id: 'image-only', text: '', images: 2, files: 1 }), '［2 张图片、1 个附件］')
  assert.equal(module.exports.messageSummary({ kind: 'user', id: 'long', text: 'x'.repeat(2000), images: 0 }).length, 240)
  const tree = module.exports.MessageNavigator({ messages: directory(10000), scroller: { current: null }, onNavigate: noop })
  assert.equal(walk(tree).filter((node) => node.type === 'button' && node.props?.className?.includes('message-nav-item')).length, 64)
})

test('列表报告会话切换后失效旧分页缓存，下次 openTask 不沿用旧 ready', async () => {
  const f = await fixture(); await f.load(); const gate = deferred(); f.request = () => gate.promise
  const pending = f.state().loadHistoryPage('a', { before: 'before-91' })
  f.initial = [task('a', { activeSessionId: 'branch' }), task('b')]
  await f.state().refreshTasks(); assert.equal(f.state().historyPaging.a.ready, false); assert.equal(f.probe.pageCache.has('a'), false)
  gate.resolve(page(61, 90)); assert.equal(await pending, false)
  const calls = f.calls.length; f.request = undefined; await f.state().openTask('a'); assert.equal(f.calls.length, calls + 1)
})

test('Electron 丢失 code 但保留中文过期消息时，重试也必须明确 refresh', async () => {
  const f = await fixture(); await f.load()
  f.request = async () => { throw new Error("Error invoking remote method 'tasks:historyPage': Error: 历史分页快照已过期或会话已切换，请重新加载最新历史。") }
  await f.state().loadHistoryPage('a', { before: 'before-91' })
  assert.deepEqual(plain(f.state().historyPaging.a.failed), { refresh: true })
  f.request = undefined; await f.state().retryHistory('a'); assert.deepEqual(f.calls.at(-1).request, { refresh: true })
})

test('target 旧页与近页之间的未载区间明确显示，点击补载仍使用目标页协议', async () => {
  const f = await fixture(); await f.load(); await f.load(page(1, 30, { targetFound: true }), { target: { id: 'u2', kind: 'u' } })
  // 普通进入只挂载最近一页；实际定位旧消息后才显示相邻页缓冲及其未载缺口。
  await f.state().jumpTo({ taskId: 'a', id: 'u2', kind: 'u', q: '重复正文' })
  const tree = renderView(f.store), nodes = walk(tree)
  const gap = nodes.find((node) => node.props?.className?.includes('history-page-gap'))
  assert.ok(gap)
  const button = walk(gap).find((node) => node.type === 'button'); f.next = page(31, 60, { targetFound: true }); button.props.onClick()
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.deepEqual(f.calls.at(-1).request, { target: { id: 'u60', kind: 'u' } })
})

test('原实时工具索引在分页合并后仍接收结果；首次近页缺少的运行中工具也能收尾', async () => {
  const f = await fixture(); await f.load()
  const toolMessage = (id) => ({ type: 'assistant', uuid: `message-${id}`, session_id: 'a', message: { id: `mid-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/offline/test' } }] } })
  const result = (id) => ({ type: 'user', uuid: `result-${id}`, session_id: 'a', message: { content: [{ type: 'tool_result', tool_use_id: id, content: '结果完整保留' }] } })
  f.emit(toolMessage('live-tool')); const original = f.probe.builders.get('a')
  await f.load(page(61, 90), { before: 'before-91' }); f.emit(result('live-tool')); f.probe.flushTimelines()
  assert.equal(f.probe.builders.get('a'), original); assert.equal(f.items().find((x) => x.id === 'live-tool').result, '结果完整保留')
  const g = await fixture(); g.emit(assistant('new-live'))
  await g.load(page(91, 120, { messages: [...page().messages, toolMessage('disk-running')] }))
  g.emit(result('disk-running')); g.probe.flushTimelines()
  assert.equal(g.items().find((x) => x.id === 'disk-running').result, '结果完整保留')
  assert.equal(g.items().filter((x) => x.id === 'disk-running').length, 1)
})

test('重复补入同一会话上下文只显示一次，并随更旧页移至最早已读用户前', async () => {
  const f = await fixture([task('a', { activeSessionId: 'branch' })])
  const context = { type: 'desk_session', kind: 'fresh', sessionId: 'branch', at: 2 }
  const branch = (from, to) => page(from, to, { users: directory().map((u) => ({ ...u, sessionId: 'branch' })), messages: [context, ...Array.from({ length: to - from + 1 }, (_, i) => [user(from + i, '重复正文', 'branch'), assistant(from + i, `分支回复${i}`, 'branch')]).flat()] })
  await f.load(branch(91, 120)); await f.load(branch(61, 90), { before: 'before-91' })
  assert.equal(f.items().filter((x) => x.kind === 'session').length, 1)
  assert.equal(f.items()[0].kind, 'session'); assert.equal(f.items()[1].id, 'u61')
})

const toolUse = (id, input = {}, extra = {}) => ({ type: 'assistant', uuid: `tool-message-${id}`, session_id: 'a', message: { id: `tool-mid-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input }] }, ...extra })
const toolResult = (id, text = '完整结果', extra = {}) => ({ type: 'user', uuid: `tool-result-${id}`, session_id: 'a', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, ...extra })
const customPage = (messages, users = directory(1), extra = {}) => page(1, 1, { messages, users, ...extra })

test('refresh完整工具结果提升原running对象与输入，重复live结果不使工具永久running；流式索引和后续结果仍可用', async () => {
  const f = await fixture()
  await f.load(customPage([user(1), toolUse('refresh-tool', {})]))
  const b = f.probe.builders.get('a'), index = b.toolIndex, original = index.get('refresh-tool')
  f.emit({ type: 'stream_event', uuid: 'shared-stream-uuid', event: { type: 'message_start', message: { id: 'refresh-stream' } } })
  f.emit({ type: 'stream_event', uuid: 'shared-stream-uuid', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', uuid: 'shared-stream-uuid', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '前' } } })
  const done = toolResult('refresh-tool', '磁盘已完成', { tool_use_result: { complete: true } })
  await f.load(customPage([user(1), toolUse('refresh-tool', { file_path: '/offline/full.txt' }), done], directory(1), { revision: 'r2' }), { refresh: true })
  assert.equal(f.probe.builders.get('a'), b); assert.equal(b.toolIndex, index); assert.equal(index.get('refresh-tool'), original)
  const tool = f.items().find((x) => x.id === 'refresh-tool')
  assert.equal(tool, original); assert.equal(tool.status, 'done'); assert.equal(tool.result, '磁盘已完成'); assert.equal(tool.input.file_path, '/offline/full.txt'); assert.deepEqual(plain(tool.resultData), { complete: true })
  f.emit(done); f.emit({ type: 'stream_event', uuid: 'shared-stream-uuid', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后' } } })
  f.emit(toolResult('refresh-tool', '新的权威结果', { uuid: 'different-result-uuid' })); f.probe.flushTimelines()
  assert.equal(f.items().find((x) => x.id === 'refresh-tool').result, '新的权威结果')
  assert.equal(f.items().find((x) => x.msgId === 'refresh-stream').text, '前后')
  assert.equal(f.items().filter((x) => x.id === 'refresh-tool').length, 1); assert.equal(f.state().historyIssue.a, undefined)
})

test('完整页补齐工具children和嵌套工具完成态，保留既有子代理及后续toolIndex接线', async () => {
  const f = await fixture()
  const child = { ...assistant('child-existing', '已有子代理'), parent_tool_use_id: 'parent' }
  await f.load(customPage([user(1), toolUse('parent'), child]))
  const b = f.probe.builders.get('a'), parent = b.toolIndex.get('parent')
  const nested = toolUse('nested', { file_path: '/offline/nested' }, { parent_tool_use_id: 'parent' })
  const nestedResult = toolResult('nested', '子工具完整结果', { parent_tool_use_id: 'parent' })
  await f.load(customPage([user(1), toolUse('parent', { description: '完整输入' }), nested, nestedResult, toolResult('parent')], directory(1), { revision: 'r2' }), { refresh: true })
  const after = f.items().find((x) => x.id === 'parent')
  assert.equal(after, b.toolIndex.get('parent')); assert.equal(parent.children[0].text, '已有子代理')
  assert.equal(after.children.filter((x) => x.id === 'nested').length, 1)
  assert.equal(after.children.find((x) => x.id === 'nested').status, 'done'); assert.equal(after.children.find((x) => x.id === 'nested').result, '子工具完整结果')
  f.emit(toolResult('nested', '嵌套工具后续权威结果', { uuid: 'nested-result-new', parent_tool_use_id: 'parent' })); f.probe.flushTimelines()
  assert.equal(f.items().find((x) => x.id === 'parent').children.find((x) => x.id === 'nested').result, '嵌套工具后续权威结果')
  assert.ok(f.items().find((x) => x.id === 'parent').children.some((x) => x.text === '已有子代理'))
})

test('完成工具不被旧running页降级，完整assistant输入仍补齐空占位', async () => {
  const f = await fixture()
  await f.load(customPage([user(1), toolUse('complete', { file_path: '/offline/a' }), toolResult('complete', '最终结果')]))
  await f.load(customPage([user(1), toolUse('complete')], directory(1), { revision: 'r2' }), { refresh: true })
  const tool = f.items().find((x) => x.id === 'complete')
  assert.equal(tool.status, 'done'); assert.equal(tool.result, '最终结果'); assert.equal(tool.input.file_path, '/offline/a')
})

test('分页→截断兼容reload回退→完整reload及重复live完整事件均只保留一次，失败不丢去重身份', async () => {
  const f = await fixture(); await f.load()
  const live = assistant('refresh-live', '刷新实时完整内容'), stream = (event) => f.emit({ type: 'stream_event', event })
  stream({ type: 'message_start', message: { id: 'refresh-live-stream' } }); stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '前' } })
  const b = f.probe.builders.get('a'), gate = deferred(); f.history = () => gate.promise
  const pending = f.state().reloadHistory('a'); f.emit(live); stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '中' } })
  gate.resolve([user(91)]); await pending
  assert.equal(f.probe.builders.get('a'), b); assert.ok(f.state().historyIssue.a)
  f.emit(live); stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后' } }); f.probe.flushTimelines()
  assert.equal(f.items().filter((x) => x.id === 'arefresh-live:0').length, 1); assert.equal(f.items().find((x) => x.msgId === 'refresh-live-stream').text, '前中后')
  const final = { ...assistant('refresh-final', '前中后'), message: { id: 'refresh-live-stream', content: [{ type: 'text', text: '前中后' }] } }
  const next = deferred(); f.history = () => next.promise
  const full = f.state().reloadHistory('a'); f.emit(live); next.resolve([...page(1, 120).messages, final, live, live]); await full
  f.emit(live); f.probe.flushTimelines()
  assert.equal(f.items().filter((x) => x.id === 'arefresh-live:0').length, 1); assert.equal(f.items().filter((x) => x.text === '前中后').length, 1)
  assert.equal(f.state().historyIssue.a, undefined); assert.equal(f.probe.loaded.has('a'), true)
  f.history = async () => { throw new Error('再次磁盘失败') }; await f.state().reloadHistory('a'); f.emit(live); f.probe.flushTimelines()
  assert.equal(f.items().filter((x) => x.id === 'arefresh-live:0').length, 1); assert.ok(f.state().historyIssue.a)
})

test('去重只按SDK uuid和scope：不同uuid相同msgId正文及不同子代理都保留，不屏蔽共享uuid的stream_event', async () => {
  const f = await fixture()
  const first = assistant('first', '合法相同正文'), second = { ...assistant('second', '合法相同正文'), message: structuredClone(first.message) }
  const a = { ...assistant('shared', '子代理A'), parent_tool_use_id: 'agent-a' }, b = { ...assistant('shared', '子代理B'), parent_tool_use_id: 'agent-b' }
  await f.load(customPage([user(1), first, first, second, toolUse('agent-a'), toolUse('agent-b'), a, b]))
  assert.equal(f.items().filter((x) => x.text === '合法相同正文').length, 2)
  assert.equal(f.items().find((x) => x.id === 'agent-a').children[0].text, '子代理A'); assert.equal(f.items().find((x) => x.id === 'agent-b').children[0].text, '子代理B')
  f.emit(a); f.emit(b); f.emit({ ...second, uuid: 'third-distinct' }); f.probe.flushTimelines()
  assert.equal(f.items().filter((x) => x.text === '合法相同正文').length, 3)
  assert.equal(f.items().find((x) => x.id === 'agent-a').children.length, 1); assert.equal(f.items().find((x) => x.id === 'agent-b').children.length, 1)
})

test('61用户中u1/tool与排队u2不可分，窗口允许超过60且保留工具；运行中工具上下文也不能隐藏', async () => {
  const f = await fixture()
  const rows = [user(1), toolUse('queued'), user(2), toolResult('queued'), assistant(2), ...page(3, 61).messages]
  await f.load(customPage(rows, directory(61)))
  const w = f.window(f.items())
  assert.equal(w.total, 61); assert.equal(w.start, 0); assert.equal(w.items[0].id, 'u1'); assert.equal(w.items.filter((x) => x.kind === 'user').length, 61)
  assert.equal(w.items.find((x) => x.id === 'queued').result, '完整结果')
  const end = f.window(f.items(), 'u1', 1); assert.equal(end.end, 2); assert.ok(end.items.some((x) => x.id === 'u2')); assert.ok(end.items.some((x) => x.id === 'queued'))
  const active = await fixture(); await active.load(customPage([user(1), toolUse('still-running'), ...page(2, 61).messages], directory(61)))
  assert.ok(active.window(active.items()).items.some((x) => x.id === 'still-running'))
})

test('跨session相同UUID目录排名按scope排序，会话边界位于对应分支前而非全部用户后', async () => {
  const f = await fixture([task('a', { activeSessionId: 'branch' })]), id = 'same-uuid'
  const original = { ...user(1), uuid: id }, branch = { ...user(2, '新分支', 'branch'), uuid: id }, marker = { type: 'desk_session', kind: 'fresh', sessionId: 'branch', at: 2 }
  const users = [{ ...directory(1)[0], id, sessionId: 'a' }, { ...directory(1)[0], id, sessionId: 'branch' }]
  await f.load(customPage([original, marker, branch], users))
  assert.deepEqual(plain(f.items().map((x) => x.kind)), ['user', 'session', 'user'])
  assert.equal(f.probe.itemSessions.get(f.items()[0]), 'a'); assert.equal(f.probe.itemSessions.get(f.items()[2]), 'branch')
})

// 确定性执行真实组件 hooks/事件，不替换组件业务函数，不依赖 DOM 库或网络。
function hookRuntime() {
  const cells = [], layouts = [], effects = [], timers = new Map(), frames = new Map()
  let cursor = 0, serial = 0
  const equal = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]))
  const memo = (fn, deps) => { const i = cursor++, old = cells[i]; if (!old || !equal(old.deps, deps)) cells[i] = { deps, value: fn() }; return cells[i].value }
  const effect = (queue, fn, deps) => { const i = cursor++, old = cells[i]; if (!old || !equal(old.deps, deps)) { cells[i] = { deps, cleanup: old?.cleanup }; queue.push(() => { cells[i].cleanup?.(); cells[i].cleanup = fn() }) } }
  const runtime = {
    React: {
      memo: (fn, compare) => { runtime.compare = compare; return fn }, useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
      useRef: (value) => { const i = cursor++; return cells[i] ?? (cells[i] = { current: value }) },
      useState: (value) => { const i = cursor++; if (!cells[i]) cells[i] = { value }; return [cells[i].value, (next) => { cells[i].value = typeof next === 'function' ? next(cells[i].value) : next }] },
      useEffect: (fn, deps) => effect(effects, fn, deps), useLayoutEffect: (fn, deps) => effect(layouts, fn, deps), useId: () => memo(() => 'runtime-nav', [])
    },
    globals: {
      performance: { now: () => 100 },
      CSS: { escape: (id) => id }, ResizeObserver: class { observe() {} disconnect() {} },
      document: { activeElement: null, addEventListener() {}, removeEventListener() {} },
      setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, delay }); return id }, clearTimeout: (id) => timers.delete(id),
      requestAnimationFrame(fn) { const id = ++serial; frames.set(id, fn); return id }, cancelAnimationFrame: (id) => frames.delete(id)
    },
    render(fn) { cursor = 0; return fn() },
    layout() { while (layouts.length) layouts.shift()() }, effects() { while (effects.length) effects.shift()() },
    timer(delay) { for (const [id, item] of [...timers]) if (item.delay === delay && timers.delete(id)) item.fn() },
    frame() { for (const [id, fn] of [...frames]) if (frames.delete(id)) fn() },
    dispose() { for (const cell of cells) cell?.cleanup?.() }
  }
  return runtime
}
function domRoot({ border = 6, height = 10000, client = 400, max = Infinity } = {}) {
  const listeners = new Map(), nodes = []
  let top = 0
  const root = {
    clientTop: border, scrollHeight: height, clientHeight: client, rectTop: 100, nodes, inserted: 0,
    get scrollTop() { return top }, set scrollTop(value) { top = Math.max(0, Math.min(max, value)) },
    get offsetTop() { return this.rectTop }, offsetParent: null,
    getBoundingClientRect() { return { top: this.rectTop, bottom: this.rectTop + this.clientHeight } },
    querySelectorAll: () => nodes,
    querySelector(selector) { return nodes.find((node) => selector === `[data-tid="${node.dataset.tid}"]`) ?? null },
    addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: (name) => listeners.delete(name),
    scroll() { listeners.get('scroll')?.() }, firstElementChild: null
  }
  root.add = (id, position, size = 100) => {
    const classes = new Set(), node = { dataset: { tid: id }, offsetWidth: 10, classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
      transformY: 0, get offsetTop() { return root.rectTop + root.clientTop + position + root.inserted }, offsetParent: null,
      getBoundingClientRect: () => ({ top: root.rectTop + root.clientTop + position + root.inserted - root.scrollTop + node.transformY, bottom: root.rectTop + root.clientTop + position + root.inserted - root.scrollTop + size + node.transformY }) }
    nodes.push(node); return node
  }
  return root
}
function viewRuntime(store, root) {
  const runtime = hookRuntime(), component = renderView(store, runtime)
  runtime.view = () => {
    const tree = runtime.render(component)
    const scroll = walk(tree).find((node) => node.props?.className === 'scroller')
    scroll.props.ref.current = root
    const column = walk(tree).find((node) => node.props?.ref && node.props?.className === 'column')
    column.props.ref.current = {}
    runtime.tree = tree; runtime.scroll = scroll; return tree
  }
  runtime.view(); runtime.layout(); runtime.effects(); return runtime
}
function navigatorRuntime(props) {
  const runtime = hookRuntime(), module = { exports: {} }, jsx = (type, props, key) => ({ type, props, key })
  vm.runInNewContext(navigationCode, { module, exports: module.exports, ...runtime.globals, require(id) {
    if (id === 'react') return runtime.React
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx }
    if (id === '../utils') return { cx: (...items) => items.filter(Boolean).join(' ') }
    if (id.endsWith('.css')) return {}
    throw new Error(`禁止 UI 依赖 ${id}`)
  } })
  runtime.view = () => { runtime.tree = runtime.render(() => module.exports.MessageNavigator(props)); return runtime.tree }
  runtime.pick = (id) => {
    let button = walk(runtime.view()).find((node) => node.type === 'button' && node.props?.['data-message-id'] === id)
    if (!button) { runtime.tree.props.onKeyDown({ key: 'End', preventDefault() {} }); button = walk(runtime.view()).find((node) => node.type === 'button' && node.props?.['data-message-id'] === id) }
    assert.ok(button, `真实目录窗口包含目标 ${id}`); button.props.onClick()
  }
  runtime.active = () => walk(runtime.view()).filter((node) => node.props?.['aria-current'] === 'location').map((node) => node.props['data-message-id'])
  runtime.view(); runtime.effects(); runtime.frame(); return runtime
}
const microtasks = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

test('真实TaskView等待旧页时滚轮继续飞行119.6875px，前插后最后实际阅读锚点保持≤3px且不在prepend后重新捕获', async () => {
  const f = await fixture(); await f.load()
  const root = domRoot(), node = root.add('u91', 162, 240), view = viewRuntime(f.store, root)
  root.scrollTop = 100; const gate = deferred(); f.request = () => gate.promise
  view.scroll.props.onWheelCapture({ currentTarget: root, deltaY: -450 })
  view.scroll.props.onScroll({ currentTarget: root }); await microtasks()
  assert.equal(f.calls.filter((call) => call.request.before).length, 1)
  view.view(); view.layout()
  root.scrollTop += 119.6875; view.scroll.props.onScroll({ currentTarget: root })
  const before = node.getBoundingClientRect().top - root.getBoundingClientRect().top
  gate.resolve(page(61, 90)); await f.probe.pageJobs.get('a').promise
  root.inserted = 800; view.view()
  // 模拟新DOM的原生scroll已排队，必须不能把插入后的屏幕坐标当作新锚点。
  view.scroll.props.onScroll({ currentTarget: root }); view.layout()
  const after = node.getBoundingClientRect().top - root.getBoundingClientRect().top
  assert.ok(Math.abs(after - before) <= 3, `${before}→${after}`)
  assert.equal(root.scrollTop, 1019.6875); assert.equal(f.calls.filter((call) => call.request.before).length, 1)
  view.dispose()
})

test('6px容器border及padding下，真实TaskView普通切B再A回到底部而非恢复历史阅读位置', async () => {
  const f = await fixture(); await f.load(); await f.load(page(61, 90), { before: 'before-91' })
  const root = domRoot(), node = root.add('u91', 4840, 160), view = viewRuntime(f.store, root)
  root.scrollTop = 4787; view.scroll.props.onWheelCapture({ currentTarget: root, deltaY: -450 }); view.scroll.props.onScroll({ currentTarget: root }); const before = root.scrollTop
  f.store.setState({ activeId: 'b' }); root.clientTop = 0; root.rectTop = 106; view.view(); view.layout()
  f.store.setState({ activeId: 'a' }); root.clientTop = 6; root.rectTop = 100; node.transformY = 6; view.view(); view.layout()
  assert.ok(root.scrollTop > before + 1000, `${before}→${root.scrollTop}`)
  assert.equal(root.scrollTop, root.scrollHeight, 'VM不做浏览器钳制，真实UI另断言distance≤3px')
  node.transformY = 0
  assert.equal(walk(view.tree).some((x) => x.props?.className === 'jump'), false)
  view.dispose()
})

test('真实onScroll旧页reject后不自动重发同before或清错；首次上滚仍自动，只有人工retry恢复', async () => {
  const f = await fixture(); await f.load(); const root = domRoot(), view = viewRuntime(f.store, root)
  root.add('u91', 162, 240); root.scrollTop = 100
  f.request = async () => { throw new Error('旧页拒绝保持可见') }
  view.scroll.props.onWheelCapture({ currentTarget: root, deltaY: -450 })
  view.scroll.props.onScroll({ currentTarget: root }); await microtasks(); view.view(); view.layout()
  assert.equal(f.calls.filter((call) => call.request.before).length, 1)
  for (let i = 0; i < 4; i++) { view.scroll.props.onScroll({ currentTarget: root }); await microtasks(); view.view(); view.layout() }
  assert.equal(f.calls.filter((call) => call.request.before).length, 1); assert.match(f.state().historyIssue.a.message, /旧页拒绝/)
  f.request = undefined; f.next = page(61, 90)
  const retry = walk(view.tree).find((node) => node.type === 'button' && walk(node).some((x) => x.props?.children === '重试加载历史'))
  assert.ok(retry); retry.props.onClick(); await microtasks()
  assert.equal(f.calls.filter((call) => call.request.before).length, 2); assert.equal(f.state().historyIssue.a, undefined)
  assert.deepEqual(f.calls.at(-1).request, { before: 'before-91' }); view.dispose()
})

test('真实异步jumpTo与定位回执：末端钳制前记录旧scrollTop不得误标最后user，resize保持pin而实际滚动解除', async () => {
  const f = await fixture(); await f.load()
  const root = domRoot({ border: 0, height: 900, client: 400, max: 500 })
  root.add('u91', 100); root.add('u119', 600); root.add('u120', 740)
  const view = viewRuntime(f.store, root); root.scrollTop = 0
  const navProps = walk(view.tree).find((node) => node.type === 'MessageNavigator').props
  const nav = navigatorRuntime(navProps); nav.pick('u119'); await microtasks()
  view.view(); view.layout(); view.effects(); view.timer(80); await microtasks()
  root.scroll(); nav.frame()
  assert.equal(root.scrollTop, 500); assert.deepEqual(nav.active(), ['u119']); assert.equal(root.nodes[1].classList.contains('flash'), true)
  root.scroll(); nav.frame(); assert.deepEqual(nav.active(), ['u119'])
  root.scrollTop = 450; root.scroll(); nav.frame(); assert.deepEqual(nav.active(), ['u91'])
  assert.equal(nav.compare(navProps, { ...navProps, messages: [...navProps.messages] }), true, '导航memo保留相同消息引用')
  nav.dispose(); view.dispose()
})

test('导航过期异步选择和错误任务回执不能覆盖新的目标；未挂载目录不能冒充当前第一条', async () => {
  const root = domRoot(), gates = new Map([['u1', deferred()], ['u2', deferred()]])
  const props = { taskId: 'a', messages: directory(2), scroller: { current: root }, onNavigate: (id) => gates.get(id).promise }
  const nav = navigatorRuntime(props)
  assert.deepEqual(nav.active(), [], '空DOM不可按全目录第一条误标')
  nav.pick('u1'); nav.pick('u2'); gates.get('u2').resolve({ taskId: 'a', id: 'u2', top: 200 }); await microtasks()
  gates.get('u1').resolve({ taskId: 'a', id: 'u1', top: 100 }); await microtasks()
  root.scrollTop = 200; root.scroll(); nav.frame(); assert.deepEqual(nav.active(), ['u2'])
  gates.set('u1', deferred()); nav.pick('u1'); gates.get('u1').resolve({ taskId: 'b', id: 'u1', top: 200 }); await microtasks()
  root.scroll(); nav.frame(); assert.deepEqual(nav.active(), [])
  nav.dispose()
})

test('真实TaskView连续导航只有单一messageFlash，旧节点立即清除且新timer不被旧timer清除', async () => {
  const f = await fixture(); await f.load(); const root = domRoot(), first = root.add('u95', 500), second = root.add('u96', 750), view = viewRuntime(f.store, root)
  f.store.setState({ jump: { taskId: 'a', id: 'u95', kind: 'u', q: '', seq: 1 } }); view.view(); view.layout(); view.effects(); view.timer(80)
  assert.equal(first.classList.contains('flash'), true)
  f.store.setState({ jump: { taskId: 'a', id: 'u96', kind: 'u', q: '', seq: 2 } }); view.view(); view.layout(); view.effects(); view.timer(80)
  assert.equal(first.classList.contains('flash'), false); assert.equal(second.classList.contains('flash'), true)
  view.timer(2000); assert.equal(first.classList.contains('flash'), false); assert.equal(second.classList.contains('flash'), false)
  view.dispose()
})

test('工具状态原位提升穿透真实TaskView/TimelineList的memo快照，旧渲染不被篡改且普通delta复用工具快照', async () => {
  const f = await fixture(); await f.load(customPage([user(1), toolUse('render-tool')]))
  const root = domRoot(), view = viewRuntime(f.store, root)
  const visibleTool = () => walk(view.tree).find((node) => node.type === 'TimelineList').props.items.find((item) => item.id === 'render-tool')
  const before = visibleTool(); assert.equal(before.status, 'running')
  await f.load(customPage([user(1), toolUse('render-tool', { file_path: '/offline/full' }), toolResult('render-tool', '可见已完成结果')], directory(1), { revision: 'r2' }), { refresh: true })
  view.view(); const after = visibleTool()
  assert.notEqual(after, before); assert.equal(before.status, 'running'); assert.equal(after.status, 'done'); assert.equal(after.result, '可见已完成结果')
  f.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'memo-delta' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '普通增量' } } }); f.probe.flushTimelines(); view.view()
  assert.equal(visibleTool(), after, '未变旧工具不能因text delta失去memo快照')
  view.dispose()
})

test('兼容完整reload后转分页refresh，仍保留原完整不可分工具组，不能重新从排队u2切窗', async () => {
  const f = await fixture(), rows = [user(1), toolUse('legacy-queued'), user(2), toolResult('legacy-queued'), assistant(2), ...page(3, 61).messages]
  f.history = async () => rows; await f.state().reloadHistory('a')
  assert.equal(f.state().historyPaging.a.full, true)
  await f.load(page(32, 61, { users: directory(61), revision: 'refresh-after-full' }), { refresh: true })
  const w = f.window(f.items()); assert.equal(w.total, 61); assert.equal(w.items[0].id, 'u1'); assert.equal(w.items.filter((item) => item.kind === 'user').length, 61)
  assert.equal(w.items.find((item) => item.id === 'legacy-queued').status, 'done')
})

// 2026-12 新策略：首屏正文优先，普通返回到底；不削弱历史身份/完整性断言。
test('refreshTasks无变化时数组和各任务引用稳定，仅变b时a引用不变', async () => {
  const f = await fixture(), before = f.state().tasks
  await f.state().refreshTasks()
  assert.equal(f.state().tasks, before)
  assert.equal(f.state().tasks[0], before[0]); assert.equal(f.state().tasks[1], before[1])
  f.initial[1].title = '仅B更新'
  await f.state().refreshTasks()
  assert.notEqual(f.state().tasks, before); assert.equal(f.state().tasks[0], before[0])
  assert.notEqual(f.state().tasks[1], before[1]); assert.equal(f.state().tasks[1].title, '仅B更新')
})

test('openTask近页挂起期间不提前查outputs/context/git，近页发布后下个事件循环才查', async () => {
  const f = await fixture(), gate = deferred()
  f.ancillary.length = 0; f.request = () => gate.promise
  const opening = f.state().openTask('a'); await microtasks()
  assert.equal(f.state().activeId, 'a'); assert.deepEqual(f.ancillary, [])
  gate.resolve(page()); await opening
  assert.ok(f.items().length > 0); assert.deepEqual(f.ancillary, [])
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(f.ancillary.some(x => x[0] === 'outputs' && x[1] === 'a'))
  assert.ok(f.ancillary.some(x => x[0] === 'context' && x[1] === 'a'))
  assert.ok(f.ancillary.some(x => x[0] === 'git'))
})

test('近页未完成就切离，旧任务附带查询不启动且后台页可正常完成', async () => {
  const f = await fixture(), gate = deferred()
  f.ancillary.length = 0; f.request = (id) => id === 'a' ? gate.promise : Promise.resolve(page(1, 2))
  const a = f.state().openTask('a'); await microtasks()
  await f.state().openTask('b'); await new Promise(resolve => setTimeout(resolve, 25))
  const count = f.ancillary.length
  gate.resolve(page()); await a; await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(f.state().activeId, 'b'); assert.ok(f.items('a').length > 0)
  assert.equal(f.ancillary.length, count)
  assert.ok(!f.ancillary.some(x => ['outputs', 'context'].includes(x[0]) && x[1] === 'a'))
})

// 2026-12-29：以切换前后的整轮执行内容为验收，不只统计 user 数量。
const mountedItems = (store) => walk(renderView(store)).filter((node) => node.type === 'TimelineList').flatMap((node) => node.props.items)

test('完整历史兼容读取后界面仍只挂载最近30轮，不因full标记渲染全部历史', async () => {
  const f = await fixture(); await f.state().reloadHistory('a')
  assert.equal(f.items().filter((item) => item.kind === 'user').length, 120)
  assert.equal(mountedItems(f.store).filter((item) => item.kind === 'user').length, 30)
  assert.ok(mountedItems(f.store).some((item) => item.id === 'u120'))
  assert.ok(!mountedItems(f.store).some((item) => item.id === 'u1'))
})

test('工具快照不丢完整组边界：61条排队输入的同一执行组不被渲染窗口截断', async () => {
  const f = await fixture()
  const rows = [user(1), toolUse('indivisible-group'), ...page(2, 61).messages, toolResult('indivisible-group', '整组最终结果')]
  await f.load(customPage(rows, directory(61)))
  const mounted = mountedItems(f.store)
  assert.equal(mounted.filter((item) => item.kind === 'user').length, 61)
  assert.ok(mounted.some((item) => item.id === 'indivisible-group' && item.result === '整组最终结果'))
})

test('切走再切回保留最近整轮的思考、回复、工具结果及统计，不重复请求历史', async () => {
  const f = await fixture()
  await f.load(customPage([user(1), assistant('initial', '已有完整回复')]))
  await f.state().sendMessage('继续执行', [], [])
  f.emit({ type: 'assistant', uuid: 'live-thinking', session_id: 'a', message: { id: 'live-thinking-mid', content: [{ type: 'thinking', thinking: '完整思考记录' }] } })
  f.emit(toolUse('switch-process', { command: 'printf offline' }))
  f.emit(toolResult('switch-process', '完整执行结果'))
  f.emit(assistant('live-final', '完整最终回复'))
  f.emit({ type: 'result', uuid: 'live-turn', session_id: 'a', subtype: 'success', num_turns: 28 })
  f.probe.flushTimelines()
  const before = plain(mountedItems(f.store)), count = f.calls.filter((call) => call.id === 'a').length
  await f.state().openTask('b'); await f.state().openTask('a')
  assert.deepEqual(plain(mountedItems(f.store)), before)
  assert.equal(f.calls.filter((call) => call.id === 'a').length, count)
  assert.ok(before.some((item) => item.id === 'switch-process' && item.result === '完整执行结果'))
  assert.ok(before.some((item) => item.kind === 'thinking' && item.text === '完整思考记录'))
})

test('已缓存120轮的普通界面最多挂载最近30轮，但每轮完整回复和工具结果保留', async () => {
  const f = await fixture()
  const rows = Array.from({ length: 120 }, (_, index) => {
    const i = index + 1
    return [user(i), toolUse(`bounded-tool-${i}`), toolResult(`bounded-tool-${i}`, `完整结果${i}`), assistant(i)]
  }).flat()
  await f.load(customPage(rows, directory(120)))
  const mounted = mountedItems(f.store)
  assert.equal(mounted.filter((item) => item.kind === 'user').length, 30)
  for (let i = 91; i <= 120; i++) {
    assert.ok(mounted.some((item) => item.id === `u${i}`))
    assert.ok(mounted.some((item) => item.id === `bounded-tool-${i}` && item.result === `完整结果${i}`))
    assert.ok(mounted.some((item) => item.id === `a${i}:0`))
  }
  assert.equal(f.items().filter((item) => item.kind === 'tool').length, 120)
})

test('61轮本地输入与近30轮磁盘回包按共同输出身份关联，最新30轮不能只剩user和turn', async () => {
  const f = await fixture(), b = f.probe.builderFor('a')
  for (let i = 1; i <= 61; i++) { b.addUser(`原始输入${i}`); b.apply(assistant(i)); b.apply({ type: 'result', uuid: `turn-${i}`, subtype: 'success' }) }
  f.probe.flushTimelines(); f.store.setState({ timelines: { a: b.items } })
  const old = b.items.filter((item) => item.kind === 'text').map((item) => item.id)
  await f.load(page(32, 61, { users: directory(61) }))
  const mounted = mountedItems(f.store)
  for (let i = 32; i <= 61; i++) {
    assert.ok(mounted.some((item) => item.id === `a${i}:0`), `最新回复${i}必须仍在本轮窗口`)
    assert.ok(mounted.some((item) => item.id === `turn-${i}`), `本轮统计${i}保留`)
  }
  for (const id of old) assert.ok(f.items().some((item) => item.id === id), '已显示回复不减少')
  assert.equal(f.items().filter((item) => item.kind === 'user').length, 61)
  assert.equal(mounted.filter((item) => item.kind === 'user').length, 30)
  const before = plain(mounted)
  await f.state().openTask('b'); await f.state().openTask('a')
  assert.deepEqual(plain(mountedItems(f.store)), before)
})

test('停止的空流式占位不能屏蔽磁盘完整正文及后续完整事件', async () => {
  const f = await fixture(), b = f.probe.builderFor('a'); b.addUser('输入')
  f.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  await f.load(customPage([user(1), assistant(1, '完整磁盘回复')]))
  f.emit(assistant(1, '完整磁盘回复')); f.probe.flushTimelines()
  assert.equal(f.items().filter((item) => item.kind === 'text' && item.text === '完整磁盘回复').length, 1)
  assert.ok(!mountedItems(f.store).some((item) => item.kind === 'text' && item.id.startsWith('s:') && !item.text))
})

test('发送回执使用真实UUID，后续磁盘同身份消息不会复制用户或挪走执行过程', async () => {
  const f = await fixture(); await f.load(customPage([user(1), assistant(1)]))
  f.sendResult = { ok: true, messageId: 'u2' }
  await f.state().sendMessage('相同正文也按身份区分', [], [])
  f.emit(toolUse('stable-identity-tool')); f.emit(toolResult('stable-identity-tool')); f.emit(assistant(2)); f.emit({ type: 'result', uuid: 'stable-turn', subtype: 'success' }); f.probe.flushTimelines()
  await f.load(customPage([user(1), assistant(1), user(2), toolUse('stable-identity-tool'), toolResult('stable-identity-tool'), assistant(2)], directory(2), { revision: 'r2' }), { refresh: true })
  assert.equal(f.items().filter((item) => item.kind === 'user' && item.id === 'u2').length, 1)
  const at = f.items().findIndex(item => item.id === 'u2'), reply = f.items().findIndex(item => item.id === 'a2:0'), turn = f.items().findIndex(item => item.id === 'stable-turn')
  assert.ok(at < reply && reply < turn)
  assert.ok(mountedItems(f.store).some(item => item.id === 'stable-identity-tool' && item.result === '完整结果'))
})

test('页消息先于发送回执到达，真实UUID已在界面则不再插入第二条本地用户', async () => {
  const f = await fixture(); await f.load(customPage([user(1), assistant(1)]))
  const gate = deferred(); f.sendResult = gate.promise
  const pending = f.state().sendMessage('第二条输入', [], [])
  await microtasks()
  await f.load(customPage([user(1), assistant(1), user(2), assistant(2)], directory(2), { revision: 'r2' }), { refresh: true })
  gate.resolve({ ok: true, messageId: 'u2' }); assert.equal(await pending, true)
  assert.equal(f.items().filter(item => item.kind === 'user' && item.id === 'u2').length, 1)
  assert.equal(f.items().filter(item => item.id === 'a2:0').length, 1)
})
