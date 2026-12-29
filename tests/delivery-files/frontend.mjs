// node tests/delivery-files/frontend.mjs：真实 TS/TSX 源码离线测试，不启动 Electron 或模型。
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { test } from 'node:test'
import { rolldown } from 'rolldown'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const cwd = '/workspace/task'
const home = '/home/test'
const PUBLISH = 'mcp__deskcode__publish_files'
const SHOW = 'mcp__deskcode__show_file'
const plain = (value) => JSON.parse(JSON.stringify(value))
let hookValues = []
let state = { app: { home }, outputs: {}, activeId: 'task', allFilesTask: 'task', jump: null }
const useStore = (selector) => selector(state)
useStore.setState = (patch) => { state = { ...state, ...patch } }
const React = {
  memo: (component) => component,
  useMemo: (callback) => callback(),
  useEffect: () => {},
  useState: (initial) => [hookValues.length ? hookValues.shift() : typeof initial === 'function' ? initial() : initial, () => {}]
}
const jsx = (type, props, key) => ({ type, props, key })
const jsxRuntime = { jsx, jsxs: jsx, Fragment: 'fragment' }
const icons = new Proxy({}, { get: (_, name) => `icon:${String(name)}` })

async function load(relative, dependencies = {}) {
  const file = resolve(repo, relative)
  // 工程安装的是TypeScript 7（不再提供transpileModule），使用既有测试同款Rolldown。
  const bundle = await rolldown({ input: file, platform: 'node', external: () => true, transform: { jsx: { runtime: 'automatic' } } })
  let code
  try { code = (await bundle.generate({ format: 'cjs' })).output.find((entry) => entry.type === 'chunk').code }
  finally { await bundle.close() }
  const module = { exports: {} }
  const context = vm.createContext({
    module, exports: module.exports, console,
    require: (name) => {
      if (name in dependencies) return dependencies[name]
      if (name === 'react') return React
      if (name === 'react/jsx-runtime') return jsxRuntime
      if (name === 'lucide-react') return icons
      throw new Error(`未隔离的依赖：${relative} -> ${name}`)
    }
  })
  vm.runInContext(code, context, { filename: file })
  return module.exports
}
const sharedFiles = await load('src/shared/files.ts')
const utils = await load('src/renderer/src/utils.ts')
const files = await load('src/renderer/src/components/Files.tsx', {
  '@shared/files': sharedFiles,
  '../api': { api: { files: { stat: () => { throw new Error('不应访问真实文件 API') } } } },
  '../store': { useStore }, '../utils': utils, '../fileActions': { revealLabel: () => '在文件管理器中显示' }, './ui': {}
})
const toolExpansion = await load('src/renderer/src/tool-expansion.ts')
const timeline = await load('src/renderer/src/components/Timeline.tsx', {
  // 此套件验收交付而非视口：显式令工具可见，保留原工具正文/输出块断言。
  '@shared/files': sharedFiles, './Markdown': { useNearViewport: () => ({ ref: { current: null }, near: true }), RenderBudget: { Provider: 'RenderBudget' } }, './ui': {}, './Files': files,
  './Services': {}, '../store': { useStore }, '../utils': utils, '../tool-expansion': toolExpansion,
  './SessionControls': {}, './ContextControl': {}, '../styles/task.css': {}
})
const { TimelineBuilder } = await load('src/shared/timeline.ts', {
  './attachments': { extractAttachments: (text) => ({ text, files: [] }) },
  './context': { riskDetails: () => null }
})

const user = (id = 'turn-1', timestamp = 100) => ({ kind: 'user', id, text: '任务', images: [], ts: timestamp })
const tool = (id, name, input, status = 'done', extra = {}) => ({ kind: 'tool', id, name, input, status, ts: 120, ...extra })
const publish = (id, paths, status = 'done', extra = {}) => tool(id, PUBLISH, { paths }, status, extra)
const output = (path, src = 'deliver', extra = {}) => ({ path, src, ts: 130, turnId: 'turn-1', ...extra })
const segments = (items, outputs) => plain(files.segmentFiles(items, cwd, home, outputs))
const finalFiles = (items, outputs) => plain(files.allTaskFiles(items, cwd, home, outputs, true))
const allFiles = (items, outputs) => plain(files.allTaskFiles(items, cwd, home, outputs, false))
const full = (p) => sharedFiles.resolveIn(cwd, p, home)
const segmentPaths = (items, outputs) => segments(items, outputs).flatMap((s) => s.paths)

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

