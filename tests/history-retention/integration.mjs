#!/usr/bin/env node
// 离线集成验收；不导入真实 SDK，不启动 Electron、query 或网络。
// 运行：DESKCODE_TEST_TYPESCRIPT=/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js node --test tests/history-retention/integration.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import * as readline from 'node:readline'
import * as crypto from 'node:crypto'
import * as timersPromises from 'node:timers/promises'
import net from 'node:net'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const filename = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(filename), '../..')
const require = createRequire(import.meta.url)
const compilerPath = process.env.DESKCODE_TEST_TYPESCRIPT || '/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js'
const ts = require(compilerPath)
assert.equal(typeof ts.transpileModule, 'function', '请用 DESKCODE_TEST_TYPESCRIPT 指定提供 compiler API 的 TypeScript 5.9')
assert.equal(typeof ts.createSourceFile, 'function', '引擎测试必须通过真正 AST 提取声明，不能复制生产实现')

// 即使未来不慎加入网络调用也必须立即失败；子进程也执行同一屏障。
let networkAttempts = 0
net.Socket.prototype.connect = function () { networkAttempts++; throw new Error('历史集成验收禁止网络连接') }
globalThis.fetch = () => { networkAttempts++; throw new Error('历史集成验收禁止 fetch') }
const plain = value => JSON.parse(JSON.stringify(value))
const SID = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const TASK = '33333333-3333-4333-8333-333333333333'
const uuid = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
const warning = row => row.type === 'deskcode_history_warning'
const has = (rows, text) => JSON.stringify(rows).includes(text)
const ids = rows => rows.filter(row => !warning(row)).map(row => row.uuid)
const ioError = (code = 'EIO') => Object.assign(new Error(`可控磁盘故障 ${code}`), { code })

function compile(source, file) {
  const result = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true
  })
  const errors = result.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error) ?? []
  assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, {
    getCurrentDirectory: () => repo, getCanonicalFileName: x => x, getNewLine: () => '\n'
  }))
  return result.outputText
}

function loadModules(root, faults = {}) {
  const cache = new Map(), errors = []
  const localProcess = { env: { CLAUDE_CONFIG_DIR: path.join(root, 'claude') }, platform: process.platform }
  const imports = {
    electron: { app: { getPath(name) { assert.equal(name, 'userData'); return path.join(root, 'userData') } } },
    'node:fs': { ...fs, ...faults.fs },
    'node:fs/promises': { ...fsp, ...faults.fsp },
    'node:path': path, 'node:os': { ...os, homedir: () => root },
    'node:crypto': crypto, 'node:readline': readline, 'node:timers/promises': timersPromises,
    './claude': { loadShellEnv: async () => ({}) }
  }
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports
    assert.ok(['sessions', 'compactHistory', 'conversationArchive', 'taskTurns'].includes(name), `禁止加载未经批准的模块 ${name}`)
    const file = path.join(repo, 'src/main', `${name}.ts`)
    const module = { exports: {} }
    cache.set(name, module)
    vm.runInNewContext(compile(fs.readFileSync(file, 'utf8'), file), {
      module, exports: module.exports, Buffer, Error, setImmediate, process: localProcess,
      console: { error: (...args) => errors.push(args), warn: (...args) => errors.push(args), log() {} },
      require(specifier) {
        if (Object.hasOwn(imports, specifier)) return imports[specifier]
        if (['./sessions', './compactHistory', './conversationArchive', './taskTurns'].includes(specifier)) return load(specifier.slice(2))
        throw new Error(`禁止 SDK、Electron 进程或其它未授权导入：${specifier}`)
      }
    }, { filename: file, timeout: 5000 })
    return module.exports
  }
  return { sessions: load('sessions'), archive: load('conversationArchive'), TaskTurns: load('taskTurns').TaskTurns, errors }
}

