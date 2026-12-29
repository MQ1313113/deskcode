#!/usr/bin/env node
// node --test tests/history-pagination/tool-identity.mjs
// 编译并执行当前真实 TimelineBuilder / 共享依赖；不复制业务函数、不构建、不安装、不访问网络/SDK/模型。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(join(repo, 'package.json'))
let ts
for (const candidate of [process.env.DESKCODE_TEST_TYPESCRIPT, '/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js', 'typescript'].filter(Boolean)) {
  try {
    const compiler = requireRepo(candidate)
    if (/^5\./.test(compiler.version ?? '') && typeof compiler.transpileModule === 'function') { ts = compiler; break }
  } catch {}
}
assert.ok(ts, '需要已有 TypeScript 5 compiler API；禁止下载/安装依赖。')
const plain = value => JSON.parse(JSON.stringify(value))
const noExternal = name => { throw new Error(`离线测试禁止外部依赖/网络/模型：${name}`) }
function moduleFrom(relative, imports = {}) {
  const filename = join(repo, relative), module = { exports: {} }
  const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName: filename, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  })
  const errors = (compiled.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error)
  assert.equal(errors.length, 0, `${filename}: ${errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`)
  vm.runInNewContext(compiled.outputText, {
    module, exports: module.exports, fetch: noExternal,
    require(name) { assert.ok(Object.hasOwn(imports, name), `禁止未授权导入：${name}`); return imports[name] }
  }, { filename, timeout: 5000 })
  return module.exports
}
const files = moduleFrom('src/shared/files.ts')
const attachments = moduleFrom('src/shared/attachments.ts', { './files': files })
const context = moduleFrom('src/shared/context.ts')
const { TimelineBuilder } = moduleFrom('src/shared/timeline.ts', { './attachments': attachments, './context': context })
const use = (id, parent = null, session = 'current', input = {}) => ({
  type: 'assistant', uuid: `use:${session}:${parent}:${id}`, session_id: session, parent_tool_use_id: parent,
  message: { id: `mid:${session}:${parent}:${id}`, content: [{ type: 'tool_use', id, name: 'Read', input }] }
})
const result = (id, text, parent = null, session = 'current', extra = {}) => ({
  type: 'user', uuid: `result:${session}:${parent}:${id}`, session_id: session, parent_tool_use_id: parent,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, ...extra
})
const text = (body, parent = null, session = 'current') => ({
  type: 'assistant', uuid: `text:${body}`, session_id: session, parent_tool_use_id: parent,
  message: { id: `mid:${body}`, content: [{ type: 'text', text: body }] }
})
const marker = (sessionId, at = 2) => ({ type: 'desk_session', kind: 'fresh', sessionId, at })
const stream = (b, event) => b.apply({ type: 'stream_event', session_id: 'current', event })
const root = (b, id) => b.items.find(item => item.kind === 'tool' && item.id === id)
const nested = (b, parent, id) => root(b, parent).children.find(item => item.kind === 'tool' && item.id === id)
function diskTools(messages, session = 'current') {
  const b = new TimelineBuilder({ history: true, sessionId: session })
  for (const message of messages) b.apply(message)
  return b.items
}
function mount(b, items) {
  b.registerHistoryTools(items)
  b.items = [...b.items, ...items]
}

// 数组内容归一化只用于跨 VM realm 比较；身份断言使用原对象，不替换实际业务函数。
test('跨 session 同 ID：注册新页后只更新当前工具，旧结果和对象保持不变', t => {
  t.diagnostic(`既有 TypeScript ${ts.version}；真实 TimelineBuilder；全程离线。`)
  const b = new TimelineBuilder({ sessionId: 'old' })
  b.apply(use('shared', null, 'old')); b.apply(result('shared', '旧结果', null, 'old'))
  const old = root(b, 'shared')
  b.apply(marker('current'))
  const page = diskTools([use('shared')]), fresh = page[0]
  mount(b, page)
  assert.equal(b.toolIndex.get('shared'), fresh)
  assert.equal(b.apply(result('shared', '新结果')), true)
  assert.equal(b.items[0], old)
  assert.deepEqual(Array.from(b.items.filter(item => item.kind === 'tool'), item => item.result), ['旧结果', '新结果'])
  assert.equal(b.toolIndex.get('shared'), b.items.at(-1))
  assert.notEqual(b.items.at(-1), fresh)
  assert.equal(fresh.status, 'running')
})

