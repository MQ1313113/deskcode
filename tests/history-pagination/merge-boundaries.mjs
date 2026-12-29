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
    if (id === storePath) return code + '\nexport const __pageTest = { mergeHistoryPage, builders, loaded, pageCache, pageJobs, historyRequests, pageEventKeys, itemSessions, itemGroups, flushTimelines, builderFor };\n'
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
const toolUse = (id, input = {}, extra = {}) => ({ type: 'assistant', uuid: `tool-message-${id}`, session_id: 'a', message: { id: `tool-mid-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input }] }, ...extra })
const toolResult = (id, text = '完整结果', extra = {}) => ({ type: 'user', uuid: `tool-result-${id}`, session_id: 'a', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, ...extra })
const customPage = (messages, users = directory(1), extra = {}) => page(1, 1, { messages, users, ...extra })
test('审查探针：停止后非空正文不能被较短历史快照覆盖', async () => {
  const f = await fixture(), b = f.probe.builderFor('a'); b.addUser('输入', [], [], 1, 'u1')
  f.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '旧正文完整尾巴' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  await f.load(customPage([user(1), assistant(1, '旧正文')]))
  assert.ok(f.items().some(item => item.kind === 'text' && item.text.includes('完整尾巴')), JSON.stringify(plain(f.items())))
})

test('审查探针：旧临时输入与停止空占位替换后不可复制 user', async () => {
  const f = await fixture(), b = f.probe.builderFor('a'); b.addUser('输入')
  f.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
  f.emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } })
  await f.load(customPage([user(1, '输入'), assistant(1, '完整磁盘回复')]))
  assert.equal(f.items().filter(item => item.kind === 'user').length, 1, JSON.stringify(plain(f.items())))
})

test('审查探针：新页新增 user 不得插到已有上一轮统计之前', async () => {
  const f = await fixture()
  await f.load(customPage([user(1), assistant(1)]))
  f.emit({ type: 'result', uuid: 'turn1', subtype: 'success' }); f.probe.flushTimelines()
  await f.load(customPage([user(1), assistant(1), user(2), assistant(2)], directory(2), { revision: 'r2' }), { refresh: true })
  const ids=f.items().map(item=>item.id)
  assert.ok(ids.indexOf('turn1') < ids.indexOf('u2'), JSON.stringify(ids))
})

test('审查探针：snapshot缺少旧尾正文时新增 user 不得切走旧回复', async () => {
  const f = await fixture()
  await f.load(customPage([user(1), toolUse('tool1'), toolResult('tool1'), assistant(1, '内存完整尾回复')]))
  f.emit({ type: 'result', uuid: 'turn1', subtype: 'success' }); f.probe.flushTimelines()
  await f.load(customPage([user(1), toolUse('tool1'), toolResult('tool1'), user(2), assistant(2)], directory(2), { revision: 'r2' }), { refresh: true })
  const ids=f.items().map(item=>item.id)
  assert.ok(ids.indexOf('a1:0') < ids.indexOf('u2'), JSON.stringify(ids))
})

test('审查探针：200000条同组窗口与宽工具索引不栈溢出', async () => {
  const f = await fixture(), b=f.probe.builderFor('a')
  const rows=Array.from({length:200000}, (_,i)=>({kind:'user', id:`wide-${i}`, text:'x', images:[], ts:i}))
  for(const row of rows) f.probe.itemGroups.set(row,'one-group')
  const window=f.window(rows, undefined,30)
  assert.equal(window.items.length,200000)
  const tools=rows.map((r,i)=>({kind:'tool', id:r.id, name:'Read', input:{}, status:'done',ts:i}))
  b.registerHistoryTools(tools)
  assert.equal(b.items.length,0)
})

for (const text of ['不同正文更长但不能覆盖', '旧正文完整尾巴后续']) test('停止非空占位合并只接受同块前缀扩展：' + text, async () => {
  const f = await fixture(), b = f.probe.builderFor('a')
  b.addUser('原用户', [], [], 1, 'u1')
  b.items.push({kind:'text', id:'s:m1:0', msgId:'m1', text:'旧正文完整尾巴', streaming:false, ts:1})
  await f.load(customPage([user(1), assistant(1, text)]))
  const expected = text.startsWith('旧正文完整尾巴') ? text : '旧正文完整尾巴'
  assert.equal(f.items().filter(x=>x.kind==='text').length, 1)
  assert.equal(f.items().find(x=>x.kind==='text').text, expected)
})
test('多个新轮次在旧完整尾部之后、下一旧用户之前补入', async () => {
 const f=await fixture(), b=f.probe.builderFor('a')
 b.items=[{kind:'user',id:'u1',text:'1',images:[],ts:1},{kind:'text',id:'a1:0',msgId:'m1',text:'回复1',final:true,ts:1},{kind:'turn',id:'r1',subtype:'success',isError:false,ts:1},{kind:'user',id:'u4',text:'4',images:[],ts:4},{kind:'text',id:'a4:0',msgId:'m4',text:'回复4',final:true,ts:4}]
 await f.load(customPage([user(1),assistant(1),user(2),assistant(2),user(3),assistant(3),user(4),assistant(4)],directory(4)))
 assert.deepEqual(plain(f.items().map(x=>x.id)),['u1','a1:0','r1','u2','a2:0','u3','a3:0','u4','a4:0'])
})

const ids = f => plain(f.items().map(x => x.id))
const T = (id, text, mid = id.split(':')[0]) => ({ kind: 'text', id, msgId: mid, text, final: true, ts: 1 })
const U = (id) => ({ kind: 'user', id, text: '相同正文', images: [], ts: 1 })
const S = sessionId => ({ type: 'desk_session', sessionId, kind: 'fresh', at: 2 })
const D = (sessionId, id) => ({ kind: 'user', id, sessionId, text: '相同正文', images: 0, ts: 1 })

test('旧完整尾及turn位于多个新轮之前、下一旧user之前；同owner补充维持incoming顺序', async () => {
  const f = await fixture(), b = f.probe.builderFor('a')
  b.items = [U('u1'), T('a1:0', 'A', 'm1'), T('aC:0', 'C', 'mC'), T('tail:0', '旧尾'), {kind:'turn',id:'turn1',subtype:'success',isError:false,ts:1}, U('u4'), T('a4:0','4','m4')]
  const B = { ...assistant('B','B'), message: { id:'mB',content:[{type:'text',text:'B'}] } }
  const C = { ...assistant('C','C'), message: { id:'mC',content:[{type:'text',text:'C'}] } }
  const extra = assistant('D','D')
  assert.equal(await f.load(customPage([user(1),assistant(1,'A'),B,C,extra,user(2),assistant(2),user(3),assistant(3),user(4),assistant(4)],directory(4))),true)
  const got=ids(f)
  const expectedOld=['u1','a1:0','aC:0','tail:0','turn1','u4','a4:0']
  assert.deepEqual(got.filter(id=>expectedOld.includes(id)),expectedOld)
  assert.ok(got.indexOf('a1:0') < got.indexOf('aB:0') && got.indexOf('aB:0') < got.indexOf('aC:0') && got.indexOf('aC:0') < got.indexOf('aD:0'), JSON.stringify(got))
  assert.ok(got.indexOf('turn1') < got.indexOf('u2') && got.indexOf('u2') < got.indexOf('u3') && got.indexOf('u3') < got.indexOf('u4'), JSON.stringify(got))
})

test('跨session无共同锚：旧页无新marker时目录可前插到旧branch边界前', async () => {
  const f = await fixture([task('a',{activeSessionId:'branch'})])
  const users = [D('a','u1'),D('branch','u3')]
  await f.load(customPage([S('branch'),user(3,'新','branch'),assistant(3,'新答','branch')],users,{start:2}))
  const marker = f.items().find(x=>x.kind==='session').id
  await f.load(customPage([user(1),assistant(1)],users),{before:'older'})
  assert.deepEqual(ids(f),['u1','a1:0',marker,'u3','a3:0'])
})

test('跨session无共同锚：旧页带未见session marker仍须整体置于下一旧branch前', async () => {
  const f = await fixture([task('a',{activeSessionId:'branch'})])
  const users = [D('old','u1'),D('branch','u3')]
  await f.load(customPage([S('branch'),user(3,'新','branch'),assistant(3,'新答','branch')],users,{start:2}))
  const marker = f.items().find(x=>x.kind==='session').id
  assert.equal(await f.load(customPage([S('old'),user(1,'旧','old'),assistant(1,'旧答','old')],users),{before:'older'}),true)
  const oldMarker = f.items().find(x=>x.kind==='session'&&x.sessionId==='old').id
  assert.deepEqual(ids(f),[oldMarker,'u1','a1:0',marker,'u3','a3:0'])
})

for (const body of ['', '既有正文']) test(`模糊alias不按正文猜且保留两个合法不同UUID final；占位正文=${JSON.stringify(body)}`, async () => {
  const f = await fixture(), b = f.probe.builderFor('a')
  b.items = [U('u1'), {kind:'text',id:'s:m1:0',msgId:'m1',text:body,streaming:false,ts:1}]
  const other = { ...assistant(2,'另一合法final'),message:{id:'m1',content:[{type:'text',text:'另一合法final'}]} }
  assert.equal(await f.load(customPage([user(1),assistant(1,'既有正文'),other],directory(1))),true)
  assert.equal(f.items().filter(x=>x.kind==='text'&&x.final).length,2,JSON.stringify(plain(f.items())))
  assert.ok(f.items().some(x=>x.id==='s:m1:0'),JSON.stringify(ids(f)))
})

test('普通final相同msgId但不同UUID保留，重复相同UUID只一次', async () => {
  const f=await fixture()
  const other={...assistant(2,'合法相同正文'),message:{id:'m1',content:[{type:'text',text:'合法相同正文'}]}}
  await f.load(customPage([user(1),assistant(1,'合法相同正文'),other,other],directory(1)))
  assert.deepEqual(ids(f),['u1','a1:0','a2:0'])
  await f.load(customPage([user(1),assistant(1,'合法相同正文'),other],directory(1),{revision:'r2'}),{refresh:true})
  assert.deepEqual(ids(f),['u1','a1:0','a2:0'])
})

test('跨session相同alias不吞final；临时user证据不得跨session', async () => {
  const f=await fixture([task('a',{activeSessionId:'branch'})]),b=f.probe.builderFor('a')
  const old=[U('local'),{kind:'text',id:'s:m1:0',msgId:'m1',text:'',streaming:false,ts:1}]
  for(const row of old)f.probe.itemSessions.set(row,'old')
  b.items=old
  await f.load(customPage([user(1,'相同正文','branch'),assistant(1,'磁盘','branch')],[D('branch','u1')]))
  assert.equal(f.items().filter(x=>x.kind==='user').length,2)
  assert.equal(f.items().filter(x=>x.kind==='text'&&x.final).length,1)
})

test('临时user证据双向唯一：两个local owner指向同UUID时不合并user', async () => {
  const f=await fixture(),b=f.probe.builderFor('a')
  b.items=[U('local1'),T('a1:0','1','m1'),U('local2'),T('a2:0','2','m2')]
  await f.load(customPage([user(1),assistant(1),assistant(2)],directory(1)))
  assert.deepEqual(ids(f).filter(x=>x.startsWith('local')||x==='u1').sort(),['local1','local2','u1'])
})

test('巨型oldRows按桶合并无全数组反复slice：20万旧行+4000新轮', async () => {
  const f=await fixture(),merge=f.probe.mergeHistoryPage
  const n=100000, old=[], incoming=[], users=[]
  for(let i=0;i<n;i++){old.push(U(`u${2*i}`),T(`a${2*i}:0`,'x',`m${2*i}`));users.push(D('a',`u${2*i}`));if(i<4000)users.push(D('a',`u${2*i+1}`))}
  for(let i=0;i<4000;i++)incoming.push(U(`u${2*i+1}`),T(`a${2*i+1}:0`,'x',`m${2*i+1}`))
  const t=performance.now(), got=merge(old,incoming,users,'a','a'),elapsed=performance.now()-t
  console.log(`MERGE_LARGE old=${old.length} incoming=${incoming.length} users=${users.length} elapsed_ms=${elapsed.toFixed(1)}`)
  assert.equal(got.length,old.length+incoming.length)
  assert.deepEqual(plain(got.slice(0,8).map(x=>x.id)),['u0','a0:0','u1','a1:0','u2','a2:0','u3','a3:0'])
  let cursor=0;for(const item of got)if(item===old[cursor])cursor++
  assert.equal(cursor,old.length)
})

test('复杂度采样：多个合法UUID共享同alias的finalCandidates', async () => {
  const f=await fixture(),merge=f.probe.mergeHistoryPage
  for(const shared of [false,true])for(const n of [4000,8000,16000]){
    const rows=Array.from({length:n},(_,i)=>T(`uuid-${i}:0`,'x',shared?'same-msg':`m${i}`))
    const t=performance.now();const got=merge([],rows,[],'a','a');const elapsed=performance.now()-t
    console.log(`ALIAS_COMPLEXITY shared=${shared} n=${n} elapsed_ms=${elapsed.toFixed(1)}`)
    assert.equal(got.length,n)
  }
})