function rawFixture(sid = SID, cwd = '/local/project') {
  const base = (n, parent, text) => ({ uuid: uuid(n), parentUuid: parent, sessionId: sid, timestamp: '2026-12-25T01:00:00.000Z', cwd, version: '2.1.332', message: { role: 'user', content: text } })
  const u = (n, parent, text, extras = {}) => ({ ...base(n, parent, text), type: 'user', ...extras })
  const a = (n, parent, text) => ({ ...base(n, parent, text), type: 'assistant', message: { id: `msg-${n}`, role: 'assistant', content: [{ type: 'text', text }] } })
  const b = (n, logical) => ({ type: 'system', subtype: 'compact_boundary', uuid: uuid(n), parentUuid: null, logicalParentUuid: logical, sessionId: sid, cwd, timestamp: '2026-12-25T01:00:00.000Z', compactMetadata: { trigger: 'auto', preTokens: 150000 } })
  return [
    u(1, null, '压缩前用户原文'), a(2, uuid(1), '压缩前助手原文'),
    b(3, uuid(2)), u(4, uuid(3), '内部摘要一', { isCompactSummary: true }),
    u(5, uuid(4), '压缩中段问题'), a(6, uuid(5), '压缩中段回答'),
    b(7, uuid(6)), u(8, uuid(7), '内部摘要二', { isCompactSummary: true }),
    u(9, uuid(8), '当前用户问题'), a(10, uuid(9), '当前助手回答')
  ]
}
function sdkRow(row) {
  return { type: row.type, uuid: row.uuid, session_id: row.sessionId, timestamp: row.timestamp,
    parent_tool_use_id: null, parent_agent_id: null,
    ...(row.message ? { message: row.message } : {}),
    ...(row.subtype ? { subtype: row.subtype } : {}),
    ...(row.isCompactSummary ? { isCompactSummary: true } : {}) }
}
function rawPath(root, sid = SID) { return path.join(root, 'claude/projects/local-fixture', `${sid}.jsonl`) }
function archivePath(root, sid = SID) { return path.join(root, 'userData/data/conversations', `${sid}.jsonl`) }
function writeRaw(root, rows, sid = SID) {
  const file = rawPath(root, sid)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  return file
}
function localSdk(root, override) {
  const calls = []
  let queryCalls = 0
  const sdk = {
    async getSessionMessages(sid, options) {
      calls.push({ sid, options: plain(options) })
      assert.equal(options.includeSystemMessages, true)
      if (override) return override(sid, options, calls.length)
      // 仅从本地 JSONL 投影压缩后尾部，模拟 SDK 的分支读取；绝不调用真实 SDK。
      const rows = fs.readFileSync(rawPath(root, sid), 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .filter(row => row.sessionId === sid && !row.isSidechain && !row.teamName)
      const boundary = rows.findLastIndex(row => row.type === 'system' && row.subtype === 'compact_boundary')
      return rows.slice(Math.max(0, boundary)).map(sdkRow)
    },
    query() { queryCalls++; throw new Error('验收禁止 SDK query') }
  }
  return { sdk, calls, assertOffline() { assert.equal(queryCalls, 0); assert.equal(networkAttempts, 0) } }
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-history-integration-'))
  fs.mkdirSync(path.join(root, 'userData'))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(cwd)
  const raw = rawFixture(SID, cwd), file = writeRaw(root, raw)
  const sourceBytes = fs.readFileSync(file)
  const sdk = localSdk(root)
  t.after(() => { sdk.assertOffline(); fs.rmSync(root, { recursive: true, force: true }) })
  return { root, cwd, raw, file, sourceBytes, ...sdk, load: faults => loadModules(root, faults) }
}
function assertHistory(rows, { current = true } = {}) {
  for (const text of ['压缩前用户原文', '压缩前助手原文', '压缩中段问题', '压缩中段回答', ...(current ? ['当前用户问题', '当前助手回答'] : [])]) assert.ok(has(rows, text), `未保留：${text}`)
  assert.ok(!has(rows, '内部摘要'), '内部压缩摘要不得冒充聊天原文')
  const keys = ids(rows)
  assert.equal(new Set(keys).size, keys.length, '完整消息 UUID 不得重复')
}
async function assertFailureVisible(action) {
  let rows, failure
  try { rows = await action() } catch (error) { failure = error }
  if (failure) { assert.ok(failure instanceof Error); return }
  assert.ok(Array.isArray(rows) && rows.length > 0, '读取发生异常时不得静默返回 []')
  assert.ok(rows.some(warning), '读取异常必须给出可见警告或拒绝 Promise')
}

// 从实际文件的 TypeScript AST 提取声明；不复制 saveConversationEvent/dispatchNext 实现。
function engineDeclarations() {
  const file = path.join(repo, 'src/main/engine.ts')
  const source = fs.readFileSync(file, 'utf8')
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const wanted = new Set(['saveConversationEvent', 'dispatchNext', 'pushUser', 'buildContent', 'InputQueue', 'runtimeActive', 'archiveWarnings', 'deleteUnlocked'])
  const found = new Map()
  for (const node of tree.statements) {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && wanted.has(node.name.text)) found.set(node.name.text, node.getText(tree))
    if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && wanted.has(declaration.name.text)) found.set(declaration.name.text, node.getText(tree))
    }
  }
  for (const name of wanted) assert.ok(found.has(name), `生产引擎真实声明缺失：${name}`)
  return { file, source: [...found.values()].join('\n') + '\nObject.assign(module.exports, { saveConversationEvent, dispatchNext, pushUser, InputQueue, deleteUnlocked });\n' }
}
function loadEngine(modules, overrides = {}) {
  const runtimes = new Map(), events = [], logs = [], writes = [], syncs = [], patches = []
  const module = { exports: {} }
  const code = engineDeclarations()
  const globals = {
    module, exports: module.exports, Buffer, Error, AbortController, setTimeout, clearTimeout,
    console: { error: (...args) => modules.errors.push(args) },
    runtimes, modeSwitching: new Set(), randomUUID: crypto.randomUUID,
    emit: (channel, payload) => events.push({ channel, payload: plain(payload) }),
    oplog: (...args) => logs.push(plain(args)),
    recordConversationMessage(sid, msg) { writes.push({ sid, msg: plain(msg) }); return modules.archive.recordConversationMessage(sid, msg) },
    rememberAttached() {}, verifyAppliedEffort: async () => {}, resolveForTask() {}, fileSummary: () => '',
    upsertTaskMeta: (...args) => patches.push(plain(args)), syncState: rt => syncs.push(rt.taskId),
    buildAttachmentBlock: () => { throw new Error('本测试不使用附件') },
    getParts: modules.sessions.getParts, getTaskMeta: () => undefined,
    deleteArchivedConversation: modules.archive.deleteArchivedConversation,
    // 派生缓存的真实删除/并发/任务隔离由 backend-disk 验证；此处继续验证原始多分支存档删除。
    historyPages: { remove: async () => {} },
    retireRuntime: rt => { rt.retired = true; runtimes.delete(rt.taskId) },
    deleteTaskMeta() {}, loadSdk: async () => { throw new Error('未提供删除专用本地 SDK 夹具') },
    findSession: async () => undefined,
    ...overrides
  }
  vm.runInNewContext(compile(code.source, code.file), globals, { filename: `${code.file}:real-declarations`, timeout: 5000 })
  function runtime({ taskId = TASK, sessionId = SID, ...extras } = {}) {
    const rt = { taskId, sessionId, cwd: '/local/project', retired: false, stopping: false, interrupted: false,
      abort: new AbortController(), pending: new Map(), pendingWrites: new Set(), attached: new Map(),
      input: new module.exports.InputQueue(), turns: new modules.TaskTurns(), idleTimer: null,
      ...extras }
    runtimes.set(taskId, rt)
    return rt
  }
  return { ...module.exports, runtime, runtimes, events, logs, writes, syncs, patches }
}

