#!/usr/bin/env node
// 只运行真实本地模块 + loader stub；不导入 Electron、engine、SDK，不调用模型/官方 API。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(join(repo, 'package.json'))
let ts
for (const candidate of [process.env.DESKCODE_TEST_TYPESCRIPT, 'typescript', resolve(dirname(process.execPath), '../lib/node_modules/typescript')].filter(Boolean)) {
  try { const compiler = requireRepo(candidate); if (typeof compiler.transpileModule === 'function') { ts = compiler; break } } catch {}
}
assert.ok(ts, '需要已安装的 TypeScript compiler API；测试绝不下载依赖。')
function moduleFrom(relative, imports = {}) {
  const filename = join(repo, relative), module = { exports: {} }
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, reportDiagnostics: true
  })
  assert.equal(result.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length ?? 0, 0)
  vm.runInNewContext(result.outputText, {
    module, exports: module.exports, Buffer, setImmediate, Date, process: { platform: process.platform },
    require(name) { assert.ok(Object.hasOwn(imports, name), `禁止未授权导入：${name}`); return imports[name] }
  }, { filename, timeout: 5000 })
  return module.exports
}
const files = moduleFrom('src/shared/files.ts')
const attachments = moduleFrom('src/shared/attachments.ts', { './files': files })
const history = moduleFrom('src/shared/history.ts')
const { HistoryPageService } = moduleFrom('src/main/historyPages.ts', {
  'node:crypto': crypto, '@shared/attachments': attachments, '@shared/history': history
})
const plain = value => JSON.parse(JSON.stringify(value))
const user = n => ({ type: 'user', uuid: `u-${n}`, session_id: 'task', timestamp: '2020-01-01T00:00:00Z', message: { content: `用户 ${n}` } })
const answer = n => ({ type: 'assistant', uuid: `a-${n}`, message: { content: [{ type: 'text', text: `回答 ${n}` }] } })
const turns = count => Array.from({ length: count }, (_, n) => [user(n), answer(n)]).flat()
const ids = page => Array.from(page.messages, row => row.uuid).filter(Boolean)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('默认一页30完整轮次，连续分页无遗漏重复且不是全量IPC', async () => {
  const rows = turns(95), service = new HistoryPageService(async () => rows, () => 'original')
  let page = await service.load('task'), pages = [page]
  assert.equal(page.messages.length, 60)
  assert.equal(page.start, 130); assert.equal(page.end, 190); assert.equal(page.total, 190)
  assert.equal(page.users.length, 95)
  while (page.before) { page = await service.load('task', { before: page.before }); pages.unshift(page) }
  assert.equal(pages.length, 4)
  assert.deepEqual(pages.flatMap(ids), rows.map(row => row.uuid))
  assert.equal(new Set(pages.map(page => page.revision)).size, 1)
})

test('并发首屏读取Promise去重，首次构建逐批让出事件循环', async t => {
  let calls = 0, heartbeat = 0, running = true
  const beat = () => { if (running) { heartbeat++; setImmediate(beat) } }; setImmediate(beat)
  const rows = turns(6000)
  const service = new HistoryPageService(async () => { calls++; await sleep(2); return rows }, () => 'original')
  const start = performance.now()
  const pages = await Promise.all(Array.from({ length: 8 }, () => service.load('task')))
  running = false
  assert.equal(calls, 1); assert.equal(new Set(pages.map(page => page.revision)).size, 1)
  assert.ok(heartbeat > 100, `构建历史时应持续让出事件循环：${heartbeat}`)
  assert.equal(pages[0].messages.length, 60)
  t.diagnostic(`12000条消息索引、8个并发首屏：${(performance.now() - start).toFixed(1)}ms；heartbeat=${heartbeat}；每页60条。`)
})

test('实时追加和refresh不会移动旧游标，短TTL后首屏恢复新内容', async () => {
  let calls = 0, rows = turns(80)
  const service = new HistoryPageService(async () => { calls++; return rows }, () => 'original', { ttlMs: 10 })
  const first = await service.load('task')
  rows = [...rows, user(80), answer(80)]
  const fresh = await service.load('task', { refresh: true })
  assert.notEqual(fresh.revision, first.revision); assert.equal(fresh.total, 162)
  const older = await service.load('task', { before: first.before })
  assert.equal(older.revision, first.revision); assert.equal(older.total, 160); assert.equal(older.end, first.start)
  rows = [...rows, user(81), answer(81)]
  await sleep(15)
  const ttl = await service.load('task')
  assert.equal(ttl.total, 164); assert.equal(calls, 3)
})