test('全树注册根据当前会话 marker 跳过旧 prefix 与后续其他会话', () => {
  const rows = diskTools([
    use('shared', null, 'old'), result('shared', '旧结果', null, 'old'),
    marker('current'), use('shared'),
    marker('future', 3), use('shared', null, 'future'), result('shared', '未来结果', null, 'future')
  ], 'old')
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.items = rows
  b.registerHistoryTools(rows)
  const current = rows[2], future = rows[4], old = rows[0]
  assert.equal(b.toolIndex.get('shared'), current)
  b.apply(result('shared', '当前结果'))
  assert.equal(b.items[0], old); assert.equal(b.items[4], future)
  assert.deepEqual(Array.from(b.items.filter(item => item.kind === 'tool'), item => item.result), ['旧结果', '当前结果', '未来结果'])
  assert.equal(b.toolIndex.get('shared'), b.items[2])
})

test('单项注册旧会话对象不能覆盖已接入的新工具索引', () => {
  const b = new TimelineBuilder({ sessionId: 'old' })
  b.apply(use('shared', null, 'old'))
  const old = root(b, 'shared')
  b.apply(marker('current')); b.apply(use('shared'))
  const fresh = b.toolIndex.get('shared')
  b.registerHistoryTools([old])
  assert.equal(b.toolIndex.get('shared'), fresh)
  b.apply(result('shared', '只更新新工具'))
  assert.equal(b.items[0], old); assert.equal(old.status, 'running')
  assert.equal(b.items.at(-1).result, '只更新新工具')
})

test('已有实时对象优先于注册的页对象，完整结果与后续 assistant 同 ID 仍接正确对象', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.apply(use('shared', null, 'current', { file_path: '/live' }))
  const live = root(b, 'shared'), page = diskTools([use('shared')])
  b.registerHistoryTools(page)
  assert.equal(b.toolIndex.get('shared'), live)
  b.apply(result('shared', '实时结果'))
  b.apply(use('shared', null, 'current', { file_path: '/complete' }))
  assert.equal(b.items.filter(item => item.kind === 'tool').length, 1)
  assert.equal(root(b, 'shared').result, '实时结果')
  assert.equal(root(b, 'shared').input.file_path, '/complete')
  assert.equal(b.toolIndex.get('shared'), root(b, 'shared'))
  assert.equal(page[0].status, 'running')
})

test('注册与合并对象不同：结果前重新接入当前可见对象，不能使用脱离树的页对象', () => {
  const visible = diskTools([use('parent'), use('nested', 'parent')])
  const incoming = diskTools([use('parent'), use('nested', 'parent')])
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.registerHistoryTools(incoming)
  b.items = visible
  b.apply(result('nested', '可见嵌套结果', 'parent'))
  assert.equal(nested(b, 'parent', 'nested').result, '可见嵌套结果')
  assert.equal(b.toolIndex.get('parent'), root(b, 'parent'))
  assert.equal(b.toolIndex.get('nested'), nested(b, 'parent', 'nested'))
  assert.equal(incoming[0].children[0].status, 'running')
  assert.equal(visible[0].children[0].status, 'running')
})

test('根与嵌套同 ID：完整 assistant、result 按父容器匹配，不相互改写', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.apply(use('shared')); b.apply(use('parent')); b.apply(use('shared', 'parent'))
  assert.equal(b.items.filter(item => item.kind === 'tool' && item.id === 'shared').length, 1)
  assert.equal(nested(b, 'parent', 'shared').status, 'running')
  b.apply(use('shared', 'parent', 'current', { file_path: '/nested' }))
  b.apply(result('shared', '子结果', 'parent'))
  assert.equal(root(b, 'shared').status, 'running')
  assert.equal(nested(b, 'parent', 'shared').input.file_path, '/nested')
  b.apply(result('shared', '根结果'))
  assert.equal(root(b, 'shared').result, '根结果')
  assert.equal(nested(b, 'parent', 'shared').result, '子结果')
  assert.equal(b.toolIndex.get('shared'), root(b, 'shared'))
  assert.equal(b.toolIndex.get('parent'), root(b, 'parent'))
})