// 真正的新 Node 进程：不继承 VM 内存、模块 cache 或运行时对象。
if (process.argv[2] === '--probe-read') {
  const root = process.argv[3], sid = process.argv[4]
  const local = localSdk(root)
  const rows = await loadModules(root).sessions.readConversation(local.sdk, sid, path.join(root, 'project'))
  local.assertOffline()
  process.stdout.write(JSON.stringify(plain(rows)))
  process.exit(0)
}

test('readConversation：两次压缩前原文恢复→真实存档→模块重载仍完整', async t => {
  const h = fixture(t), first = h.load()
  const sdkTail = await h.sdk.getSessionMessages(SID, { includeSystemMessages: true })
  assert.ok(!has(sdkTail, '压缩前用户原文'), '夹具必须证明 SDK 自身只返回压缩后尾部')
  const rows = await first.sessions.readConversation(h.sdk, SID, h.cwd)
  assertHistory(rows)
  assert.ok(!rows.some(warning))
  assert.ok(fs.existsSync(archivePath(h.root)))
  assertHistory(await h.load().sessions.readConversation(h.sdk, SID, h.cwd))
  assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes, '读取恢复不得修改 SDK 原始日志')
})

test('readConversation：进程重启后仍完整，SDK 原始文件暂失也只回退存档而不清空', async t => {
  const h = fixture(t)
  await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  for (const missing of [false, true]) {
    if (missing) fs.renameSync(h.file, h.file + '.temporarily-missing')
    const child = spawnSync(process.execPath, [filename, '--probe-read', h.root, SID], {
      encoding: 'utf8', timeout: 15000, env: { ...process.env, DESKCODE_TEST_TYPESCRIPT: compilerPath }
    })
    assert.equal(child.status, 0, child.stderr || String(child.error || child.signal))
    const rows = JSON.parse(child.stdout)
    assertHistory(rows)
    assert.equal(rows.some(warning), missing, 'SDK 暂失时应说明当前显示本地存档')
  }
  assert.deepEqual(fs.readFileSync(h.file + '.temporarily-missing'), h.sourceBytes)
})

