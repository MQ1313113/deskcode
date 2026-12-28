#!/usr/bin/env node
// 离线运行真实退出函数和真实存档模块；不启动 Electron、SDK 或网络。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { test } from 'node:test'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(path.join(repo, 'package.json'))
const ts = requireRepo(process.env.DESKCODE_TEST_TYPESCRIPT || 'typescript')
assert.equal(typeof ts.transpileModule, 'function', '需本地 TypeScript compiler API；不下载依赖')
const sourceFile = path.join(repo, 'src/main/index.ts'), source = fs.readFileSync(sourceFile, 'utf8')
const ast = ts.createSourceFile(sourceFile, source, ts.ScriptTarget.Latest, true)
let beforeQuit, requestExit
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'app.on' && node.arguments[0]?.text === 'before-quit') beforeQuit = node.arguments[1]
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'requestExit') requestExit = node
  ts.forEachChild(node, visit)
}
visit(ast); assert.ok(beforeQuit); assert.ok(requestExit)
function compile(text) { return ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText }
function context(api, overrides = {}) {
  const calls = [], module = { exports: {} }
  const c = vm.createContext({
    module, console: { error: (...args) => calls.push(['error', ...args]) },
    quitReady: true, quitDone: false, quitFlushing: false, exitKind: null, exitRequest: null,
    installStarted: false, installError: undefined, process: { env: {} },
    flushConversationArchives: api.flushConversationArchives,
    app: { quit() { calls.push('quit') } },
    oplog() { calls.push('log') }, engine: { shutdownAll() { calls.push('shutdown') } },
    services: { flushServices() { calls.push('services') }, detachAll() { calls.push('detach') } },
    store: { flushStore() { calls.push('store') } },
    confirmExit: async () => 'keep', installUpdate: async () => { calls.push('install'); return { ok: true } },
    getUpdateState: () => ({ status: 'ready', canAutoInstall: true }),
    publishUpdateState() {}, showMainWindow() { calls.push('show') },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    ...overrides
  })
  vm.runInContext(compile(`const handler = ${beforeQuit.getText(ast)}; ${requestExit.getText(ast)}; module.exports = { handler, requestExit };`), c, { filename: sourceFile })
  return { c, calls, ...module.exports }
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const SID = '11111111-1111-4111-8111-111111111111'
const user = n => ({ type: 'user', uuid: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`, session_id: SID, message: { content: `退出保存正文${n}` } })
function archive(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'dc0323-quit-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const filename = path.join(repo, 'src/main/conversationArchive.ts'), module = { exports: {} }
  const imports = { electron: { app: { getPath: () => root } }, 'node:fs': { ...fs, ...overrides }, 'node:path': path, 'node:crypto': crypto }
  vm.runInNewContext(compile(fs.readFileSync(filename, 'utf8')), {
    module, exports: module.exports, Buffer, setImmediate, process: { platform: process.platform },
    require(name) { assert.ok(Object.hasOwn(imports, name), `禁止未授权依赖：${name}`); return imports[name] }
  }, { filename })
  return { api: module.exports, file: path.join(root, 'data/conversations', `${SID}.jsonl`) }
}

test('退出等待真实2048条在途导入，重复before-quit不重复收尾', async t => {
  const h = archive(t); await h.api.archiveConversation(SID, [user(1)])
  const prefix = fs.readFileSync(h.file), pending = h.api.archiveConversation(SID, Array.from({ length: 2048 }, (_, n) => user(n + 1)))
  const q = context(h.api); let prevented = 0
  q.handler({ preventDefault() { prevented++ } }); q.handler({ preventDefault() { prevented++ } })
  assert.equal(prevented, 2); assert.equal(q.c.quitDone, false); assert.ok(!q.calls.includes('quit'))
  assert.deepEqual(fs.readFileSync(h.file), prefix)
  await pending; for (let n = 0; n < 10 && !q.c.quitDone; n++) await tick()
  assert.equal((await h.api.readArchivedConversation(SID)).length, 2048)
  assert.equal(q.c.quitDone, true); assert.equal(q.calls.filter(x => x === 'shutdown').length, 1)
  assert.equal(q.calls.filter(x => x === 'quit').length, 1)
  q.handler({ preventDefault() { throw new Error('已完成退出不得再次阻止') } })
})

test('未许可退出仍走原统一询问，不开始异步收尾', () => {
  const q = context({ flushConversationArchives: async () => { throw new Error('不应开始保存') } }, { quitReady: false, exitRequest: Promise.resolve() })
  let prevented = false; q.handler({ preventDefault() { prevented = true } })
  assert.equal(prevented, true); assert.deepEqual(q.calls, []); assert.equal(q.c.quitFlushing, false)
})

test('更新helper必须等待存档屏障，重复请求仍单飞', async () => {
  const gate = deferred(), q = context({ flushConversationArchives: () => gate.promise }, { quitReady: false })
  const pending = q.requestExit('update'); assert.equal(q.requestExit('update'), pending)
  await tick(); assert.ok(!q.calls.includes('install')); assert.ok(!q.calls.includes('quit'))
  gate.resolve(); const result = await pending
  assert.equal(result.ok, true); assert.ok(q.calls.indexOf('install') < q.calls.indexOf('quit'))
  assert.equal(q.calls.filter(x => x === 'install').length, 1)
})

test('helper启动前存档失败留在窗口，不安装也不退出', async () => {
  const q = context({ flushConversationArchives: async () => { throw new Error('存档写入失败') } }, { quitReady: false })
  const result = await q.requestExit('update')
  assert.equal(result.ok, false); assert.match(result.error, /存档写入失败/)
  assert.ok(!q.calls.includes('install')); assert.ok(!q.calls.includes('quit')); assert.ok(q.calls.includes('show'))
  assert.equal(q.c.quitReady, false)
})

test('最终收尾屏障失败仍记录错误并完成helper之后不可取消的退出', async () => {
  const gate = deferred(), q = context({ flushConversationArchives: () => gate.promise })
  q.handler({ preventDefault() {} }); gate.reject(new Error('在途保存失败')); await tick()
  assert.equal(q.c.quitDone, true); assert.ok(q.calls.some(x => Array.isArray(x) && x[0] === 'error'))
  assert.equal(q.calls.filter(x => x === 'quit').length, 1)
})

test('存档屏障某项失败仍等待其它在途写入，保留成功会话完整数据', async t => {
  const h = archive(t); await h.api.archiveConversation(SID, [user(1)])
  const other = '22222222-2222-4222-8222-222222222222'
  const rows = Array.from({ length: 2048 }, (_, n) => ({ ...user(n + 1), session_id: other }))
  const good = h.api.archiveConversation(other, rows)
  const bad = h.api.archiveConversation(SID, [{ ...user(1), message: { content: '冲突分支' } }])
  const caughtBad = bad.catch(error => error)
  await assert.rejects(h.api.flushConversationArchives(), error => error.name === 'AggregateError')
  await good; assert.ok(await caughtBad)
  assert.equal((await h.api.readArchivedConversation(other)).length, 2048)
  assert.equal((await h.api.readArchivedConversation(SID))[0].message.content, user(1).message.content)
})