test('不同父容器嵌套同 ID：两个结果和后续子代理文本均保留各自父 children 路径', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  mount(b, diskTools([use('a'), use('b'), use('shared', 'a'), use('shared', 'b')]))
  const before = b.items, a = root(b, 'a'), other = root(b, 'b'), aChildren = a.children
  b.apply(result('shared', 'A结果', 'a'))
  assert.notEqual(b.items, before); assert.notEqual(root(b, 'a'), a)
  assert.notEqual(root(b, 'a').children, aChildren)
  assert.equal(root(b, 'b'), other); assert.equal(aChildren[0].status, 'running')
  assert.equal(nested(b, 'b', 'shared').status, 'running')
  b.apply(result('shared', 'B结果', 'b'))
  b.apply(text('A子代理继续', 'a')); b.apply(text('B子代理继续', 'b'))
  assert.equal(nested(b, 'a', 'shared').result, 'A结果')
  assert.equal(nested(b, 'b', 'shared').result, 'B结果')
  assert.equal(root(b, 'a').children.at(-1).text, 'A子代理继续')
  assert.equal(root(b, 'b').children.at(-1).text, 'B子代理继续')
  assert.equal(b.toolIndex.get('a'), root(b, 'a')); assert.equal(b.toolIndex.get('b'), root(b, 'b'))
})

test('跨 session 嵌套同 ID：注册活动父链后不改旧父及旧 children', () => {
  const b = new TimelineBuilder({ sessionId: 'old' })
  b.apply(use('parent', null, 'old')); b.apply(use('shared', 'parent', 'old'))
  b.apply(result('shared', '旧嵌套结果', 'parent', 'old'))
  const old = root(b, 'parent'), child = old.children[0]
  b.apply(marker('current'))
  mount(b, diskTools([use('parent'), use('shared', 'parent')]))
  b.apply(result('shared', '新嵌套结果', 'parent'))
  assert.equal(b.items[0], old); assert.equal(old.children[0], child)
  assert.equal(child.result, '旧嵌套结果')
  const fresh = b.items.at(-1)
  assert.equal(fresh.children[0].result, '新嵌套结果')
  assert.equal(b.toolIndex.get('parent'), fresh)
  b.apply(text('当前父继续', 'parent'))
  assert.equal(b.items.at(-1).children.at(-1).text, '当前父继续')
  assert.equal(old.children.length, 1)
})

test('三层 children 更新浅拷贝完整路径并同步每一级索引，后续父工具/子代理不丢 children', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  mount(b, diskTools([use('outer'), use('middle', 'outer'), use('leaf', 'middle')]))
  const outer = root(b, 'outer'), middle = outer.children[0], leaf = middle.children[0]
  b.apply(result('leaf', '叶结果', 'middle', 'current', { tool_use_result: { full: true } }))
  const after = root(b, 'outer'), afterMiddle = after.children[0]
  assert.notEqual(after, outer); assert.notEqual(afterMiddle, middle)
  assert.equal(leaf.status, 'running'); assert.equal(middle.children[0], leaf)
  assert.equal(b.toolIndex.get('outer'), after); assert.equal(b.toolIndex.get('middle'), afterMiddle)
  assert.equal(b.toolIndex.get('leaf'), afterMiddle.children[0])
  assert.deepEqual(plain(afterMiddle.children[0].resultData), { full: true })
  b.apply(text('中层继续', 'middle')); b.apply(result('middle', '中层结果', 'outer'))
  b.apply(result('outer', '外层结果'))
  const final = root(b, 'outer')
  assert.equal(final.result, '外层结果'); assert.equal(final.children[0].result, '中层结果')
  assert.equal(final.children[0].children[0].result, '叶结果')
  assert.equal(final.children[0].children[1].text, '中层继续')
  for (const tool of [final, final.children[0], final.children[0].children[0]]) assert.equal(b.toolIndex.get(tool.id), tool)
})

