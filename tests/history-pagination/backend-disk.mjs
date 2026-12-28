#!/usr/bin/env node
// 离线：真实 worker、真实磁盘页缓存、真实存档校验。禁止网络与模型/SDK Query。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as workerThreads from 'node:worker_threads'
import * as nodeModule from 'node:module'
import net from 'node:net'
import vm from 'node:vm'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = nodeModule.createRequire(import.meta.url)
const ts = require(process.env.DESKCODE_TEST_TYPESCRIPT || '/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js')
assert.equal(ts.version, '5.9.3')
net.Socket.prototype.connect = function () { throw new Error('磁盘历史验收禁止网络连接') }
globalThis.fetch = () => { throw new Error('磁盘历史验收禁止 fetch') }
function moduleFrom(relative, imports = {}, globals = {}) {
  const filename = path.join(repo, relative), module = { exports: {} }
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, reportDiagnostics: true })
  assert.equal(result.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length ?? 0, 0)
  vm.runInNewContext(result.outputText, { module, exports: module.exports, Buffer, Date, setImmediate, __filename: filename, process,
    console, ...globals, require(name) {
      assert.ok(Object.hasOwn(imports, name), `禁止未授权导入：${name}`)
      return imports[name]
    } }, { filename })
  return module.exports
}
const files = moduleFrom('src/shared/files.ts')
const attachments = moduleFrom('src/shared/attachments.ts', { './files': files })
const history = moduleFrom('src/shared/history.ts')
const { HistoryPageService } = moduleFrom('src/main/historyPages.ts', { 'node:crypto': crypto, '@shared/attachments': attachments, '@shared/history': history })
const work = moduleFrom('src/main/historyWork.ts', { 'node:worker_threads': workerThreads, 'node:module': nodeModule })
const { historySourceFingerprint } = moduleFrom('src/main/historySources.ts', { 'node:fs/promises': fsp, 'node:path': path })
const SID = '11111111-1111-4111-8111-111111111111'
const UUID = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
const user = n => ({ type: 'user', uuid: UUID(n * 2), session_id: SID, message: { content: `问题${n}` } })
const answer = n => ({ type: 'assistant', uuid: UUID(n * 2 + 1), session_id: SID, message: { content: [{ type: 'text', text: `回答${n}：` + '原文'.repeat(256) }] } })
const turns = count => Array.from({ length: count }, (_, i) => [user(i), answer(i)]).flat()
const plain = value => JSON.parse(JSON.stringify(value))
const tick = () => new Promise(resolve => setImmediate(resolve))
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes }); return { promise, resolve } }
const expired = error => error.code === history.HISTORY_CURSOR_EXPIRED
const taskPrefix = id => crypto.createHash('sha256').update(JSON.stringify([id])).digest('hex') + '.'
const OTHER = '22222222-2222-4222-8222-222222222222'
function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'deskcode-fast-history-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const raw = path.join(root, 'claude/projects/local', `${SID}.jsonl`)
  fs.mkdirSync(path.dirname(raw), { recursive: true }); fs.writeFileSync(raw, 'local-source-v1\n')
  const metrics = { bodyBytes: 0, indexBytes: 0, wholeBodyReads: 0 }
  const observedFS = { ...fsp, async open(file, ...args) {
    const handle = await fsp.open(file, ...args)
    return new Proxy(handle, { get(target, key) {
      if (key === 'read') return async (...params) => { const result = await target.read(...params); if (String(file).endsWith('.rows')) metrics.bodyBytes += result.bytesRead; return result }
      if (key === 'readFile') return async (...params) => { const result = await target.readFile(...params); if (String(file).endsWith('.rows')) metrics.wholeBodyReads++; else if (String(file).endsWith('.index.json')) metrics.indexBytes += Buffer.byteLength(result); return result }
      const value = target[key]; return typeof value === 'function' ? value.bind(target) : value
    } })
  }, ...overrides }
  const { HistoryDiskCache } = moduleFrom('src/main/historyDiskCache.ts', {
    'node:fs/promises': observedFS, 'node:fs': fs, 'node:path': path, 'node:crypto': crypto, './historyWork': work
  })
  const source = () => historySourceFingerprint([SID], root, path.join(root, 'claude'))
  const cache = () => new HistoryDiskCache(path.join(root, 'data/history-pages-v1'), source)
  const reset = () => { metrics.bodyBytes = 0; metrics.indexBytes = 0; metrics.wholeBodyReads = 0 }
  return { root, raw, cache, source, metrics, reset }
}