// 截图场景：三个成品与四十个散列过程 txt 一起被扫描到。
test('三个明确交付文件不混入40个散列txt、源码、过程预览；全部文件仍保留', () => {
  const names = ['交付/截图.png', '交付/说明.md', '交付/结果.zip']
  const scraps = Array.from({ length: 40 }, (_, i) => `tmp/${i.toString(16).padStart(32, '0')}.txt`)
  const items = [user(), tool('write', 'Write', { file_path: 'src/main.ts' }), tool('preview', SHOW, { path: '过程预览.pdf' }), publish('final', names)]
  const outputs = [...scraps.map((p) => output(p, 'scan')), output('过程预览.pdf', 'show'), output('src/main.ts', 'write'), ...names.map((p) => output(p, 'deliver', { toolUseId: 'final' }))]
  assert.deepEqual(segmentPaths(items, outputs), names.map(full))
  assert.deepEqual(finalFiles(items, outputs), names.map(full))
  const all = allFiles(items, outputs)
  assert.equal(all.length, 45)
  for (const p of [...names, ...scraps, 'src/main.ts', '过程预览.pdf']) assert.ok(all.includes(full(p)), p)
})

test('历史没有明确声明：show/scan/write和拦截预览均不得成为交付', () => {
  const items = [user(), tool('show', SHOW, { path: '结果.pdf' }), tool('write', 'Write', { file_path: '报告.md' }), tool('open', 'Bash', { command: 'open 过程.png' }, 'error', { result: sharedFiles.PREVIEW_MARK })]
  const outputs = [output('结果.pdf', 'show'), output('报告.md', 'write'), output('过程.png', 'show'), output('扫描.txt', 'scan')]
  assert.deepEqual(segments(items, outputs), [])
  assert.deepEqual(finalFiles(items, outputs), [])
  assert.equal(allFiles(items, outputs).length, 4)
  assert.equal(files.isIntercepted(items.at(-1)), true)
  assert.equal(timeline.targetOf(items[1], cwd), '结果.pdf')
})

test('明确交付允许bin、源码和任意扩展名，并解析相对/家目录/file URL', () => {
  const names = ['data.bin', 'src/main.ts', '结果.unknown', '../其他/包', '~/报告.md', 'file:///workspace/task/%E5%9B%BE.png']
  const items = [user(), publish('bin', names)]
  assert.deepEqual(segmentPaths(items), names.map(full))
  assert.deepEqual(finalFiles(items), names.map(full))
})

test('同轮多次成功清单整体替换，不合并；替换掉的文件仍留全部文件', () => {
  const items = [user(), publish('first', ['旧.zip', '旧.pdf']), publish('last', ['最新.bin'])]
  assert.deepEqual(segmentPaths(items), [full('最新.bin')])
  assert.deepEqual(finalFiles(items), [full('最新.bin')])
  assert.deepEqual(allFiles(items), ['旧.zip', '旧.pdf', '最新.bin'].map(full))
})

test('失败、运行中、isError和非法参数不会覆盖前次成功清单', () => {
  const items = [user(), publish('ok', ['报告.md']), publish('bad', ['失败.zip'], 'error'), publish('busy', ['未完成.zip'], 'running'), publish('is-error', ['未成功.bin'], 'done', { resultData: { isError: true } }), publish('invalid', ['报告.md', 3]), tool('missing', PUBLISH, {})]
  const outputs = [output('失败.zip', 'deliver', { toolUseId: 'bad', ts: 999 })]
  assert.deepEqual(segmentPaths(items, outputs), [full('报告.md')])
  assert.deepEqual(finalFiles(items, outputs), [full('报告.md')])
})

test('成功空清单明确清空；后续失败不恢复旧文件，全部中保留旧成功清单', () => {
  const items = [user(), publish('old', ['旧.zip']), publish('empty', []), publish('error', ['坏.zip'], 'error')]
  const stale = [output('旧.zip', 'deliver', { toolUseId: 'old' })]
  assert.deepEqual(segments(items, stale), [])
  assert.deepEqual(finalFiles(items, stale), [])
  assert.deepEqual(allFiles(items, stale), [full('旧.zip')])
})

test('持久化空path标记识别清空，不显示空路径或时间猜测', () => {
  const items = [user()]
  const outputs = [output('旧.zip', 'deliver', { ts: 110 }), output('', 'deliver', { ts: 200 })]
  assert.deepEqual(segments(items, outputs), [])
  assert.deepEqual(finalFiles(items, outputs), [])
  assert.deepEqual(allFiles(items, outputs), [full('旧.zip')])
  assert.deepEqual(finalFiles([], [output('', 'deliver')]), [])
})