test('同会话新增回复后重载：保留全部压缩前缀，新增正文恰好一次', async t => {
  const h = fixture(t)
  await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  const extra = [
    { ...h.raw[8], uuid: uuid(11), parentUuid: uuid(10), message: { role: 'user', content: '重载前新增问题' } },
    { ...h.raw[9], uuid: uuid(12), parentUuid: uuid(11), message: { id: 'msg-12', role: 'assistant', content: [{ type: 'text', text: '重载前新增回答' }] } }
  ]
  fs.appendFileSync(h.file, extra.map(row => JSON.stringify(row)).join('\n') + '\n')
  const loaded = await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  assertHistory(loaded)
  assert.ok(has(loaded, '重载前新增问题') && has(loaded, '重载前新增回答'))
  fs.renameSync(h.file, h.file + '.offline')
  const offline = await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  assertHistory(offline)
  assert.equal(ids(offline).filter(id => id === uuid(12)).length, 1)
})

test('readConversation：带 cwd 读取失败可用全局夹具恢复，不吞掉历史', async t => {
  const h = fixture(t)
  const local = localSdk(h.root, async (sid, options) => {
    if (options.dir) throw ioError('EACCES')
    return (await h.sdk.getSessionMessages(sid, options))
  })
  assertHistory(await h.load().sessions.readConversation(local.sdk, SID, h.cwd))
  assert.equal(local.calls.length, 2)
  local.assertOffline()
})

test('磁盘首次落盘失败：返回可读取正文和警告，不修改 SDK 原件或残留临时存档', async t => {
  const h = fixture(t)
  const modules = h.load({ fs: { writeSync() { throw ioError('ENOSPC') } } })
  const rows = await modules.sessions.readConversation(h.sdk, SID, h.cwd)
  assertHistory(rows)
  assert.ok(rows.some(warning))
  assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes)
  assert.equal(fs.existsSync(archivePath(h.root)), false)
  const dir = path.dirname(archivePath(h.root))
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [])
})

test('已有存档追加失败：原件字节不变，已存前缀完整且显式提示', async t => {
  const h = fixture(t)
  await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  const before = fs.readFileSync(archivePath(h.root))
  const extra = { ...h.raw[9], uuid: uuid(11), parentUuid: uuid(10), message: { id: 'msg-11', role: 'assistant', content: [{ type: 'text', text: '写入失败的新回复' }] } }
  fs.appendFileSync(h.file, JSON.stringify(extra) + '\n')
  const rawBefore = fs.readFileSync(h.file)
  const modules = h.load({ fs: { writeSync() { throw ioError('EIO') } } })
  const rows = await modules.sessions.readConversation(h.sdk, SID, h.cwd)
  assertHistory(rows)
  assert.ok(rows.some(warning))
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), before)
  assert.deepEqual(fs.readFileSync(h.file), rawBefore)
})