test('assistant 同消息多块：精确替换后继续追加文本与新工具到最新父路径', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.apply(use('parent')); b.apply(use('existing', 'parent'))
  b.apply({ ...use('existing', 'parent'), message: { id: 'multi', content: [
    { type: 'tool_use', id: 'existing', name: 'Read', input: { file_path: '/updated' } },
    { type: 'text', text: '不能丢的同消息文本' },
    { type: 'tool_use', id: 'added', name: 'Read', input: {} },
    { type: 'text', text: '末块文本' }
  ] } })
  assert.deepEqual(Array.from(root(b, 'parent').children, item => item.kind), ['tool', 'text', 'tool', 'text'])
  assert.equal(nested(b, 'parent', 'existing').input.file_path, '/updated')
  assert.equal(root(b, 'parent').children[1].text, '不能丢的同消息文本')
  b.apply(result('added', '新工具完成', 'parent'))
  assert.equal(nested(b, 'parent', 'added').result, '新工具完成')
})

test('register 不重置实时 msgId/toolBlocks：JSON 输入、text delta、父链及后续 result 都仍工作', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  stream(b, { type: 'message_start', message: { id: 'stream-mid' } })
  stream(b, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'stream-tool', name: 'Read', input: {} } })
  stream(b, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } })
  stream(b, { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
  stream(b, { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '前' } })
  const blocks = b.toolBlocks, index = b.toolIndex, streamTool = root(b, 'stream-tool')
  mount(b, diskTools([use('history-tool')]))
  assert.equal(b.msgId, 'stream-mid'); assert.equal(b.toolBlocks, blocks); assert.equal(b.toolIndex, index)
  assert.equal(b.toolIndex.get('stream-tool'), streamTool)
  stream(b, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"/offline/file"}' } })
  stream(b, { type: 'content_block_stop', index: 0 })
  stream(b, { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '后' } })
  b.apply(result('stream-tool', '实时完成')); b.apply(result('history-tool', '历史工具实时完成'))
  assert.equal(root(b, 'stream-tool').input.file_path, '/offline/file')
  assert.equal(root(b, 'stream-tool').result, '实时完成')
  assert.equal(root(b, 'history-tool').result, '历史工具实时完成')
  assert.equal(b.items.find(item => item.kind === 'text').text, '前后')
  assert.equal(index.get('stream-tool'), root(b, 'stream-tool'))
})

test('嵌套同 ID 完整 assistant 不清掉根流式工具的 JSON block', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  stream(b, { type: 'message_start', message: { id: 'root-stream' } })
  stream(b, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'shared', name: 'Read', input: {} } })
  stream(b, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"root":true}' } })
  b.apply(use('parent')); b.apply(use('shared', 'parent')); b.apply(use('shared', 'parent', 'current', { nested: true }))
  assert.equal(b.toolBlocks.has(0), true)
  stream(b, { type: 'content_block_stop', index: 0 })
  assert.deepEqual(plain(root(b, 'shared').input), { root: true })
  assert.deepEqual(plain(nested(b, 'parent', 'shared').input), { nested: true })
})

test('未知/歧义父 ID 的结果不猜根或其他分支；已知根父优先', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.apply(use('shared'))
  assert.equal(b.apply(result('shared', '错误父结果', 'missing')), false)
  assert.equal(root(b, 'shared').status, 'running')
  b.apply(use('a')); b.apply(use('b')); b.apply(use('duplicate-parent', 'a')); b.apply(use('duplicate-parent', 'b'))
  assert.equal(b.toolIndex.has('duplicate-parent'), false)
  assert.equal(b.apply(use('leaf', 'duplicate-parent')), false)
  assert.equal(b.items.some(item => item.id === 'leaf'), false)
  b.apply(use('duplicate-parent')); b.apply(use('leaf', 'duplicate-parent'))
  b.apply(result('leaf', '根父结果', 'duplicate-parent'))
  assert.equal(nested(b, 'duplicate-parent', 'leaf').result, '根父结果')
  assert.equal(nested(b, 'a', 'duplicate-parent').children, undefined)
  assert.equal(nested(b, 'b', 'duplicate-parent').children, undefined)
})