test('跨轮保留每轮最终清单，同轮空清单不会清除别轮', () => {
  const items = [user('turn-1', 100), publish('p1', ['一.bin']), user('turn-2', 200), publish('p2', ['二.bin']), user('turn-3', 300), publish('p3-old', ['三旧.bin']), publish('p3', [])]
  const outputs = [output('一.bin', 'deliver', { toolUseId: 'p1' }), output('二.bin', 'deliver', { turnId: 'turn-2', toolUseId: 'p2' }), output('', 'deliver', { turnId: 'turn-3', toolUseId: 'p3' })]
  assert.deepEqual(segments(items, outputs), [{ start: 0, end: 1, paths: [full('一.bin')] }, { start: 2, end: 3, paths: [full('二.bin')] }])
  assert.deepEqual(finalFiles(items, outputs), ['一.bin', '二.bin'].map(full))
  assert.ok(allFiles(items, outputs).includes(full('三旧.bin')))
})

test('Windows大小写、重复分隔符、../和跨轮重复路径去重', () => {
  const winCwd = 'C:\\work\\task'
  const names = ['out\\结果.BIN', 'C:/work/task/out/结果.bin', 'c:\\WORK\\task\\out\\tmp\\..\\结果.bin', 'out\\\\结果.BIN']
  const items = [user(), publish('p1', names), user('turn-2'), publish('p2', ['C:/WORK/task/out/结果.bin'])]
  const segs = plain(files.segmentFiles(items, winCwd, 'C:\\Users\\test', undefined))
  assert.equal(segs.length, 2)
  assert.deepEqual(segs[0].paths, ['C:\\work\\task\\out\\结果.BIN'])
  assert.equal(plain(files.allTaskFiles(items, winCwd, '', undefined, true)).length, 1)
  assert.equal(plain(files.allTaskFiles(items, winCwd, '', undefined, false)).length, 1)
})

test('子代理publish不得声明父轮交付，子代理文件仍保留全部', () => {
  const children = [publish('child', ['子代理.bin']), tool('child-write', 'Write', { file_path: '子代理源码.ts' })]
  const items = [user(), tool('agent', 'Agent', {}, 'done', { children })]
  const outputs = [output('子代理.bin', 'deliver', { toolUseId: 'child' })]
  assert.deepEqual(segments(items, outputs), [])
  assert.deepEqual(finalFiles(items, outputs), [])
  assert.deepEqual(allFiles(items, outputs), ['子代理.bin', '子代理源码.ts'].map(full))
  const declared = [...items, publish('parent', ['父代理.bin'])]
  assert.deepEqual(segmentPaths(declared, outputs), [full('父代理.bin')])
})

test('持久化toolUseId定位优先于turnId与时间，不串到另一轮', () => {
  const items = [user('历史用户一', 100), publish('known', ['工具清单.bin']), user('历史用户二', 200)]
  const outputs = [output('持久化清单.bin', 'deliver', { toolUseId: 'known', turnId: '历史用户二', ts: 999999 })]
  // 时间线优先当前段工具清单，默认文件页优先持久化最终版本。
  assert.deepEqual(segments(items, outputs), [{ start: 0, end: 1, paths: [full('工具清单.bin')] }])
  assert.deepEqual(finalFiles(items, outputs), [full('持久化清单.bin')])
})

test('最新成功声明已到而outputs仍为旧清单时，底部与默认文件页都不能回滚旧交付', () => {
  const items = [user('turn'), publish('old', ['旧成品.bin']), publish('new', ['新成品.bin'])]
  const outputs = [output('旧成品.bin', 'deliver', { turnId: 'turn', toolUseId: 'old', ts: 999999 })]
  assert.deepEqual(segmentPaths(items, outputs), [full('新成品.bin')])
  assert.deepEqual(finalFiles(items, outputs), [full('新成品.bin')])
  assert.ok(allFiles(items, outputs).includes(full('旧成品.bin')))
})

test('无工具时按user.id匹配turnId恢复；未知toolUseId允许turnId匹配回退', () => {
  const items = [user('old-user', 100), user('live-user', 200)]
  const outputs = [output('历史.bin', 'deliver', { turnId: 'old-user', ts: 999999 }), output('实时.ts', 'deliver', { turnId: 'live-user', toolUseId: 'not-loaded', ts: 1 })]
  assert.deepEqual(segments(items, outputs), [{ start: 0, end: 0, paths: [full('历史.bin')] }, { start: 1, end: 1, paths: [full('实时.ts')] }])
  assert.deepEqual(finalFiles(items, outputs), ['历史.bin', '实时.ts'].map(full))
})