test('SDK/存档读取异常矩阵：任何异常均不得伪装成空历史', async t => {
  const cases = [
    ['SDK 两次均异常，无存档', false, () => { throw ioError('EIO') }, {}],
    ['cwd 成功空数组、全局读取异常', false, (_sid, options) => { if (options.dir) return []; throw ioError('EACCES') }, {}],
    ['cwd 异常、全局成功空数组', false, (_sid, options) => { if (options.dir) throw ioError('EIO'); return [] }, {}],
    ['已有存档、SDK 两次均异常', true, () => { throw ioError('ENOENT') }, {}],
    ['已有存档、SDK 两次均为空', true, () => [], {}],
    ['存档读取 EACCES、SDK 两次均为空', true, () => [], { fs: { readFileSync() { throw ioError('EACCES') } } }],
    ['存档读取 EIO、SDK 两次均异常', true, () => { throw ioError('EIO') }, { fs: { readFileSync() { throw ioError('EIO') } } }]
  ]
  for (const [name, seed, sdkOverride, faults] of cases) await t.test(name, async sub => {
    const h = fixture(sub)
    if (seed) await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
    const bytes = fs.existsSync(archivePath(h.root)) ? fs.readFileSync(archivePath(h.root)) : null
    const local = localSdk(h.root, sdkOverride)
    await assertFailureVisible(() => h.load(faults).sessions.readConversation(local.sdk, SID, h.cwd))
    if (bytes) assert.deepEqual(fs.readFileSync(archivePath(h.root)), bytes)
    assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes)
    local.assertOffline()
  })
})

test('两个位置均确认不存在且从未有存档时允许正常空历史', async t => {
  const h = fixture(t), empty = localSdk(h.root, () => [])
  assert.deepEqual(plain(await h.load().sessions.readConversation(empty.sdk, SID, h.cwd)), [])
  assert.equal(fs.existsSync(archivePath(h.root)), false)
})

test('存档损坏但 SDK 可读：明确警告并恢复正文，损坏原件绝不覆盖', async t => {
  const h = fixture(t)
  await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  fs.appendFileSync(archivePath(h.root), '{损坏末尾')
  const damaged = fs.readFileSync(archivePath(h.root))
  const rows = await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  assertHistory(rows)
  assert.ok(rows.some(warning))
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), damaged)
  const brokenSdk = localSdk(h.root, () => { throw ioError('EIO') })
  await assertFailureVisible(() => h.load().sessions.readConversation(brokenSdk.sdk, SID, h.cwd))
})

test('原始 JSONL 读取异常：保留 SDK 当前正文、给出恢复不完整警告而非 []', async t => {
  const h = fixture(t)
  const rows = await h.load({ fsp: { readdir: async () => { throw ioError('EACCES') } } }).sessions.readConversation(h.sdk, SID, h.cwd)
  assert.ok(has(rows, '当前助手回答'))
  assert.ok(rows.some(warning))
  assert.ok(!has(rows, '内部摘要'))
  assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes)
})

test('两个 sid 使用相同消息 UUID 仍严格隔离，SDK 暂失不借用别的会话', async t => {
  const h = fixture(t)
  const second = rawFixture(OTHER, h.cwd).map(row => ({ ...row,
    ...(row.message ? { message: { ...row.message, content: typeof row.message.content === 'string' ? `另一个会话：${row.message.content}` : [{ type: 'text', text: '另一个会话专属回答' }] } } : {}) }))
  writeRaw(h.root, second, OTHER)
  const modules = h.load()
  assertHistory(await modules.sessions.readConversation(h.sdk, SID, h.cwd))
  const other = await modules.sessions.readConversation(h.sdk, OTHER, h.cwd)
  assert.ok(has(other, '另一个会话专属回答'))
  assert.ok(other.filter(row => !warning(row)).every(row => row.session_id === OTHER))
  const firstBytes = fs.readFileSync(archivePath(h.root))
  fs.renameSync(rawPath(h.root, OTHER), rawPath(h.root, OTHER) + '.offline')
  const missing = await h.load().sessions.readConversation(h.sdk, OTHER, h.cwd)
  assert.ok(has(missing, '另一个会话专属回答'))
  assert.ok(!has(missing, '当前助手回答'))
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), firstBytes)
  const absent = localSdk(h.root, () => { throw ioError('ENOENT') })
  await assert.rejects(() => h.load().sessions.readConversation(absent.sdk, TASK, h.cwd))
  assert.equal(fs.existsSync(archivePath(h.root, TASK)), false)
})