test('重启后近页只读60条对应的磁盘范围，旧页上翻再读，完全不调用恢复loader', async t => {
  const h = fixture(t), rows = turns(2000)
  let calls = 0
  const service = new HistoryPageService(async () => { calls++; return rows }, () => 'identity-v1', {}, h.cache())
  const initial = await service.load(SID)
  assert.equal(calls, 1); assert.equal(initial.messages.length, 60)
  assert.equal([...service.snapshots.values()][0].rows, undefined, '构建完成后不保留全正文内存快照')
  h.reset()
  const restarted = new HistoryPageService(async () => { throw new Error('快路径禁止完整恢复') }, () => 'identity-v1', {}, h.cache())
  const start = performance.now(), latest = await restarted.load(SID), time = performance.now() - start
  assert.deepEqual(plain(latest.messages), plain(initial.messages)); assert.equal(latest.revision, initial.revision)
  const expectedBytes = Array.from({ length: 30 }, (_, i) => Buffer.byteLength(JSON.stringify([user(i + 1970), answer(i + 1970)]))).reduce((a, b) => a + b, 0)
  assert.equal(h.metrics.bodyBytes, expectedBytes, '精确只读取最近30组的字节，不读取旧正文')
  assert.ok(h.metrics.bodyBytes < Buffer.byteLength(JSON.stringify(rows)) / 20)
  assert.ok(h.metrics.indexBytes > 0); assert.equal(h.metrics.wholeBodyReads, 0)
  const nearBytes = h.metrics.bodyBytes, old = await restarted.load(SID, { before: latest.before })
  assert.equal(old.end, latest.start); assert.equal(old.messages.length, 60)
  assert.ok(h.metrics.bodyBytes > nearBytes, '上翻才读取更旧正文')
  t.diagnostic(`4000条原始消息，重启近页${time.toFixed(1)}ms；近页正文${nearBytes}B；索引${h.metrics.indexBytes}B；loader=0；全正文readFile=0`)
})

test('同5秒窗口内外部追加/等长重写/删除均即时失效，旧游标仍固定revision', async t => {
  const h = fixture(t)
  let calls = 0, rows = turns(80)
  const service = new HistoryPageService(async () => { calls++; return rows }, () => 'identity', {}, h.cache())
  const first = await service.load(SID)
  rows = turns(81); fs.appendFileSync(h.raw, 'external-append\n')
  const second = await service.load(SID)
  assert.equal(second.total, 162); assert.notEqual(second.revision, first.revision); assert.equal(calls, 2)
  const old = await service.load(SID, { before: first.before })
  assert.equal(old.total, 160); assert.equal(old.revision, first.revision)
  const bytes = fs.readFileSync(h.raw); bytes[0] ^= 1; fs.writeFileSync(h.raw, bytes)
  await service.load(SID); assert.equal(calls, 3, '等长重写也按ctime/mtime失效')
  fs.unlinkSync(h.raw); rows = []
  assert.equal((await service.load(SID)).total, 0); assert.equal(calls, 4)
})