test('身份不匹配或无身份不猜时间，仍可用最后成功工具清单', () => {
  const items = [user('actual', 100), publish('actual-tool', ['真实.bin'])]
  const outputs = [output('错误轮.bin', 'deliver', { turnId: 'other', ts: 101 }), output('未知身份.bin', 'deliver', { turnId: undefined, toolUseId: 'other-tool', ts: 102 }), output('无身份.bin', 'deliver', { turnId: undefined, ts: 103 })]
  assert.deepEqual(segmentPaths(items, outputs), [full('真实.bin')])
  assert.deepEqual(finalFiles(items, outputs), [full('真实.bin')])
  assert.equal(allFiles(items, outputs).length, 4)
  assert.deepEqual(segments([user('actual')], outputs), [])
})

test('默认文件页仅最新同turnId记录，按完整toolUseId群组替换，不丢同清单条目', () => {
  const items = [user()]
  const outputs = [output('旧一.bin', 'deliver', { toolUseId: 'old', ts: 120 }), output('旧二.bin', 'deliver', { toolUseId: 'old', ts: 120 }), output('新一.bin', 'deliver', { toolUseId: 'new', ts: 150 }), output('新二.ts', 'deliver', { toolUseId: 'new', ts: 150 })]
  assert.deepEqual(finalFiles(items, outputs), ['新一.bin', '新二.ts'].map(full))
  assert.deepEqual(segmentPaths(items, outputs), ['新一.bin', '新二.ts'].map(full))
  assert.equal(allFiles(items, outputs).length, 4)
})

test('实际TimelineBuilder历史和live都有tool.id，持久化身份可定位正确段', () => {
  for (const history of [true, false]) {
    const builder = new TimelineBuilder({ history })
    if (history) builder.apply({ type: 'user', uuid: 'history-user', timestamp: '2026-01-01T00:00:00Z', message: { content: '任务' } })
    else builder.addUser('任务', [], [], 100)
    builder.apply({ type: 'assistant', message: { id: 'assistant', content: [{ type: 'tool_use', id: 'sdk-tool', name: PUBLISH, input: { paths: ['sdk.bin'] } }] } })
    builder.apply({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'sdk-tool', content: '成功' }] } })
    builder.addUser('下一轮', [], [], 200)
    const outputs = [output('sdk.bin', 'deliver', { toolUseId: 'sdk-tool', turnId: '不存在的持久化user-id', ts: 99999999 })]
    assert.equal(builder.items[1].id, 'sdk-tool')
    assert.deepEqual(segments(builder.items, outputs), [{ start: 0, end: 1, paths: [full('sdk.bin')] }])
    assert.deepEqual(finalFiles(builder.items, outputs), [full('sdk.bin')])
  }
})

test('全部文件包含Write/Edit/MultiEdit/NotebookEdit/show/publish/scan', () => {
  const items = [user(), tool('w', 'Write', { file_path: 'a.ts' }), tool('e', 'Edit', { file_path: 'b.ts' }), tool('m', 'MultiEdit', { file_path: 'c.ts' }), tool('n', 'NotebookEdit', { notebook_path: 'd.ipynb' }), tool('s', SHOW, { path: 'e.pdf' }), publish('p', ['f.bin'])]
  const outputs = [output('g.txt', 'scan'), output('h.png', 'show'), output('i.json', 'write')]
  assert.deepEqual(allFiles(items, outputs), ['a.ts', 'b.ts', 'c.ts', 'd.ipynb', 'e.pdf', 'f.bin', 'g.txt', 'h.png', 'i.json'].map(full))
  assert.deepEqual(finalFiles(items, outputs), [full('f.bin')])
})

test('交付区标题和+更多保留最终筛选，图片交付也有标题', () => {
  const stats = Array.from({ length: 10 }, (_, i) => ({ path: full(`${i}.bin`), name: `${i}.bin`, kind: 'other', exists: true, isDir: false }))
  hookValues = [stats]
  state = { ...state, allFilesTask: 'task' }
  const tree = files.OutputsBlock({ paths: stats.map((s) => s.path), taskId: 'task', cwd })
  assert.match(textOf(tree), /交付文件/)
  const more = walk(tree).find((node) => node.props?.className === 'fchip more')
  assert.ok(more)
  more.props.onClick()
  assert.equal(state.allFilesTask, null)
  assert.equal(state.rightOpen, true)
  assert.equal(state.rightTab, 'files')
  hookValues = [[{ ...stats[0], kind: 'image' }]]
  assert.match(textOf(files.OutputsBlock({ paths: [stats[0].path], taskId: 'task', cwd })), /交付文件/)
})