test('同 sid 的未知 fork 不拼接、不覆盖旧分支；不同 sid 的 fork 独立保存', async t => {
  const h = fixture(t)
  await h.load().sessions.readConversation(h.sdk, SID, h.cwd)
  const before = fs.readFileSync(archivePath(h.root))
  const fork = [{ type: 'user', uuid: uuid(90), session_id: SID, message: { role: 'user', content: '未知分支绝不串入' } }]
  const branchSdk = localSdk(h.root, () => fork)
  const rows = await h.load().sessions.readConversation(branchSdk.sdk, SID, h.cwd)
  assertHistory(rows)
  assert.ok(!has(rows, '未知分支绝不串入'))
  assert.ok(rows.some(warning))
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), before)
  const forkSdk = localSdk(h.root, () => fork.map(row => ({ ...row, session_id: OTHER })))
  const separate = await h.load().sessions.readConversation(forkSdk.sdk, OTHER, h.cwd)
  assert.ok(has(separate, '未知分支绝不串入'))
  assert.ok(!has(separate, '压缩前用户原文'))
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), before)
})

test('同 sid 共同锚点后的 fork 冲突必须提示，不可把新旧回答拼成一条历史', async t => {
  const h = fixture(t), modules = h.load()
  await modules.sessions.readConversation(h.sdk, SID, h.cwd)
  const before = fs.readFileSync(archivePath(h.root))
  const local = localSdk(h.root, () => [sdkRow(h.raw[8]), { ...sdkRow(h.raw[9]), uuid: uuid(91), message: { role: 'assistant', content: [{ type: 'text', text: '锚点后的另一个回答' }] } }])
  const rows = await h.load().sessions.readConversation(local.sdk, SID, h.cwd)
  assertHistory(rows)
  assert.ok(rows.some(warning) && !has(rows, '锚点后的另一个回答'))
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), before)
})

test('明确删除指定存档：原始日志及另一 sid 不受影响，重载/flush 不复活', async t => {
  const h = fixture(t), modules = h.load()
  await modules.sessions.readConversation(h.sdk, SID, h.cwd)
  modules.archive.recordConversationMessage(OTHER, { type: 'user', uuid: uuid(90), session_id: OTHER, message: { role: 'user', content: '保留的另一个会话' } })
  const otherBytes = fs.readFileSync(archivePath(h.root, OTHER))
  await modules.archive.deleteArchivedConversation(SID)
  await modules.archive.flushConversationArchives()
  assert.equal(fs.existsSync(archivePath(h.root)), false)
  assert.deepEqual(plain(await h.load().archive.readArchivedConversation(SID)), [])
  assert.deepEqual(fs.readFileSync(archivePath(h.root, OTHER)), otherBytes)
  assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes)
})

test('engine 真实 saveConversationEvent：使用活动 sessionId 而非 taskId；完整 user/assistant 落盘', async t => {
  const h = fixture(t), modules = h.load(), engine = loadEngine(modules), rt = engine.runtime()
  engine.saveConversationEvent(rt, { type: 'user', uuid: uuid(30), session_id: SID, message: { role: 'user', content: '引擎完整用户原文' } })
  engine.saveConversationEvent(rt, { type: 'assistant', uuid: uuid(31), message: { role: 'assistant', content: [{ type: 'thinking', thinking: '完整思考' }, { type: 'text', text: '引擎完整助手原文' }, { type: 'tool_use', id: 'local-tool', name: 'Read', input: { file_path: '/not-executed' } }] } })
  assert.equal(engine.writes.length, 2)
  assert.ok(engine.writes.every(write => write.sid === SID && write.msg.session_id === SID))
  assert.equal(fs.existsSync(archivePath(h.root, TASK)), false)
  const rows = await h.load().archive.readArchivedConversation(SID)
  assert.ok(has(rows, '引擎完整用户原文') && has(rows, '引擎完整助手原文') && has(rows, '完整思考'))
  assert.equal(engine.events.length, 0)
})