test('target仅返回目标所在页，id/assistant块/tool id/q定位及未命中语义', async () => {
  const rows = turns(200)
  rows[101].message.content.push({ type: 'tool_use', id: 'target-tool', name: 'Bash', input: { command: 'echo 本地文本，绝不执行' } })
  rows.splice(102, 0, { type: 'user', uuid: 'tool-result', message: { content: [{ type: 'tool_result', tool_use_id: 'target-tool', content: '已完成' }] } })
  const service = new HistoryPageService(async () => rows, () => 'original')
  for (const target of [{ id: 'u-50' }, { id: 'a-50:0' }, { id: 'target-tool' }, { kind: 'u', q: '用户 50' }]) {
    const page = await service.load('task', { target })
    assert.equal(page.targetFound, true); assert.ok(page.end < page.total); assert.ok(page.messages.length <= 61)
    assert.ok(ids(page).includes('u-50')); assert.ok(page.before)
  }
  const missing = await service.load('task', { target: { id: 'missing', q: '用户 1' } })
  assert.equal(missing.targetFound, false); assert.equal(missing.end, missing.total)
})

test('超长单轮次超过字节/条数预算仍完整保留tool_use/tool_result', async () => {
  const rows = [user(1), { type: 'assistant', uuid: 'tool', message: { content: [{ type: 'tool_use', id: 't', input: { command: 'x'.repeat(3000) } }] } },
    { type: 'user', uuid: 'tr', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: '输出'.repeat(3000) }] } }, answer(1), user(2), answer(2)]
  const service = new HistoryPageService(async () => rows, () => 'original', { bytes: 100, messages: 2 })
  const latest = await service.load('task'), older = await service.load('task', { before: latest.before })
  assert.deepEqual(ids(latest), ['u-2', 'a-2'])
  assert.deepEqual(ids(older), ['u-1', 'tool', 'tr', 'a-1'])
})

test('工具仍在运行时排队的新用户不能把旧tool_result切到另一页', async () => {
  const rows = [user(1), { type: 'assistant', uuid: 'tool', message: { content: [{ type: 'tool_use', id: 't', input: {} }] } }, user(2),
    { type: 'user', uuid: 'tr', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: '完成' }] } }, answer(2), user(3), answer(3)]
  const service = new HistoryPageService(async () => rows, () => 'original', { turns: 1 })
  const first = await service.load('task'), older = await service.load('task', { before: first.before })
  assert.deepEqual(ids(first), ['u-3', 'a-3']); assert.deepEqual(ids(older), ['u-1', 'tool', 'u-2', 'tr', 'a-2'])
})

test('多会话分页带正确desk_session上下文且warning每页独立', async () => {
  const marker = { type: 'desk_session', kind: 'fork', sessionId: 'fork', at: 1 }
  const warning = { type: 'deskcode_history_warning', message: '原件已保留' }
  const rows = [...turns(2), marker, ...turns(70).map(row => ({ ...row, session_id: 'fork' })), warning]
  const service = new HistoryPageService(async () => rows, () => 'two-sessions')
  const first = await service.load('task'), older = await service.load('task', { before: first.before })
  assert.deepEqual(plain(first.messages[0]), marker); assert.deepEqual(plain(older.messages[0]), marker)
  assert.equal(first.warnings.length, 1); assert.equal(older.warnings.length, 1)
  assert.ok(first.messages.every(row => row.type !== warning.type))
  assert.equal(first.end - first.start, 60); assert.equal(first.messages.length, 61)
})

test('导航摘要仅id/截短文字/图片与附件数量，不泄漏大图像及工具输出', async () => {
  const rows = [user(1), { ...user(2), message: { content: [{ type: 'text', text: '正文'.repeat(1000) + attachments.buildAttachmentBlock([{ path: '/tmp/local.txt', name: 'local.txt' }]) },
    { type: 'image', source: { type: 'base64', data: 'BIG_IMAGE'.repeat(10000) } }] } },
    { type: 'user', uuid: 'internal', message: { content: '<system-reminder>内部说明</system-reminder>' } },
    { type: 'user', uuid: 'result-only', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'TOOL_OUTPUT' }] } }]
  const service = new HistoryPageService(async () => rows, () => 'original'), page = await service.load('task')
  assert.equal(page.users.length, 2); assert.equal(page.users[1].text.length, 300)
  assert.equal(page.users[1].images, 1); assert.equal(page.users[1].files, 1)
  assert.ok(!JSON.stringify(page.users).includes('BIG_IMAGE')); assert.ok(!JSON.stringify(page.users).includes('TOOL_OUTPUT'))
  page.users[0].text = '调用方修改'
  assert.equal((await service.load('task')).users[0].text, '用户 1')
})