test('右侧默认交付按钮和空态指导查看全部文件，不以扩展名推断输出', () => {
  hookValues = [[]]
  state = { ...state, outputs: {} }
  const tree = files.FilesTab({ taskId: 'task', items: [user()], cwd, showAll: false, onCount() {} })
  const text = textOf(tree)
  assert.match(text, /交付文件/)
  assert.match(text, /过程预览、扫描结果和源码不会自动列为交付/)
  assert.match(text, /全部文件/)
})

test('Timeline工具中文verb、文件数量和空清单展示友好，show预览保持原行为', () => {
  assert.equal(timeline.targetOf(publish('p', ['a.bin', 'b.ts']), cwd), '2 个文件')
  assert.equal(timeline.targetOf(publish('p', []), cwd), '本轮无交付文件')
  assert.equal(timeline.targetOf(tool('s', SHOW, { path: '/workspace/task/图.png', title: '图片预览' }), cwd), '图片预览')
  hookValues = []
  const card = timeline.ToolCard({ t: publish('p', ['a.bin']), cwd })
  assert.match(textOf(card), /交付文件/)
  const showCard = timeline.ToolCard({ t: tool('s', SHOW, { path: '预览.png' }), cwd })
  assert.match(textOf(showCard), /展示文件/)
  const intercepted = timeline.ToolCard({ t: tool('open', 'Bash', { command: 'open a.png' }, 'error', { result: sharedFiles.PREVIEW_MARK }), cwd })
  assert.match(textOf(intercepted), /在应用内预览/)
})

test('筛选切换或清单替换后，旧stat缓存中的过程/旧交付不会短暂混入', () => {
  const stats = ['过程.txt', '旧.zip', '最终.bin'].map((name) => ({ path: full(name), name, kind: 'other', exists: true, isDir: false, mtime: 1 }))
  hookValues = [stats]
  const block = files.OutputsBlock({ paths: [full('最终.bin')], taskId: 'task', cwd })
  const chips = walk(block).filter((node) => node.type === files.FileChip)
  assert.deepEqual(chips.map((node) => node.props.st.name), ['最终.bin'])
  hookValues = [stats]
  assert.equal(files.OutputsBlock({ paths: [], taskId: 'task', cwd }), null)
  hookValues = [stats]
  state = { ...state, outputs: {} }
  const tab = files.FilesTab({ taskId: 'task', items: [user(), publish('final', ['最终.bin'])], cwd, showAll: false, onCount() {} })
  const names = walk(tab).filter((node) => node.props?.className === 'frow-name')
  assert.deepEqual(names.map(textOf), ['最终.bin'])
  assert.doesNotMatch(textOf(tab), /过程\.txt|旧\.zip/)
})

test('展开publish工具显示友好路径清单/明确无交付，原show_file仍渲染预览组件', () => {
  hookValues = [{ key: undefined, open: true }]
  const card = timeline.ToolCard({ t: publish('p', ['报告.md', '数据.bin']), cwd })
  const body = walk(card).find((node) => typeof node.type === 'function' && node.type.name === 'Body')
  assert.ok(body)
  const detail = body.type(body.props)
  assert.match(textOf(detail), /报告\.md数据\.bin/)
  assert.equal(walk(detail).filter((node) => node.type === 'li').length, 2)
  hookValues = [{ key: undefined, open: true }]
  const empty = timeline.ToolCard({ t: publish('p', []), cwd })
  const emptyBody = walk(empty).find((node) => typeof node.type === 'function' && node.type.name === 'Body')
  assert.match(textOf(emptyBody.type(emptyBody.props)), /本轮明确无交付文件/)
  hookValues = [{ key: undefined, open: true }]
  const shown = timeline.ToolCard({ t: tool('show', SHOW, { path: '预览.png' }), cwd })
  const showBody = walk(shown).find((node) => typeof node.type === 'function' && node.type.name === 'Body')
  const preview = showBody.type(showBody.props)
  assert.equal(preview.type.name, 'ShownFile')
  assert.equal(preview.props.path, '预览.png')
})