test('engine 错误会话消息拒绝存入当前任务，不能改写身份后混入', async t => {
  const h = fixture(t), modules = h.load(), engine = loadEngine(modules), rt = engine.runtime()
  engine.saveConversationEvent(rt, { type: 'user', uuid: uuid(30), session_id: OTHER, message: { role: 'user', content: '别的会话不得混入' } })
  assert.deepEqual(plain(await h.load().archive.readArchivedConversation(SID)), [])
  assert.deepEqual(plain(await h.load().archive.readArchivedConversation(OTHER)), [])
  assert.equal(engine.events.length, 1)
  assert.equal(engine.events[0].payload.msg.type, 'deskcode_history_warning')
})

test('engine 真实 saveConversationEvent：退休/被替换 runtime 不写盘', t => {
  const h = fixture(t), engine = loadEngine(h.load())
  const retired = engine.runtime({ retired: true })
  const row = { type: 'user', uuid: uuid(30), message: { role: 'user', content: '不能保存' } }
  engine.saveConversationEvent(retired, row)
  const stale = engine.runtime()
  engine.runtime()
  engine.saveConversationEvent(stale, row)
  assert.equal(engine.writes.length, 0)
  assert.equal(engine.events.length, 0)
  assert.equal(fs.existsSync(archivePath(h.root)), false)
})

test('engine 真实 saveConversationEvent：stream_delta/stream_event/摘要/侧链/状态不调用存档；压缩边界保存', t => {
  const h = fixture(t), engine = loadEngine(h.load()), rt = engine.runtime()
  const user = { type: 'user', uuid: uuid(30), message: { role: 'user', content: '不能保存' } }
  for (const row of [
    { type: 'stream_delta', delta: { text: '半截' } }, { type: 'stream_event', event: { type: 'content_block_delta' } },
    { type: 'result', result: '计费结果' }, { type: 'system', subtype: 'status' },
    { ...user, isCompactSummary: true }, { ...user, isMeta: true }, { ...user, is_meta: true },
    { ...user, parent_tool_use_id: 'child-tool' }, { ...user, parent_agent_id: 'child-agent' }
  ]) engine.saveConversationEvent(rt, row)
  assert.equal(engine.writes.length, 0, '必须在引擎层过滤，而非依靠存档模块恰好忽略')
  assert.equal(fs.existsSync(archivePath(h.root)), false)
  engine.saveConversationEvent(rt, { type: 'system', subtype: 'compact_boundary', uuid: uuid(32), compact_metadata: { trigger: 'auto', pre_tokens: 150000 } })
  assert.equal(engine.writes.length, 1)
})

test('engine 真实派发：pushUser 生成 UUID，dispatchNext 将同一完整输入送入 SDK 队列并同步存档', async t => {
  const h = fixture(t), engine = loadEngine(h.load()), rt = engine.runtime()
  await engine.pushUser(rt, '用户实际派发原文', [])
  const next = await rt.input[Symbol.asyncIterator]().next()
  assert.equal(next.done, false)
  assert.match(next.value.uuid, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)
  assert.equal(next.value.uuid, rt.turns.active.uuid)
  assert.equal(next.value.message.content, '用户实际派发原文')
  assert.equal(engine.writes.length, 1)
  assert.equal(engine.writes[0].msg.uuid, next.value.uuid)
  assert.equal(engine.writes[0].sid, SID)
  const rows = await h.load().archive.readArchivedConversation(SID)
  assert.equal(rows[0].uuid, next.value.uuid)
  assert.equal(rows[0].session_id, SID)
  assert.equal(engine.syncs.length, 1)
})

test('engine dispatchNext：队列等待不落盘，真实派发后保存含 reminder 的完整正文', async t => {
  const h = fixture(t), engine = loadEngine(h.load()), rt = engine.runtime({ notes: [{ text: '工作目录已变化', patch: { seen: true } }] })
  rt.pending.set('permission', {})
  await engine.pushUser(rt, '等待权限后派发', [])
  assert.equal(engine.writes.length, 0)
  assert.equal(rt.turns.queuedCount, 1)
  rt.pending.clear()
  engine.dispatchNext(rt)
  const next = await rt.input[Symbol.asyncIterator]().next()
  assert.ok(has([next.value], '工作目录已变化'))
  assert.deepEqual(engine.writes[0].msg.message, plain(next.value.message))
  assert.equal(rt.notes, undefined)
  assert.equal(rt.turns.queuedCount, 0)
})

