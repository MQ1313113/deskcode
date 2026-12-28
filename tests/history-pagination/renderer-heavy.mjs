// node --test tests/history-pagination/renderer-heavy.mjs
// 执行真实Markdown组件源码；仅替换浏览器/React宿主与diff调用以验证预算分支，不访问模型或网络。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const file = resolve(root, 'src/renderer/src/components/Markdown.tsx')
const bundle = await rolldown({ input: file, platform: 'node', external: () => true, transform: { jsx: { runtime: 'automatic' } }, plugins: [{ name: 'cache-probe', transform(code, id) { if (id === file) return code + '\nexport const __budgetTest = { diffCache, cacheChars: () => diffCacheChars };\n' } }] })
let code
try { code = (await bundle.generate({ format: 'cjs' })).output.find(x => x.type === 'chunk').code } finally { await bundle.close() }
function fixture() {
  const calls = [], jsx = (type, props, key) => ({ type, props, key })
  const React = { createContext: value => ({ value }), memo: fn => fn, useContext: ctx => ctx.value, useEffect() {}, useMemo: fn => fn(), useRef: current => ({ current }), useState: initial => [initial, () => {}] }
  const dependencies = {
    react: React, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    'react-markdown': { default: 'ReactMarkdown', defaultUrlTransform: u => u }, 'remark-gfm': { default: 'remarkGfm' }, 'rehype-highlight': { default: 'highlight' },
    diff: { diffLines: (oldText, newText, options) => { calls.push({ oldText, newText, options }); return [{ value: oldText, removed: true }, { value: newText, added: true }] } },
    'lucide-react': {}, '@shared/files': {}, '../api': {}, '../utils': {}
  }
  const module = { exports: {} }
  vm.runInNewContext(code, { module, exports: module.exports, require(id) { assert.ok(id in dependencies, '隔离依赖：' + id); return dependencies[id] } })
  return { ...module.exports, calls }
}
function walk(node) { return Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' ? [node, ...walk(node.props?.children)] : [] }

test('长单条代码默认完整原文，不进入Markdown或语法高亮，短屏外代码也延迟', () => {
  const f = fixture(), text = '```js\n' + 'const keepAll = 1;\n'.repeat(6000) + '// tail\n```'
  const long = f.Markdown({ text })
  assert.equal(long.props['data-render-mode'], 'raw')
  assert.equal(walk(long).find(x => x.props?.className === 'md-raw').props.children, text)
  assert.ok(!walk(long).some(x => x.type === 'ReactMarkdown'))
  f.RenderBudget.value = false
  const short = f.Markdown({ text: '```js\nconst oldTurn = 1;\n```' })
  assert.equal(short.props['data-render-mode'], 'raw')
  assert.ok(!walk(short).some(x => x.type === 'ReactMarkdown'))
})

test('长Edit统计与DiffView首屏不调用diff算法，前后原文不裁剪；Write行数仍精确', () => {
  const f = fixture(), oldText = 'before\n'.repeat(8000) + 'OLD-TAIL', newText = 'after\n'.repeat(8000) + 'NEW-TAIL'
  assert.equal(f.diffStat(oldText, newText).deferred, true)
  const tree = f.DiffView({ oldText, newText })
  assert.equal(f.calls.length, 0)
  assert.deepEqual(walk(tree).filter(x => x.type === 'pre').map(x => x.props.children), [oldText, newText])
  assert.equal(f.diffStat('', newText).add, 8001)
  assert.equal(f.calls.length, 0)
})

test('小diff算法始终带8ms及1500编辑预算，缓存命中复用且条数≤64/源字符≤512000', () => {
  const f = fixture()
  f.diffStat('old\n', 'new\n'); f.diffStat('old\n', 'new\n')
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].options.timeout, 8); assert.equal(f.calls[0].options.maxEditLength, 1500)
  for (let i = 0; i < 100; i++) f.diffStat(`old-${i}`, `new-${i}`)
  assert.ok(f.__budgetTest.diffCache.size <= 64)
  for (let i = 0; i < 100; i++) f.diffStat('a'.repeat(14000) + i, 'b'.repeat(14000) + i)
  assert.ok(f.__budgetTest.diffCache.size <= 64)
  assert.ok(f.__budgetTest.cacheChars() <= 512000)
})