test('LRU限制仅淘汰内存快照，游标过期/身份切换明确报错，不悄悄新旧拼接', async () => {
  let identity = 'original'
  const service = new HistoryPageService(async () => turns(80), () => identity, { snapshots: 2 })
  const first = await service.load('task')
  await service.load('other'); await service.load('third')
  await assert.rejects(service.load('task', { before: first.before }), error => error.code === history.HISTORY_CURSOR_EXPIRED)
  const next = await service.load('task'); identity = 'fork'
  await assert.rejects(service.load('task', { before: next.before }), error => error.code === history.HISTORY_CURSOR_EXPIRED)
  await assert.rejects(service.load('task', { before: 'not-a-cursor' }), error => error.code === history.HISTORY_CURSOR_EXPIRED)
})

test('loader失败显式reject、请求校验、空历史与无用户历史仍正确', async () => {
  let attempts = 0
  const service = new HistoryPageService(async () => { if (!attempts++) throw new Error('保留原件'); return [] }, () => 'original')
  await assert.rejects(service.load('task'), /保留原件/)
  const empty = await service.load('task')
  assert.equal(empty.total, 0); assert.equal(empty.before, null); assert.equal(empty.messages.length, 0)
  await assert.rejects(service.load('task', { before: 'x', refresh: true }), /不能/)
  await assert.rejects(service.load('task', { target: { id: 3 } }), /无效/)
  const text = new HistoryPageService(async () => [answer(1), answer(2)], () => 'original')
  assert.deepEqual(ids(await text.load('task')), ['a-1', 'a-2'])
})


test('真实sessions恢复只验证一次存档且始终确认SDK原始分支，冲突保留原件', async t => {
  const root = fs.mkdtempSync(join('/tmp', 'deskcode-pagination-sessions-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sid = '11111111-1111-4111-8111-111111111111'
  const uuid = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
  const original = { type: 'user', uuid: uuid(1), session_id: sid, message: { content: '原始分支用户' } }
  const reply = { type: 'assistant', uuid: uuid(2), session_id: sid, message: { content: [{ type: 'text', text: '原始分支回答' }] } }
  let asyncReads = 0, syncReads = 0
  const archive = moduleFrom('src/main/conversationArchive.ts', {
    electron: { app: { getPath: () => root } }, 'node:path': await import('node:path'), 'node:crypto': crypto,
    'node:fs': { ...fs,
      readFileSync(...args) { syncReads++; return fs.readFileSync(...args) },
      promises: { ...fs.promises, async open(...args) { asyncReads++; return fs.promises.open(...args) } }
    }
  })
  await archive.archiveConversation(sid, [original])
  asyncReads = 0; syncReads = 0
  const warnings = message => ({ type: 'deskcode_history_warning', message })
  const sessions = moduleFrom('src/main/sessions.ts', {
    './conversationArchive': archive,
    './compactHistory': { expandCompactHistory: async (_sid, rows) => rows, historyWarning: warnings }
  })
  let sdkCalls = 0, rows = [original, reply]
  const sdk = { getSessionMessages: async (_sid, options) => { sdkCalls++; assert.equal(options.includeSystemMessages, true); return rows } }
  const restored = await sessions.readConversation(sdk, sid, '/local/fixture')
  assert.deepEqual(Array.from(restored, row => row.uuid), [uuid(1), uuid(2)])
  assert.equal(asyncReads, 1, '首次read后archive复用指纹已验证缓存，不第三次重读')
  assert.equal(syncReads, 0, '最终提交命中最新已验证缓存，无同步全文件读取')
  assert.equal(sdkCalls, 1, '本地缓存不能替代原始分支确认')
  const file = join(root, 'data/conversations', `${sid}.jsonl`), bytes = fs.readFileSync(file)
  rows = [{ ...original, message: { content: '同UUID不同原始分支' } }]
  const conflict = await sessions.readConversation(sdk, sid, '/local/fixture')
  assert.equal(sdkCalls, 2); assert.ok(conflict.some(row => row.type === 'deskcode_history_warning'))
  assert.equal(conflict[0].message.content, '原始分支用户'); assert.deepEqual(fs.readFileSync(file), bytes)
})
