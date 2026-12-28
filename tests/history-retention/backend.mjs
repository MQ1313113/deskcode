import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as readline from 'node:readline'
import * as path from 'node:path'
import * as timers from 'node:timers/promises'
import * as os from 'node:os'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import vm from 'node:vm'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const ts = require(process.env.DESKCODE_TEST_TYPESCRIPT || 'typescript')
assert.equal(typeof ts.transpileModule, 'function', '需要测试编译器API，可通过 DESKCODE_TEST_TYPESCRIPT 指定')

// 本套验收只读本地 JSONL；禁止任何 socket 和 fetch，不调用 query 或外部模型。
net.Socket.prototype.connect = function () { throw new Error('历史验收禁止网络连接') }
globalThis.fetch = () => { throw new Error('历史验收禁止 fetch') }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-history-'))
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude')
const sdk = await import('@anthropic-ai/claude-agent-sdk')
const source = fs.readFileSync(new URL('../../src/main/compactHistory.ts', import.meta.url), 'utf8')
const module = { exports: {} }
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
vm.runInNewContext(code, { module, exports: module.exports, process, console, require(name) {
  return ({ 'node:fs': fs, 'node:fs/promises': fsp, 'node:readline': readline, 'node:path': path, 'node:timers/promises': timers, 'node:os': os, './claude': { loadShellEnv: async () => ({}) } })[name] ?? (() => { throw Error(name) })()
} })
const { restoreCompactRows, expandCompactHistory } = module.exports
const plain = (x) => JSON.parse(JSON.stringify(x))
const sid = randomUUID(), cwd = path.join(root, 'project')
fs.mkdirSync(cwd)
const u = (id, parent, text, extras = {}) => ({ type: 'user', uuid: id, parentUuid: parent, sessionId: sid, timestamp: new Date().toISOString(), cwd, version: '2.1.332', message: { role: 'user', content: text }, ...extras })
const a = (id, parent, text, extras = {}) => ({ ...u(id, parent, text), type: 'assistant', message: { id: 'msg_' + id, role: 'assistant', model: 'test-local', content: [{ type: 'text', text }] }, ...extras })
const b = (id, parent, logical) => ({ type: 'system', subtype: 'compact_boundary', uuid: id, parentUuid: parent, logicalParentUuid: logical, sessionId: sid, cwd, timestamp: new Date().toISOString(), compactMetadata: { trigger: 'auto', preTokens: 150000 } })
const ids = Array.from({ length: 12 }, () => randomUUID())
const raw = [u(ids[0], null, '早期用户原文'), a(ids[1], ids[0], '早期助手原文'), b(ids[2], null, ids[1]),
  u(ids[3], ids[2], '内部摘要一', { isCompactSummary: true }), u(ids[4], ids[3], '中段问题'), a(ids[5], ids[4], '中段回答'),
  b(ids[6], null, ids[5]), u(ids[7], ids[6], '内部摘要二', { isCompactSummary: true }), u(ids[8], ids[7], '最新问题'), a(ids[9], ids[8], '最新回答')]
const map = new Map(raw.map((row) => [row.uuid, row]))
const sdkRow = (row) => ({ type: row.type, uuid: row.uuid, session_id: sid, message: row.message, timestamp: row.timestamp, ...(row.isCompactSummary ? { isCompactSummary: true } : {}) })
const tail = raw.slice(6).map(sdkRow)
const has = (rows, text) => JSON.stringify(rows).includes(text)
after(() => fs.rmSync(root, { recursive: true, force: true }))