test('没有 marker 的明确顶层 session 切换也隔离同 ID，空 session 的首个事件保持已有流工具', () => {
  const b = new TimelineBuilder({ sessionId: 'old' })
  b.apply(use('shared', null, 'old')); const old = root(b, 'shared')
  b.apply(use('shared')); b.apply(result('shared', '新会话结果'))
  assert.equal(b.items.length, 2); assert.equal(b.items[0], old)
  assert.equal(old.status, 'running'); assert.equal(b.items[1].result, '新会话结果')
  const fresh = new TimelineBuilder()
  fresh.apply({ type: 'stream_event', event: { type: 'message_start', message: { id: 'unknown-session' } } })
  fresh.apply({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'early', name: 'Read', input: {} } } })
  fresh.apply(result('early', '首个有 session 的结果'))
  assert.equal(root(fresh, 'early').result, '首个有 session 的结果')
  assert.equal(fresh.toolIndex.get('early'), root(fresh, 'early'))
})

test('中断收尾只改当前会话根工具且同步索引，后续权威 result 保留中断工具 children', () => {
  const b = new TimelineBuilder({ sessionId: 'old' })
  b.apply(use('shared', null, 'old')); const old = root(b, 'shared')
  b.apply(marker('current')); b.apply(use('shared')); b.apply(use('nested', 'shared'))
  b.apply({ type: 'result', subtype: 'error_during_execution', session_id: 'current' })
  const active = b.items.findLast(item => item.kind === 'tool' && item.id === 'shared')
  assert.equal(b.items[0], old); assert.equal(old.status, 'running')
  assert.equal(active.status, 'error'); assert.equal(active.result, '已中断')
  assert.equal(active.children[0].status, 'running')
  assert.equal(b.toolIndex.get('shared'), active)
  b.apply(result('shared', '最终结果'))
  const final = b.items.findLast(item => item.kind === 'tool' && item.id === 'shared')
  assert.equal(final.result, '最终结果'); assert.equal(final.children[0].id, 'nested')
  assert.equal(b.items[0], old)
})

test('注册不追加展示、不改 compact 状态，原生边界仍只结束同一压缩', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  b.beginCompact('manual', 100)
  const before = b.items, compact = before[0], page = diskTools([use('disk')])
  b.registerHistoryTools(page)
  assert.equal(b.items, before); assert.equal(b.items[0], compact)
  assert.equal(compact.phase, 'running'); assert.equal(b.items.length, 1)
  b.items = [...b.items, ...page]
  b.apply({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary', compact_metadata: { trigger: 'manual', pre_tokens: 100, post_tokens: 40 }, session_id: 'current' })
  b.apply(result('disk', '压缩后结果'))
  const all = b.items.filter(item => item.kind === 'compact')
  assert.equal(all.length, 1); assert.equal(all[0].phase, 'done'); assert.equal(all[0].before, 100); assert.equal(all[0].after, 40)
  assert.equal(root(b, 'disk').result, '压缩后结果')
})

test('宽工具索引和深父链均迭代处理，不用递归调用栈或宽数组展开参数', () => {
  const b = new TimelineBuilder({ sessionId: 'current' })
  const wide = Array.from({ length: 20000 }, (_, i) => ({ kind: 'tool', id: `wide-${i}`, name: 'Read', input: {}, status: 'running', ts: i }))
  b.registerHistoryTools(wide)
  assert.equal(b.items.length, 0); assert.equal(b.toolIndex.size, 20000)
  b.items = wide; b.apply(result('wide-19999', '宽树末项'))
  assert.equal(b.items.at(-1).result, '宽树末项'); assert.equal(wide.at(-1).status, 'running')
  const deep = new TimelineBuilder({ sessionId: 'current' }), depth = 12000
  const top = { kind: 'tool', id: 'deep-0', name: 'Read', input: {}, status: 'running', ts: 0 }
  let leaf = top
  for (let i = 1; i < depth; i++) { const child = { kind: 'tool', id: `deep-${i}`, name: 'Read', input: {}, status: 'running', ts: i }; leaf.children = [child]; leaf = child }
  mount(deep, [top])
  deep.apply(result(`deep-${depth - 1}`, '深树结果', `deep-${depth - 2}`))
  let current = deep.items[0]
  for (let i = 0; i < depth; i++) { assert.equal(deep.toolIndex.get(current.id), current); if (i < depth - 1) current = current.children[0] }
  assert.equal(current.result, '深树结果'); assert.equal(leaf.status, 'running')
})