test('运行时存档追加、候选来源新增及任务身份切换不能复用近页', async t => {
  const h = fixture(t), file = path.join(h.root, 'data/conversations', `${SID}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'archive-1\n')
  let identity = 'old', rows = turns(40), calls = 0
  const service = new HistoryPageService(async () => { calls++; return rows }, () => identity, {}, h.cache())
  const first = await service.load(SID)
  fs.appendFileSync(file, 'runtime\n'); rows = turns(41)
  assert.equal((await service.load(SID)).total, 82); assert.equal(calls, 2)
  const another = path.join(h.root, 'claude/projects/other', `${SID}.jsonl`)
  fs.mkdirSync(path.dirname(another)); fs.writeFileSync(another, 'another branch\n')
  await service.load(SID); assert.equal(calls, 3)
  identity = 'fork'
  await assert.rejects(service.load(SID, { before: first.before }), error => error.code === history.HISTORY_CURSOR_EXPIRED)
  await service.load(SID); assert.equal(calls, 4)
})

test('恢复/索引写入期间持续变化明确拒绝，不为旧rows背书新的来源指纹', async t => {
  const h = fixture(t)
  let calls = 0
  const service = new HistoryPageService(async () => { calls++; fs.appendFileSync(h.raw, 'changing\n'); return turns(40) }, () => 'identity', {}, h.cache())
  await assert.rejects(service.load(SID), error => error.code === 'HISTORY_SOURCE_CHANGED')
  assert.equal(calls, 2); assert.equal(service.snapshots.size, 0)
  const backend = h.cache(), originalWrite = backend.write.bind(backend)
  backend.write = async snapshot => { const result = await originalWrite(snapshot); fs.appendFileSync(h.raw, 'during-index\n'); return result }
  const duringWrite = new HistoryPageService(async () => turns(40), () => 'identity', {}, backend)
  await assert.rejects(duringWrite.load(SID), error => error.code === 'HISTORY_SOURCE_CHANGED')
})

test('首次建存档导致来源变化允许一次稳定迁移；无TTL陈旧近页', async t => {
  const h = fixture(t), file = path.join(h.root, 'data/conversations', `${SID}.jsonl`)
  let calls = 0
  const service = new HistoryPageService(async () => {
    calls++
    if (!fs.existsSync(file)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'verified-archive\n') }
    return turns(40)
  }, () => 'identity', {}, h.cache())
  const first = await service.load(SID)
  assert.equal(calls, 2)
  assert.equal((await service.load(SID)).revision, first.revision); assert.equal(calls, 2)
})

test('派生正文损坏保留失败字节并重建最新页，旧游标不静默切revision', async t => {
  const h = fixture(t), rows = turns(80)
  let calls = 0
  const service = new HistoryPageService(async () => { calls++; return rows }, () => 'identity', {}, h.cache())
  const first = await service.load(SID), snapshot = [...service.snapshots.values()][0]
  const body = snapshot.disk.file, bytes = fs.readFileSync(body)
  bytes.fill(0x78); fs.writeFileSync(body, bytes)
  await assert.rejects(service.load(SID, { before: first.before }), /校验失败/)
  const rebuilt = await service.load(SID)
  assert.equal(calls, 2); assert.notEqual(rebuilt.revision, first.revision)
  assert.deepEqual(fs.readFileSync(body), bytes, '损坏派生原件仍在')
})

test('用户UUID定位只读目标近页，超长工具组完整，派生索引身份篡改不采纳', async t => {
  const h = fixture(t), rows = turns(100)
  rows.splice(2, 0, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'whole-tool', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'whole-tool', content: '完整结果'.repeat(1000) }] } })
  const service = new HistoryPageService(async () => rows, () => 'identity', { turns: 1 }, h.cache())
  await service.load(SID); h.reset()
  const target = await service.load(SID, { target: { id: user(0).uuid } })
  assert.equal(target.targetFound, true); assert.ok(JSON.stringify(target.messages).includes('whole-tool'))
  assert.ok(JSON.stringify(target.messages).includes('完整结果'.repeat(1000)))
  const index = fs.readdirSync(path.join(h.root, 'data/history-pages-v1')).find(file => file.endsWith('.index.json'))
  const file = path.join(h.root, 'data/history-pages-v1', index), data = JSON.parse(fs.readFileSync(file, 'utf8'))
  const payload = JSON.parse(data.payload); payload.identity = 'wrong-session'; data.payload = JSON.stringify(payload)
  data.checksum = crypto.createHash('sha256').update(data.payload).digest('hex'); fs.writeFileSync(file, JSON.stringify(data))
  let calls = 0
  await new HistoryPageService(async () => { calls++; return rows }, () => 'identity', {}, h.cache()).load(SID)
  assert.equal(calls, 1)
})

test('巨型checkpoint在真实worker中解析和校验，主线程不做大JSON.parse，损坏原件不覆盖', async t => {
  const h = fixture(t)
  let mainLargeParses = 0, backgroundParses = 0, heartbeat = 0, running = true, maxGap = 0, last = performance.now()
  const mainJSON = { parse(text) { if (text.length > 64 * 1024) { mainLargeParses++; throw new Error('主线程禁止巨型JSON.parse') } return JSON.parse(text) }, stringify: JSON.stringify }
  const archive = moduleFrom('src/main/conversationArchive.ts', { electron: { app: { getPath: () => h.root } }, 'node:fs': fs, 'node:path': path, 'node:crypto': crypto }, { JSON: mainJSON })
  archive.configureArchiveJSON({ parse: async text => { backgroundParses++; return work.parseHistoryJSON(text) }, stringify: work.stringifyHistoryJSON, canonical: work.canonicalHistoryJSON })
  const rows = turns(3000)
  await archive.archiveConversation(SID, rows)
  last = performance.now()
  const beat = () => { if (running) { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; heartbeat++; setImmediate(beat) } }; setImmediate(beat)
  const start = performance.now(), restored = await archive.readArchivedConversation(SID)
  running = false
  assert.equal(restored.length, rows.length); assert.equal(mainLargeParses, 0); assert.ok(backgroundParses > 0); assert.ok(heartbeat > 20)
  const file = path.join(h.root, 'data/conversations', `${SID}.jsonl`), bytes = fs.readFileSync(file)
  bytes[bytes.length - 10] ^= 1; fs.writeFileSync(file, bytes)
  await assert.rejects(archive.readArchivedConversation(SID), error => error.code === 'ARCHIVE_CORRUPT')
  assert.deepEqual(fs.readFileSync(file), bytes)
  t.diagnostic(`6000条消息checkpoint ${(performance.now() - start).toFixed(1)}ms，heartbeat=${heartbeat}，最大心跳间隔=${maxGap.toFixed(1)}ms，主线程大parse=${mainLargeParses}`)
})

test('真实后台SDK仅本地文件读取，和生产自包含压缩恢复在worker中可执行', async t => {
  const h = fixture(t), cwd = path.join(h.root, 'project')
  fs.mkdirSync(cwd)
  const raw = [
    { type: 'user', uuid: UUID(1), parentUuid: null, sessionId: SID, cwd, message: { role: 'user', content: '原始用户' } },
    { type: 'assistant', uuid: UUID(2), parentUuid: UUID(1), sessionId: SID, cwd, message: { role: 'assistant', content: [{ type: 'text', text: '原始回答' }] } }
  ]
  const dir = path.join(h.root, 'claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  fs.mkdirSync(dir); fs.unlinkSync(h.raw)
  fs.writeFileSync(path.join(dir, `${SID}.jsonl`), raw.map(row => JSON.stringify(row)).join('\n') + '\n')
  const rows = await work.readLocalSessionMessages(SID, { dir: cwd, includeSystemMessages: true }, path.join(h.root, 'claude'))
  assert.ok(JSON.stringify(rows).includes('原始用户')); assert.ok(JSON.stringify(rows).includes('原始回答'))
  const compact = moduleFrom('src/main/compactHistory.ts', {
    'node:fs': fs, 'node:fs/promises': fsp, 'node:readline': await import('node:readline'), 'node:path': path,
    'node:timers/promises': await import('node:timers/promises'), 'node:os': await import('node:os'), './claude': { loadShellEnv: async () => ({}) }
  })
  const byId = new Map(raw.map(row => [row.uuid, row]))
  assert.deepEqual(plain(await work.restoreHistoryInBackground(SID, rows, byId, compact.restoreCompactRows.toString())), plain(compact.restoreCompactRows(SID, rows, byId)))
})

test('旧派生正文仅在LRU淘汰游标后回收，损坏索引另存证据，不删除源文件', async t => {
  const h = fixture(t), cache = h.cache(), service = new HistoryPageService(async () => turns(80), () => 'identity', { snapshots: 1 }, cache)
  const originalSource = fs.readFileSync(h.raw), first = await service.load(SID)
  const oldBody = [...service.snapshots.values()][0].disk.file
  await service.load(SID, { refresh: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(fs.existsSync(oldBody), false)
  await assert.rejects(service.load(SID, { before: first.before }), error => error.code === history.HISTORY_CURSOR_EXPIRED)
  const root = path.dirname(oldBody), index = path.join(root, fs.readdirSync(root).find(file => file.endsWith('.index.json')))
  const broken = Buffer.from('{invalid-index-preserve-me')
  fs.writeFileSync(index, broken)
  let calls = 0
  await new HistoryPageService(async () => { calls++; return turns(80) }, () => 'identity', {}, h.cache()).load(SID)
  assert.equal(calls, 1)
  const evidence = fs.readdirSync(root).filter(file => file.includes('.invalid-'))
  assert.ok(evidence.length > 0)
  assert.ok(evidence.some(file => fs.readFileSync(path.join(root, file)).equals(broken)))
  assert.deepEqual(fs.readFileSync(h.raw), originalSource)
})

// 删除回归使用真实磁盘服务；engine 函数从当前源码 AST 提取，不复制生产实现。
function archiveAt(root) {
  const archive = moduleFrom('src/main/conversationArchive.ts', {
    electron: { app: { getPath: () => root } }, 'node:fs': fs, 'node:path': path, 'node:crypto': crypto
  })
  archive.configureArchiveJSON({ parse: work.parseHistoryJSON, stringify: work.stringifyHistoryJSON, canonical: work.canonicalHistoryJSON })
  return archive
}
function deleteEngine(service, archive, overrides = {}) {
  const filename = path.join(repo, 'src/main/engine.ts'), source = fs.readFileSync(filename, 'utf8')
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const declaration = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'deleteUnlocked')
  assert.ok(declaration)
  const context = { historyPages: service, runtimes: new Map(), retireRuntime() {},
    loadSdk: async () => ({ deleteSession: async () => {} }), getTaskMeta: () => ({}), getParts: () => [{ id: SID }, { id: OTHER }],
    deleteArchivedConversation: archive.deleteArchivedConversation, findSession: async () => undefined,
    deleteTaskMeta() {}, resolveForTask() {}, oplog() {}, ...overrides }
  const compiled = ts.transpileModule(declaration.getText(tree) + '\nglobalThis.runDelete = deleteUnlocked;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  vm.runInNewContext(compiled, context, { filename })
  return context.runDelete
}
function cacheFiles(h, taskId = SID) {
  const root = path.join(h.root, 'data/history-pages-v1')
  return fs.existsSync(root) ? fs.readdirSync(root).filter(name => name.startsWith(taskPrefix(taskId))) : []
}

test('删除撤销所有identity/revision和旧游标，坏正文/索引/临时证据也清除，不删其它任务', async t => {
  const h = fixture(t), cache = h.cache()
  let identity = 'original'
  const service = new HistoryPageService(async () => turns(80), () => identity, { snapshots: 12 }, cache)
  const first = await service.load(SID), root = path.join(h.root, 'data/history-pages-v1')
  await service.load(SID, { refresh: true })
  identity = 'fork'; const fork = await service.load(SID)
  await service.load(SID, { refresh: true })
  const other = await service.load(OTHER)
  const otherBytes = new Map(cacheFiles(h, OTHER).map(name => [name, fs.readFileSync(path.join(root, name))]))
  const own = cacheFiles(h)
  assert.equal(own.filter(name => name.endsWith('.rows')).length, 4)
  fs.writeFileSync(path.join(root, own.find(name => name.endsWith('.index.json'))), 'damaged-index')
  fs.writeFileSync(path.join(root, own.find(name => name.endsWith('.rows'))), 'damaged-rows')
  fs.writeFileSync(path.join(root, taskPrefix(SID) + 'failed.rows.pending.tmp'), 'pending-private-body')
  fs.writeFileSync(path.join(root, taskPrefix(SID) + 'invalid-index.evidence'), 'failed-private-summary')
  const raw = fs.readFileSync(h.raw)
  await service.remove(SID)
  assert.deepEqual(cacheFiles(h), [])
  await assert.rejects(service.load(SID, { before: first.before }), expired)
  await assert.rejects(service.load(SID, { before: fork.before }), expired)
  await assert.rejects(service.load(SID), expired)
  await assert.rejects(cache.write({ taskId: SID }), /已删除/)
  for (const [name, bytes] of otherBytes) assert.deepEqual(fs.readFileSync(path.join(root, name)), bytes)
  assert.equal((await service.load(OTHER, { before: other.before })).revision, other.revision)
  assert.deepEqual(fs.readFileSync(h.raw), raw, '缓存清理不删除原始来源')
  assert.equal([...service.snapshots.values()].some(snapshot => snapshot.taskId === SID), false)
})

test('重启后按任务归属删除全部旧代，即使所有identity索引都损坏，仍保留其它任务', async t => {
  const h = fixture(t), root = path.join(h.root, 'data/history-pages-v1')
  let identity = 'old'
  const service = new HistoryPageService(async () => turns(80), () => identity, { snapshots: 20 }, h.cache())
  for (const next of ['old', 'fork', 'fresh']) {
    identity = next
    await service.load(SID); await service.load(SID, { refresh: true })
  }
  await service.load(OTHER)
  const other = cacheFiles(h, OTHER)
  for (const name of cacheFiles(h).filter(name => name.endsWith('.index.json'))) fs.writeFileSync(path.join(root, name), '{broken')
  assert.equal(cacheFiles(h).filter(name => name.endsWith('.rows')).length, 6)
  await h.cache().remove(SID)
  assert.deepEqual(cacheFiles(h), [])
  assert.deepEqual(cacheFiles(h, OTHER), other)
  await h.cache().remove(SID)
})

test('兼容删除修复前的平铺有效索引及正文，仅清理匹配taskId的派生文件', async t => {
  const h = fixture(t), root = path.join(h.root, 'data/history-pages-v1')
  const service = new HistoryPageService(async () => turns(80), () => 'identity', {}, h.cache())
  await service.load(SID); await service.load(OTHER)
  const index = cacheFiles(h).find(name => name.endsWith('.index.json'))
  const envelope = JSON.parse(fs.readFileSync(path.join(root, index), 'utf8')), data = JSON.parse(envelope.payload)
  const legacy = crypto.createHash('sha256').update(JSON.stringify([SID, 'identity'])).digest('hex') + '.index.json'
  fs.writeFileSync(path.join(root, legacy), JSON.stringify(envelope))
  fs.writeFileSync(path.join(root, legacy + '.invalid-original'), 'old-invalid-evidence')
  fs.copyFileSync(data.disk.file, path.join(root, data.revision + '.rows'))
  const other = cacheFiles(h, OTHER)
  await service.remove(SID)
  assert.deepEqual(cacheFiles(h), [])
  assert.equal(fs.existsSync(path.join(root, legacy)), false)
  assert.equal(fs.existsSync(path.join(root, legacy + '.invalid-original')), false)
  assert.equal(fs.existsSync(path.join(root, data.revision + '.rows')), false)
  assert.deepEqual(cacheFiles(h, OTHER), other)
})

test('删除等待在途loader收尾后才删除源存档，旧build不可写盘或复活，所有part既有删除语义保持', async t => {
  const h = fixture(t), archive = archiveAt(h.root), gate = deferred(), entered = deferred()
  await archive.archiveConversation(SID, turns(2))
  await archive.archiveConversation(OTHER, turns(2).map(row => ({ ...row, session_id: OTHER })))
  const third = '33333333-3333-4333-8333-333333333333'
  await archive.archiveConversation(third, [{ ...user(1), session_id: third }])
  const thirdFile = path.join(h.root, 'data/conversations', `${third}.jsonl`), thirdBytes = fs.readFileSync(thirdFile)
  const service = new HistoryPageService(async () => {
    entered.resolve(); await gate.promise
    // 模拟 SDK 读取在途，稍后才进入原存档合并；删除必须在它收尾后执行。
    await archive.archiveConversation(SID, turns(80))
    return turns(80)
  }, () => 'identity', {}, h.cache())
  const loading = assert.rejects(service.load(SID), expired)
  await entered.promise
  let deleted = false, sdkCalls = 0
  const runDelete = deleteEngine(service, archive, {
    loadSdk: async () => ({ deleteSession: async () => { sdkCalls++ } }), deleteTaskMeta() { deleted = true }
  })
  const removing = runDelete(SID)
  await tick(); assert.equal(deleted, false); assert.equal(sdkCalls, 0)
  await assert.rejects(service.load(SID), expired)
  gate.resolve(); await Promise.all([loading, removing])
  assert.equal(deleted, true); assert.equal(sdkCalls, 2)
  assert.deepEqual(cacheFiles(h), [])
  for (const id of [SID, OTHER]) assert.equal(fs.existsSync(path.join(h.root, 'data/conversations', `${id}.jsonl`)), false)
  assert.deepEqual(fs.readFileSync(thirdFile), thirdBytes)
  await tick(); assert.deepEqual(cacheFiles(h), [])
  assert.deepEqual(plain(await archiveAt(h.root).readArchivedConversation(SID)), [])
})

for (const stage of ['rows', 'index']) test(`删除与在途${stage}发布交错：等待文件操作结束再清理，无正文/索引/临时文件复活`, async t => {
  const gate = deferred(), entered = deferred()
  let armed = false
  const h = fixture(t, { async rename(from, to) {
    if (armed && String(to).endsWith(stage === 'rows' ? '.rows' : '.index.json')) {
      armed = false; entered.resolve(); await gate.promise
    }
    return fsp.rename(from, to)
  } })
  const service = new HistoryPageService(async () => turns(80), () => 'identity', {}, h.cache())
  const first = await service.load(SID)
  await service.load(OTHER)
  const other = cacheFiles(h, OTHER)
  armed = true
  const loading = assert.rejects(service.load(SID, { refresh: true }), expired)
  await entered.promise
  let removed = false
  const removing = service.remove(SID).then(() => { removed = true })
  await tick(); assert.equal(removed, false)
  await assert.rejects(service.load(SID, { before: first.before }), expired)
  gate.resolve(); await Promise.all([loading, removing])
  await tick()
  assert.deepEqual(cacheFiles(h), []); assert.deepEqual(cacheFiles(h, OTHER), other)
  assert.equal([...service.snapshots.values()].some(snapshot => snapshot.taskId === SID), false)
})

test('缓存清理失败显式保留任务及原存档，可重试删除，SDK删除失败的原语义不削弱', async t => {
  let failUnlink = true
  const h = fixture(t, { async unlink(file) {
    if (failUnlink && String(file).includes('history-pages-v1')) throw Object.assign(new Error('删除磁盘故障'), { code: 'EIO' })
    return fsp.unlink(file)
  } })
  const archive = archiveAt(h.root)
  await archive.archiveConversation(SID, turns(2))
  const service = new HistoryPageService(async () => turns(80), () => 'identity', {}, h.cache())
  await service.load(SID)
  let deleted = false, sdkCalls = 0, failSdk = false
  const runDelete = deleteEngine(service, archive, {
    getParts: () => [{ id: SID }], deleteTaskMeta() { deleted = true }, findSession: async () => ({}),
    loadSdk: async () => ({ deleteSession: async () => { sdkCalls++; if (failSdk) throw new Error('SDK删除失败') } })
  })
  const file = path.join(h.root, 'data/conversations', `${SID}.jsonl`), bytes = fs.readFileSync(file)
  await assert.rejects(runDelete(SID), /删除磁盘故障/)
  assert.equal(deleted, false); assert.equal(sdkCalls, 0); assert.deepEqual(fs.readFileSync(file), bytes)
  failUnlink = false; failSdk = true
  await assert.rejects(runDelete(SID), /部分会话记录未能删除/)
  assert.equal(deleted, false); assert.deepEqual(fs.readFileSync(file), bytes)
  failSdk = false; await runDelete(SID)
  assert.equal(deleted, true); assert.equal(fs.existsSync(file), false); assert.deepEqual(cacheFiles(h), [])
})

for (const parentLink of [false, true]) test(`真实SDK本地读取：${parentLink ? 'cwd父目录' : 'cwd目录'}软链接切换同sid分支而JSONL不变，最新页必须失效`, async t => {
  const h = fixture(t), config = path.join(h.root, 'claude')
  const one = path.join(h.root, 'branch-one'), two = path.join(h.root, 'branch-two'), link = path.join(h.root, 'working')
  const cwd = parentLink ? path.join(link, 'project') : link
  const sources = []
  for (const [base, text, n] of [[one, 'real-sdk-branch-one', 1], [two, 'real-sdk-branch-two', 2]]) {
    const actual = parentLink ? path.join(base, 'project') : base
    fs.mkdirSync(actual, { recursive: true })
    const dir = path.join(config, 'projects', actual.replace(/[^a-zA-Z0-9]/g, '-'))
    fs.mkdirSync(dir)
    const file = path.join(dir, `${SID}.jsonl`)
    fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: UUID(n), parentUuid: null, sessionId: SID, cwd: actual,
      message: { role: 'user', content: text } }) + '\n')
    sources.push({ file, bytes: fs.readFileSync(file), stat: fs.statSync(file, { bigint: true }) })
  }
  fs.unlinkSync(h.raw)
  fs.symlinkSync(one, link, 'dir')
  const source = () => historySourceFingerprint([SID], h.root, config, cwd)
  const { HistoryDiskCache } = moduleFrom('src/main/historyDiskCache.ts', {
    'node:fs/promises': fsp, 'node:fs': fs, 'node:path': path, 'node:crypto': crypto, './historyWork': work
  })
  let calls = 0
  const service = new HistoryPageService(async () => { calls++; return work.readLocalSessionMessages(SID, { dir: cwd, includeSystemMessages: true }, config) },
    () => JSON.stringify({ cwd }), {}, new HistoryDiskCache(path.join(h.root, 'data/history-pages-v1'), source))
  const before = await source(), first = await service.load(SID)
  assert.ok(JSON.stringify(first.messages).includes('real-sdk-branch-one'))
  // 普通目录内容变化不影响cwd身份，避免每次工作区写文件都全文重建。
  fs.writeFileSync(path.join(cwd, 'unrelated.txt'), 'unrelated')
  assert.equal(await source(), before)
  assert.equal((await service.load(SID)).revision, first.revision)
  fs.unlinkSync(link); fs.symlinkSync(two, link, 'dir')
  assert.notEqual(await source(), before)
  const second = await service.load(SID)
  assert.equal(calls, 2); assert.notEqual(second.revision, first.revision)
  assert.ok(JSON.stringify(second.messages).includes('real-sdk-branch-two'))
  const restarted = new HistoryPageService(async () => { throw new Error('稳定分支命中后禁止完整SDK读取') }, () => JSON.stringify({ cwd }), {},
    new HistoryDiskCache(path.join(h.root, 'data/history-pages-v1'), source))
  assert.equal((await restarted.load(SID)).revision, second.revision)
  for (const { file, bytes, stat } of sources) {
    assert.deepEqual(fs.readFileSync(file), bytes)
    const after = fs.statSync(file, { bigint: true })
    assert.equal(after.mtimeNs, stat.mtimeNs); assert.equal(after.ctimeNs, stat.ctimeNs); assert.equal(after.ino, stat.ino)
  }
})

test('engine来源指纹调用明确传递meta.cwd，不仅在测试中启用新参数', () => {
  const filename = path.join(repo, 'src/main/engine.ts'), source = fs.readFileSync(filename, 'utf8')
  const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const calls = []
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'historySourceFingerprint') calls.push(node)
    ts.forEachChild(node, visit)
  }
  visit(tree); assert.equal(calls.length, 1)
  assert.equal(calls[0].arguments.length, 4); assert.equal(calls[0].arguments[3].getText(tree), 'meta?.cwd')
})

test('删除等待已打开的旧游标正文读完并关闭句柄，不返回旧页也不重建缓存', async t => {
  const gate = deferred(), entered = deferred()
  let armed = false, calls = 0
  const h = fixture(t, { async open(file, ...args) {
    const handle = await fsp.open(file, ...args)
    return new Proxy(handle, { get(target, key) {
      if (key === 'read' && String(file).endsWith('.rows')) return async (...params) => {
        if (armed) { armed = false; entered.resolve(); await gate.promise }
        return target.read(...params)
      }
      const value = target[key]; return typeof value === 'function' ? value.bind(target) : value
    } })
  } })
  const service = new HistoryPageService(async () => { calls++; return turns(80) }, () => 'identity', {}, h.cache())
  const first = await service.load(SID)
  armed = true
  const reading = assert.rejects(service.load(SID, { before: first.before }), expired)
  await entered.promise
  let removed = false
  const removing = service.remove(SID).then(() => { removed = true })
  await tick(); assert.equal(removed, false)
  gate.resolve(); await Promise.all([reading, removing])
  assert.equal(calls, 1); assert.deepEqual(cacheFiles(h), [])
})

test('删除等待失败索引的在途证据复制，不允许invalid文件在清理后复活', async t => {
  const gate = deferred(), entered = deferred()
  let armed = false, calls = 0
  const h = fixture(t, { async copyFile(...args) {
    if (armed) { armed = false; entered.resolve(); await gate.promise }
    return fsp.copyFile(...args)
  } })
  const initial = new HistoryPageService(async () => turns(80), () => 'identity', {}, h.cache())
  await initial.load(SID)
  const index = cacheFiles(h).find(name => name.endsWith('.index.json'))
  fs.writeFileSync(path.join(h.root, 'data/history-pages-v1', index), '{invalid')
  const restarted = new HistoryPageService(async () => { calls++; return turns(80) }, () => 'identity', {}, h.cache())
  armed = true
  const reading = assert.rejects(restarted.load(SID), expired)
  await entered.promise
  let removed = false
  const removing = restarted.remove(SID).then(() => { removed = true })
  await tick(); assert.equal(removed, false)
  gate.resolve(); await Promise.all([reading, removing])
  await tick(); assert.equal(calls, 0); assert.deepEqual(cacheFiles(h), [])
})

test('删除同时撤销不同identity的在途构建，等待全部收尾但不阻塞其它task', async t => {
  const h = fixture(t), gates = [deferred(), deferred()], entered = [deferred(), deferred()]
  let identity = 'original', calls = 0
  const service = new HistoryPageService(async taskId => {
    if (taskId !== SID) return turns(40)
    const index = calls++
    entered[index].resolve(); await gates[index].promise
    return turns(80)
  }, () => identity, {}, h.cache())
  const original = assert.rejects(service.load(SID), expired)
  await entered[0].promise
  identity = 'fork'
  const fork = assert.rejects(service.load(SID), expired)
  await entered[1].promise
  let removed = false
  const removing = service.remove(SID).then(() => { removed = true })
  assert.equal((await service.load(OTHER)).total, 80)
  gates[0].resolve(); await original; await tick(); assert.equal(removed, false)
  gates[1].resolve(); await Promise.all([fork, removing])
  assert.deepEqual(cacheFiles(h), []); assert.equal(calls, 2)
  assert.ok(cacheFiles(h, OTHER).length > 0)
  assert.equal(service.pending.size, 0)
})

test('重启遇到来源变化仍回收无租约旧正文，不因任务归属命名改变而遗留旧代', async t => {
  const h = fixture(t)
  const original = new HistoryPageService(async () => turns(80), () => 'identity', {}, h.cache())
  await original.load(SID)
  const oldBody = [...original.snapshots.values()][0].disk.file
  fs.appendFileSync(h.raw, 'source-changed-after-restart\n')
  const restarted = new HistoryPageService(async () => turns(81), () => 'identity', {}, h.cache())
  assert.equal((await restarted.load(SID)).total, 162)
  for (let i = 0; i < 10 && fs.existsSync(oldBody); i++) await tick()
  assert.equal(fs.existsSync(oldBody), false)
})