test('两次压缩后恢复早期和中段原文，不显示内部摘要', () => {
  const result = restoreCompactRows(sid, tail, map)
  for (const text of ['早期用户原文', '早期助手原文', '中段问题', '中段回答', '最新问题', '最新回答']) assert.ok(has(result, text), text)
  assert.ok(!has(result, '内部摘要'))
  assert.equal(result.filter((r) => r.subtype === 'compact_boundary').length, 2)
  assert.equal(new Set(result.map((r) => r.uuid)).size, result.length)
})
test('不依赖SDK摘要标记也能从真实边界恢复', () => {
  const result = restoreCompactRows(sid, tail.filter((r) => !r.isCompactSummary), map)
  assert.ok(has(result, '早期用户原文'))
})
test('SDK首个system不是压缩边界时仍定位正确边界', () => {
  const result = restoreCompactRows(sid, [{ type: 'system', uuid: randomUUID(), session_id: sid }, ...tail], map)
  assert.ok(has(result, '早期用户原文'))
})
test('SDK不返回system时从当前分支UUID定位压缩边界', () => {
  const result = restoreCompactRows(sid, tail.filter((r) => r.type !== 'system'), map)
  assert.ok(has(result, '早期用户原文'))
})
test('撤回的旁支和子代理不混入展示', () => {
  const branch = u(randomUUID(), ids[0], '不应出现的撤回分支')
  const side = a(randomUUID(), ids[1], '不应出现的子代理', { isSidechain: true })
  const result = restoreCompactRows(sid, tail, new Map([...map, [branch.uuid, branch], [side.uuid, side]]))
  assert.ok(!has(result, '不应出现'))
})
test('历史链缺口明确提示，不虚构缺失原文', () => {
  const broken = new Map(map); broken.delete(ids[1])
  const result = restoreCompactRows(sid, tail, broken)
  assert.ok(result.some((r) => r.type === 'deskcode_history_warning'))
  assert.ok(has(result, '最新回答'))
})
test('循环父链终止并提示', () => {
  const cyclic = new Map(map); cyclic.set(ids[0], { ...raw[0], parentUuid: ids[1] })
  assert.ok(restoreCompactRows(sid, tail, cyclic).some((r) => r.type === 'deskcode_history_warning'))
})
test('边界logicalParentUuid显式null不回退错误parentUuid', () => {
  const changed = new Map(map); changed.set(ids[6], { ...raw[6], logicalParentUuid: null, parentUuid: ids[1] })
  const result = restoreCompactRows(sid, tail, changed)
  assert.ok(!has(result, '早期用户原文'))
  assert.ok(result.some((r) => r.type === 'deskcode_history_warning'))
})
test('没有压缩的正常历史不变', () => {
  assert.deepEqual(plain(restoreCompactRows(sid, raw.slice(0, 2).map(sdkRow), map)), plain(raw.slice(0, 2).map(sdkRow)))
})
test('真实锁定SDK读取磁盘夹具，恢复压缩前对话且不调用模型', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, sid + '.jsonl'), raw.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const rows = await sdk.getSessionMessages(sid, { dir: cwd, includeSystemMessages: true })
  assert.ok(rows.length > 0)
  assert.ok(!has(rows, '早期用户原文'), '夹具必须证明SDK读取的是压缩后上下文')
  const restored = await expandCompactHistory(sid, rows, cwd)
  assert.ok(has(restored, '早期用户原文'))
  assert.ok(has(restored, '最新回答'))
  assert.ok(!restored.some((r) => r.type === 'deskcode_history_warning'))
})
test('长日志超过64MB仍恢复，不再静默跳过', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  const file = path.join(dir, sid + '.jsonl')
  const fd = fs.openSync(file, 'w')
  try {
    fs.writeSync(fd, raw.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const filler = JSON.stringify({ type: 'progress', sessionId: sid, padding: 'x'.repeat(1024 * 1024) }) + '\n'
    for (let i = 0; i < 65; i++) fs.writeSync(fd, filler)
  } finally { fs.closeSync(fd) }
  assert.ok(fs.statSync(file).size > 64 * 1024 * 1024)
  const restored = await expandCompactHistory(sid, tail, cwd)
  assert.ok(has(restored, '早期用户原文'))
})
test('日志最后未写完的行不丢失已有可读原文', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  fs.writeFileSync(path.join(dir, sid + '.jsonl'), raw.map((r) => JSON.stringify(r)).join('\n') + '\n{"type":')
  assert.ok(has(await expandCompactHistory(sid, tail, cwd), '早期用户原文'))
})
test('中间损坏行提示不完整', async () => {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  fs.writeFileSync(path.join(dir, sid + '.jsonl'), raw.map((r) => JSON.stringify(r)).join('\n') + '\nBROKEN\n{}\n')
  assert.ok((await expandCompactHistory(sid, tail, cwd)).some((r) => r.type === 'deskcode_history_warning'))
})
test('非法会话编号不读取任何磁盘路径', async () => {
  assert.deepEqual(plain(await expandCompactHistory('../other', tail, cwd)), plain(tail))
})
