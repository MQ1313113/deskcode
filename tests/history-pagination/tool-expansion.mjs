#!/usr/bin/env node
// node --test tests/history-pagination/tool-expansion.mjs
// 仅在内存中编译真实源码，替换 React/浏览器宿主；不构建、不读 SDK、不访问网络或模型。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile } from 'node:fs/promises'
import { rolldown } from 'rolldown'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const cachePath = resolve(root, 'src/renderer/src/tool-expansion.ts')
const timelinePath = resolve(root, 'src/renderer/src/components/Timeline.tsx')
async function compile(input) {
  const bundle = await rolldown({ input, platform: 'node', external: () => true, transform: { jsx: { runtime: 'automatic' } } })
  try { return (await bundle.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
  finally { await bundle.close() }
}
const [cacheCode, timelineCode, source] = await Promise.all([compile(cachePath), compile(timelinePath), readFile(timelinePath, 'utf8')])
const noNetwork = () => { throw new Error('离线测试禁止网络/模型') }
function loadCache() {
  const module = { exports: {} }
  vm.runInNewContext(cacheCode, { module, exports: module.exports, fetch: noNetwork, require: noNetwork })
  return module.exports
}
function hooks() {
  const cells = [], pending = []
  let cursor = 0
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  return {
    React: {
      memo: (fn) => fn,
      useState(initial) {
        const i = cursor++
        if (!cells[i]) cells[i] = { value: typeof initial === 'function' ? initial() : initial }
        return [cells[i].value, (next) => { cells[i].value = typeof next === 'function' ? next(cells[i].value) : next }]
      },
      useMemo(fn, deps) {
        const i = cursor++
        if (!cells[i] || !same(cells[i].deps, deps)) cells[i] = { deps, value: fn() }
        return cells[i].value
      },
      useEffect(fn, deps) {
        const i = cursor++, old = cells[i]
        if (!old || !same(old.deps, deps)) {
          cells[i] = { deps, cleanup: old?.cleanup }
          pending.push(() => { cells[i].cleanup?.(); cells[i].cleanup = fn() })
        }
      }
    },
    render(fn) { cursor = 0; return fn() },
    effects() { while (pending.length) pending.shift()() },
    dispose() { for (const cell of cells) cell?.cleanup?.() }
  }
}
function fixture() {
  const cache = loadCache(), jsx = (type, props, key) => ({ type, props, key })
  const f = {
    ...cache, state: { activeId: 'a', jump: null, outputs: {}, app: { home: '/offline' }, timelines: {}, tasks: [] },
    host: null, near: false, nearCalls: [], diffCalls: []
  }
  const React = Object.fromEntries(['memo', 'useState', 'useMemo', 'useEffect'].map((name) => [name, (...args) => name === 'memo' ? args[0] : f.host.React[name](...args)]))
  const dependencies = {
    react: React, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'lucide-react': new Proxy({}, { get: (_, name) => `icon:${String(name)}` }),
    '@shared/files': { resolveIn: () => '' }, '../tool-expansion': cache,
    './Markdown': {
      RenderBudget: { Provider: 'RenderBudget.Provider' }, Markdown: 'Markdown', DiffView: 'DiffView',
      useNearViewport(eager) { f.nearCalls.push(eager); return { ref: null, near: eager || f.near } },
      diffStat(...args) { f.diffCalls.push(args); return { add: 1, del: 1 } }
    },
    './Files': { isIntercepted: () => false, segmentFiles: () => [], OutputsBlock: 'OutputsBlock' },
    './Services': {}, './ui': { Spinner: 'Spinner' }, './SessionControls': {}, './ContextControl': {},
    '../store': { useStore: (selector) => selector(f.state) },
    '../utils': { cx: (...values) => values.filter(Boolean).join(' '), shortPath: (path) => path ?? '', fmtDuration: () => '', fmtTime: () => '' },
    '../styles/task.css': {}
  }
  const module = { exports: {} }
  vm.runInNewContext(timelineCode, {
    module, exports: module.exports, fetch: noNetwork,
    require(id) { assert.ok(id in dependencies, `禁止依赖：${id}`); return dependencies[id] }
  })
  Object.assign(f, module.exports)
  f.mount = (type, initialProps) => {
    const runtime = hooks()
    let props = initialProps
    const render = (next = props) => {
      props = next; f.host = runtime
      let tree = runtime.render(() => type(props))
      runtime.effects()
      tree = runtime.render(() => type(props))
      return tree
    }
    return { render, dispose: () => runtime.dispose() }
  }
  f.card = (props) => f.mount(f.ToolCard, { taskId: 'a', scope: f.sessionToolScope('s1'), ...props })
  return f
}
const tool = (id = 'shared-tool', extra = {}) => ({ kind: 'tool', id, name: 'Read', input: { file_path: '/offline/read' }, status: 'done', ts: 1, result: '完整工具结果', ...extra })
const user = (id) => ({ kind: 'user', id, text: '用户', images: [], ts: 1 })
const boundary = (id) => ({ kind: 'session', id: `boundary:${id}`, sessionId: id, sessionKind: 'fresh', ts: 1 })
const walk = (node) => Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' ? [node, ...walk(node.props?.children)] : []
const head = (tree) => walk(tree).find((node) => node.props?.className === 'tool-head')
const opened = (tree) => head(tree).props['aria-expanded']
const click = (instance) => head(instance.render()).props.onClick()
const firstItem = (tree) => walk(tree).find((node) => node.type === 'RenderBudget.Provider').props.children

 test('有界 LRU 保存显式展开和折叠，读取提升最近使用，不缓存默认状态', () => {
  const { ToolExpansionCache } = loadCache(), cache = new ToolExpansionCache(3)
  assert.equal(cache.read('missing'), null); assert.equal(cache.size, 0)
  cache.setManual('a', true); cache.setManual('b', false); cache.setManual('c', true)
  assert.equal(cache.read('a'), true)
  cache.setManual('d', false)
  assert.equal(cache.size, 3); assert.equal(cache.read('b'), null)
  assert.equal(cache.read('a'), true); assert.equal(cache.read('d'), false)
  assert.throws(() => new ToolExpansionCache(0), /正整数/)
})

test('默认容量 1024，跨大量任务和搜索仍有界，淘汰后恢复自动规则', () => {
  const { toolExpansion, TOOL_EXPANSION_LIMIT } = loadCache()
  assert.equal(TOOL_EXPANSION_LIMIT, 1024)
  for (let i = 0; i < 3000; i++) {
    toolExpansion.setManual(`task-${i}`, i % 2 === 0)
    toolExpansion.force(`search-${i}`, i + 1)
    assert.ok(toolExpansion.size <= TOOL_EXPANSION_LIMIT)
  }
  assert.equal(toolExpansion.read('task-0'), null)
  assert.equal(toolExpansion.read('search-2999'), true)
})

test('任务、会话、所有父工具身份和含分隔符的 ID 不碰撞', () => {
  const f = loadCache(), scope = f.sessionToolScope('session:x')
  const keys = [
    f.toolExpansionKey('task-a', scope, 'tool:x'),
    f.toolExpansionKey('task-b', scope, 'tool:x'),
    f.toolExpansionKey('task-a', f.sessionToolScope('session:y'), 'tool:x'),
    f.toolExpansionKey('task-a', f.childToolScope(scope, 'parent-a'), 'tool:x'),
    f.toolExpansionKey('task-a', f.childToolScope(scope, 'parent-b'), 'tool:x'),
    f.toolExpansionKey('task-a', f.childToolScope(f.childToolScope(scope, 'grandparent'), 'parent-a'), 'tool:x'),
    f.toolExpansionKey('task-a:session', f.sessionToolScope('x'), 'tool:x')
  ]
  assert.equal(new Set(keys).size, keys.length)
  f.toolExpansion.setManual(keys[0], true)
  for (const key of keys.slice(1)) assert.equal(f.toolExpansion.read(key), null)
})

test('手动展开在切换任务/分页卸载后恢复，其他任务同 ID 仍默认折叠', () => {
  const f = fixture(), a = f.card({ t: tool() })
  assert.equal(opened(a.render()), false); click(a); assert.equal(opened(a.render()), true); a.dispose()
  const b = f.card({ taskId: 'b', t: tool() }); assert.equal(opened(b.render()), false); b.dispose()
  assert.equal(opened(f.card({ t: tool() }).render()), true)
})

test('手动折叠优先于 Edit 自动展开、错误与运行中子代理，重挂载保持折叠', () => {
  for (const extra of [{ name: 'Edit' }, { status: 'error' }, { name: 'Agent', status: 'running' }]) {
    const f = fixture(), t = tool('auto', extra), card = f.card({ t })
    assert.equal(opened(card.render()), true); click(card); assert.equal(opened(card.render()), false); card.dispose()
    assert.equal(opened(f.card({ t: { ...t, input: { ...t.input } } }).render()), false)
  }
})

test('默认 Read/Bash 不全部展开，自动默认不写缓存；状态变化继续采用原自动规则', () => {
  const f = fixture(), card = f.card({ t: tool('status', { name: 'Edit', status: 'running' }) })
  assert.equal(opened(card.render()), false)
  assert.equal(opened(card.render({ taskId: 'a', scope: f.sessionToolScope('s1'), t: tool('status', { name: 'Edit', status: 'done' }) })), true)
  for (let i = 0; i < 1500; i++) assert.equal(opened(f.card({ t: tool(`read-${i}`, { name: i % 2 ? 'Bash' : 'Read' }) }).render()), false)
  assert.equal(f.toolExpansion.size, 0)
})

test('同一组件换任务或会话 scope 不沿用旧局部状态，返回原 identity 恢复选择', () => {
  const f = fixture(), t = tool(), props = { taskId: 'a', scope: f.sessionToolScope('s1'), t }, card = f.card(props)
  click(card); assert.equal(opened(card.render()), true)
  assert.equal(opened(card.render({ ...props, taskId: 'b' })), false)
  assert.equal(opened(card.render({ ...props, scope: f.sessionToolScope('s2') })), false)
  assert.equal(opened(card.render(props)), true)
})

test('历史搜索新 seq 强制展开；手动折叠后同 seq 重挂载不反复展开，新搜索仍有效', () => {
  const f = fixture(), card = f.card({ t: tool() })
  click(card); click(card); assert.equal(opened(card.render()), false)
  f.state.jump = { taskId: 'a', id: 'shared-tool', seq: 1 }
  assert.equal(opened(card.render()), true)
  click(card); assert.equal(opened(card.render()), false); card.dispose()
  const remount = f.card({ t: tool() }); assert.equal(opened(remount.render()), false)
  f.state.jump = { taskId: 'a', id: 'shared-tool', seq: 2 }
  assert.equal(opened(remount.render()), true)
  f.state.jump = null; remount.dispose()
  assert.equal(opened(f.card({ t: tool() }).render()), true)
})

test('其他任务相同 tool ID 的历史搜索不能强制展开当前任务', () => {
  const f = fixture(); f.state.jump = { taskId: 'b', id: 'shared-tool', seq: 1 }
  assert.equal(opened(f.card({ t: tool() }).render()), false)
  assert.equal(f.toolExpansion.size, 0)
})

test('缓存搜索 seq 不接受重复/过期/无效值，手动状态只被新搜索覆盖', () => {
  const { ToolExpansionCache } = loadCache(), cache = new ToolExpansionCache(4)
  assert.equal(cache.force('a', 10), true); cache.setManual('a', false)
  for (const seq of [10, 9, 0, -1, NaN, Infinity, 1.2]) assert.equal(cache.force('a', seq), false)
  assert.equal(cache.read('a'), false); assert.equal(cache.force('a', 11), true); assert.equal(cache.read('a'), true)
})

test('窗口缺少会话边界时从缓存获取 scope，TimelineList 仍只挂载传入条目', () => {
  const f = fixture(), old = tool(), fresh = tool(), all = [user('old'), old, boundary('s2'), user('new'), fresh]
  f.state.tasks = [{ id: 'a', activeSessionId: 's2', sessions: [{ id: 's1', kind: 'original' }] }]
  f.state.timelines.a = all
  const current = f.mount(f.TimelineList, { taskId: 'a', items: [fresh] }).render()
  const oldWindow = f.mount(f.TimelineList, { taskId: 'a', items: [old] }).render()
  const item = firstItem(current), previous = firstItem(oldWindow)
  assert.equal(item.props.scope, f.sessionToolScope('s2')); assert.equal(previous.props.scope, f.sessionToolScope('s1'))
  assert.equal(walk(current).filter((node) => node.type === 'RenderBudget.Provider').length, 1)
  assert.notEqual(walk(current).find((node) => node.type === 'RenderBudget.Provider').key, walk(oldWindow).find((node) => node.type === 'RenderBudget.Provider').key)
  const freshCard = f.mount(item.type, item.props).render(), oldCard = f.mount(previous.type, previous.props).render()
  assert.equal(freshCard.props.taskId, 'a'); assert.equal(oldCard.props.taskId, 'a')
  const before = f.mount(oldCard.type, oldCard.props); click(before)
  assert.equal(opened(f.mount(freshCard.type, freshCard.props).render()), false)
  assert.equal(opened(f.mount(oldCard.type, oldCard.props).render()), true)
})

test('Body → 嵌套 TimelineList → Item → ToolCard 完整传递任务、会话与父路径', () => {
  const f = fixture(), child = tool('same-child'), parent = tool('parent-a', { name: 'Agent', children: [child] })
  const parentCard = f.card({ t: parent }); click(parentCard)
  const bodyNode = walk(parentCard.render()).find((node) => typeof node.type === 'function' && node.type.name === 'Body')
  assert.equal(bodyNode.props.taskId, 'a')
  const body = f.mount(bodyNode.type, bodyNode.props).render()
  const nestedNode = walk(body).find((node) => node.type === f.TimelineList)
  assert.equal(nestedNode.props.taskId, 'a'); assert.equal(nestedNode.props.scope, f.childToolScope(f.sessionToolScope('s1'), 'parent-a'))
  const nested = f.mount(nestedNode.type, nestedNode.props).render(), item = firstItem(nested)
  const childNode = f.mount(item.type, item.props).render(), instance = f.mount(childNode.type, childNode.props)
  click(instance); instance.dispose()
  assert.equal(opened(f.mount(childNode.type, { ...childNode.props, t: { ...child } }).render()), true)
  assert.equal(opened(f.card({ t: child, scope: f.childToolScope(f.sessionToolScope('s1'), 'parent-b') }).render()), false)
  assert.equal(opened(f.card({ taskId: 'b', t: child, scope: childNode.props.scope }).render()), false)
})

test('会话范围不依赖页面索引或正文，前插更旧条目不改变既有工具 key', () => {
  const f = loadCache(), item = tool(), before = [boundary('s2'), user('u2'), item]
  const scope = f.sessionToolScope('s1')
  const old = f.timelineToolScopes(before, scope).get(item)
  const next = f.timelineToolScopes([user('u1'), tool('earlier'), ...before], scope).get(item)
  assert.equal(next, old)
  assert.equal(f.toolExpansionKey('a', next, item.id), f.toolExpansionKey('a', old, item.id))
})

test('屏外自动展开继续延迟正文及 diff，手动展开按需展示；格式化预算与截断规则不变', () => {
  const f = fixture(), card = f.card({ t: tool('edit', { name: 'Edit', input: { old_string: 'old', new_string: 'new' } }) })
  const deferred = card.render()
  assert.equal(deferred.props['data-render-mode'], 'deferred'); assert.equal(f.diffCalls.length, 0)
  assert.ok(walk(deferred).some((node) => node.props?.className === 'render-budget-note'))
  click(card); click(card)
  assert.equal(card.render().props['data-render-mode'], 'visible'); assert.ok(f.diffCalls.length > 0)
  assert.match(source, /const AUTO_OPEN = new Set\(\['Edit', 'MultiEdit', 'Write', 'ExitPlanMode', 'TodoWrite'\]\)/)
  assert.match(source, /const stat = useMemo\(\(\) => !near \? null/)
  assert.match(source, /value=\{i >= eagerStart\}/)
  assert.match(source, /case 'Read':\s*return t.result \? <pre className="out">\{clip\(t.result, 6000\)\}/)
  assert.match(source, /<DiffView oldText="" newText=\{i.content \?\? ''\} limit=\{40\}/)
})

test('TaskView 工具快照配合用户锚点保留正确会话，重复 ID/msgId/ts 也不串状态', () => {
  const f = fixture(), originalUser = user('original-user'), freshUser = user('fresh-user'), old = tool(), fresh = tool()
  const all = [originalUser, old, boundary('s2'), freshUser, fresh]
  f.state.tasks = [{ id: 'a', activeSessionId: 's2', sessions: [{ id: 's1', kind: 'original' }] }]
  f.state.timelines.a = all
  const snapshot = { ...fresh, input: { ...fresh.input } }
  const list = f.mount(f.TimelineList, { taskId: 'a', items: [freshUser, snapshot] }).render()
  const providers = walk(list).filter((node) => node.type === 'RenderBudget.Provider')
  assert.equal(providers.length, 2)
  assert.equal(providers[1].props.children.props.scope, f.sessionToolScope('s2'))
  const oldCopy = { ...old }
  const withFollowingAnchor = f.timelineToolScopes(all, f.sessionToolScope('s1'), [oldCopy, all[2], freshUser])
  assert.equal(withFollowingAnchor.get(oldCopy), f.sessionToolScope('s1'))
  assert.equal(withFollowingAnchor.get(freshUser), f.sessionToolScope('s2'))
})

test('窗口从工具快照开始时利用后续保留引用的用户逆推位置', () => {
  const f = loadCache(), old = tool(), fresh = tool(), later = user('later')
  const all = [user('original'), old, boundary('s2'), user('fresh'), fresh, later]
  const copy = { ...fresh }
  const scopes = f.timelineToolScopes(all, f.sessionToolScope('s1'), [copy, later])
  assert.equal(scopes.get(copy), f.sessionToolScope('s2'))
})

test('同任务两个会话的重复工具 ID 仅历史搜索实际首次命中的 scope 强制展开', () => {
  const f = fixture(), old = tool(), fresh = tool()
  f.state.tasks = [{ id: 'a', sessions: [{ id: 's1', kind: 'original' }] }]
  f.state.timelines.a = [old, boundary('s2'), fresh]
  f.state.jump = { taskId: 'a', id: old.id, seq: 1 }
  assert.equal(opened(f.card({ t: old, scope: f.sessionToolScope('s1') }).render()), true)
  assert.equal(opened(f.card({ t: fresh, scope: f.sessionToolScope('s2') }).render()), false)
  assert.equal(f.toolExpansion.read(f.toolExpansionKey('a', f.sessionToolScope('s2'), fresh.id)), null)
  const parent = tool('parent', { name: 'Agent', children: [tool('nested')] })
  assert.equal(f.findToolScope([boundary('s2'), parent], f.sessionToolScope('s1'), 'nested'), f.childToolScope(f.sessionToolScope('s2'), parent.id))
})