test('engine 写入异常仅提示一次但继续执行；下一轮完整输入仍派发，原存档保留', async t => {
  const h = fixture(t), seed = h.load()
  await seed.sessions.readConversation(h.sdk, SID, h.cwd)
  const before = fs.readFileSync(archivePath(h.root))
  const broken = h.load({ fs: { writeSync() { throw ioError('ENOSPC') } } })
  const engine = loadEngine(broken), rt = engine.runtime()
  await assert.doesNotReject(() => engine.pushUser(rt, '存档失败也要派发一', []))
  const first = await rt.input[Symbol.asyncIterator]().next()
  assert.equal(first.value.message.content, '存档失败也要派发一')
  assert.equal(rt.turns.finish({ uuid: uuid(70), user_message_uuid: first.value.uuid }).accepted, true)
  await assert.doesNotReject(() => engine.pushUser(rt, '存档失败也要派发二', []))
  const second = await rt.input[Symbol.asyncIterator]().next()
  assert.equal(second.value.message.content, '存档失败也要派发二')
  engine.saveConversationEvent(rt, { type: 'assistant', uuid: uuid(72), message: { role: 'assistant', content: '失败后仍继续消费的完整回答' } })
  const notices = engine.events.filter(event => warning(event.payload.msg ?? {}))
  assert.equal(notices.length, 1)
  assert.equal(notices[0].payload.taskId, TASK)
  assert.equal(engine.logs.filter(args => args[1] === 'history.archive.fail').length, 1)
  assert.equal(engine.writes.length, 3)
  assert.deepEqual(fs.readFileSync(archivePath(h.root)), before)
  assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes)
})

test('engine 警告按 runtime 去重，不会压掉另一个新 runtime 的首次故障', t => {
  const h = fixture(t), engine = loadEngine(h.load(), { recordConversationMessage() { throw ioError('EIO') } })
  const row = { type: 'user', uuid: uuid(30), message: { role: 'user', content: '完整输入' } }
  const first = engine.runtime()
  engine.saveConversationEvent(first, row)
  engine.saveConversationEvent(first, row)
  const second = engine.runtime()
  engine.saveConversationEvent(second, row)
  engine.saveConversationEvent(second, row)
  assert.equal(engine.events.filter(event => warning(event.payload.msg)).length, 2)
})

test('engine 真实 deleteUnlocked：明确删除多 part 存档，不删除其它任务，重载不会复活', async t => {
  const h = fixture(t), modules = h.load()
  for (const sid of [SID, OTHER, TASK]) modules.archive.recordConversationMessage(sid, { type: 'user', uuid: uuid(30), session_id: sid, message: { role: 'user', content: `仅本会话 ${sid}` } })
  const kept = fs.readFileSync(archivePath(h.root, TASK)), deleted = [], metas = []
  const engine = loadEngine(modules, {
    loadSdk: async () => ({ deleteSession: async sid => deleted.push(sid), query() { throw new Error('禁止 query') } }),
    getTaskMeta: () => ({ id: SID, sessions: [{ id: SID, kind: 'original', at: 1 }, { id: OTHER, kind: 'fork', at: 2 }] }),
    deleteTaskMeta: id => metas.push(id)
  })
  await engine.deleteUnlocked(SID)
  assert.deepEqual(deleted, [SID, OTHER])
  assert.deepEqual(metas, [SID])
  assert.equal(fs.existsSync(archivePath(h.root)), false)
  assert.equal(fs.existsSync(archivePath(h.root, OTHER)), false)
  assert.deepEqual(fs.readFileSync(archivePath(h.root, TASK)), kept)
  assert.deepEqual(plain(await h.load().archive.readArchivedConversation(SID)), [])
  assert.deepEqual(fs.readFileSync(h.file), h.sourceBytes)
})
