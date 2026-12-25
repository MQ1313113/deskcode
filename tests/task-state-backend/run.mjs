#!/usr/bin/env node
// Pure VM tests: extract actual production declarations; never import engine or launch SDK/CLI.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(join(repo, 'package.json'))
let ts
for (const candidate of ['typescript', process.env.DESKCODE_TEST_TYPESCRIPT, resolve(dirname(process.execPath), '../lib/node_modules/typescript')].filter(Boolean)) {
  try { const found = requireRepo(candidate); if (found.transpileModule) { ts = found; break } } catch {}
}
assert.ok(ts, 'An already-installed classic TypeScript compiler API is required; this test never installs packages')
function compile(source, filename) {
  const out = ts.transpileModule(source, { fileName: filename, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, reportDiagnostics: true })
  assert.deepEqual((out.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error), [])
  return out.outputText
}
function pureModule(path) {
  const module = { exports: {} }
  vm.runInNewContext(compile(fs.readFileSync(path, 'utf8'), path), { module, exports: module.exports, require() { throw new Error('Runtime imports forbidden in pure helper') } }, { filename: path })
  return module.exports
}
const { TaskTurns } = pureModule(join(repo, 'src/main/taskTurns.ts'))
const { deriveTaskState } = pureModule(join(repo, 'src/shared/task-state.ts'))
const source = fs.readFileSync(join(repo, 'src/main/engine.ts'), 'utf8')
const ast = ts.createSourceFile('engine.ts', source, ts.ScriptTarget.Latest, true)
const wanted = new Set(['InputQueue', 'setState', 'snapshot', 'syncState', 'stateOf', 'pushUser', 'dispatchNext', 'cancelRuntimeInputs', 'retireRuntime', 'onMessage', 'handleCanUse', 'respondPermission', 'interrupt', 'closeRuntime', 'isTaskBusy', 'withTaskInput', 'sendMessage', 'sendMessageUnlocked'])
const declarations = ast.statements.filter(n => n.name && wanted.has(n.name.text))
assert.equal(declarations.length, wanted.size, 'Extract every requested actual production declaration')
const stitched = declarations.map(n => n.getText(ast).replace(/^export /, '')).join('\n') + '\nObject.assign(globalThis, { ' + [...wanted].join(', ') + ' });'
const compiledEngine = compile(stitched, 'engine-extracted.ts')
const plain = value => JSON.parse(JSON.stringify(value))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
async function flush() { for (let i = 0; i < 15; i++) await Promise.resolve() }

function fixture() {
  const events = [], notifications = [], logs = [], metas = new Map(), runtimes = new Map(), timers = new Set()
  let serial = 0, effortGate
  const context = vm.createContext({
    TaskTurns, deriveTaskState, AbortController, structuredClone, Date, Map, Set, Promise,
    console: { warn(...args) { logs.push(['warn', ...args]) }, error(...args) { logs.push(['error', ...args]) } },
    runtimes, inputLocks: new Map(), inputEpochs: new Map(), modeSwitching: new Set(), switching: new Set(), IDLE_CLOSE_MS: 720000,
    randomUUID: () => `input-${++serial}`, runtimeActive: rt => !rt.retired && !rt.abort.signal.aborted && !rt.interrupted && runtimes.get(rt.taskId) === rt,
    emit: (channel, payload) => events.push({ channel, ...payload }), oplog: (...args) => logs.push(args), notify: value => notifications.push(value),
    getTaskMeta: id => metas.get(id), getSettings: () => ({ defaultPermissionMode: 'default' }),
    upsertTaskMeta: (id, patch) => metas.set(id, { ...metas.get(id), ...patch }),
    resolveForTask() {}, dropPending(rt) { for (const p of rt.pending.values()) { p.cleanup?.(); p.resolve({ behavior: 'deny' }) } rt.pending.clear() },
    verifyAppliedEffort: async () => { if (effortGate) await effortGate },
    buildContent: text => text, rememberAttached: (rt, files) => { for (const f of files) rt.attached.set(f.path, true) }, fileSummary: () => '',
    collectTurnOutputs: async () => {}, trackBackground() {}, contextUsage: async () => null, riskDetails: () => false,
    saveConversationEvent() {}, // 存档落盘由 history-retention/integration.mjs 单独验收；这里不引入真实 IO。
    titleOf: () => '测试任务', summarizeToolInput: () => '', ATTACH_READ_TOOLS: {}, permTexts: () => ({ title: '确认', detail: '测试' }),
    isPermissionMode: mode => ['default', 'plan', 'acceptEdits', 'bypassPermissions'].includes(mode),
    bgRunningFor: () => false, bgEndForTask() {}, setTimeout(fn) { const t = { fn }; timers.add(t); return t }, clearTimeout(t) { timers.delete(t) },
    sanitizeFiles: files => files ?? [], taskEffort: value => value ?? '', findClaude: async () => ({ path: '/fictional/never-execute' }), resolveClaudeConnection: async () => ({}), captureResolvedModelContext: () => ({ fp: 'same' }),
    noteConnectionChange() {}, findSession: async () => ({ cwd: '/fictional/project' }), sessionOf: id => id, mapMoved: cwd => cwd,
    isDir: () => true, isTrusted: () => true, assertDir() {}, normalizePermissionMode: mode => mode ?? 'default',
    movedNote: () => undefined, samePath: (a,b) => a === b, memoryNote: () => '', workDirNote: () => '',
  })
  vm.runInContext(compiledEngine, context, { filename: 'actual-engine-functions.js' })
  function runtime(taskId = 'task') {
    const input = new context.InputQueue(), turns = new TaskTurns(), abort = new AbortController()
    const q = { closeCalls: 0, interruptCalls: 0, close() { this.closeCalls++ }, async interrupt() { this.interruptCalls++; return undefined }, async supportedCommands() { return [{ name: 'compact' }] } }
    const rt = { taskId, sessionId: taskId, input, turns, q, abort, state: 'idle', pending: new Map(), interrupted: false, idleTimer: null, turnStart: 0, pendingWrites: new Map(), turnFiles: new Set(), attached: new Map(), cwd: '/fictional/project', env: {}, effort: '', model: '', modelContext: { fp: 'same' }, serviceActions: 0, get queuedInputs() { return this.turns.count } }
    runtimes.set(taskId, rt)
    metas.set(taskId, { id: taskId, cwd: rt.cwd, permissionMode: 'default' })
    return rt
  }
  context.startRuntime = async taskId => runtime(taskId)
  const rt = runtime()
  const push = (text = 'hello', files = []) => context.pushUser(rt, text, [], files)
  const result = (message = {}, target = rt) => context.onMessage(target, { type: 'result', subtype: 'success', uuid: `result-${++serial}`, ...message })
  function permission(id, signal = new AbortController().signal) { return context.handleCanUse(rt, 'Bash', { command: 'not-executed' }, { requestId: id, toolUseID: id, signal }) }
  return { context, rt, runtime, push, result, permission, events, notifications, logs, metas, runtimes, timers, setEffortGate: gate => { effortGate = gate } }
}

// Ledger contract: coalesced identities acknowledge only what was actually dispatched.
test('合并uuid只对账已派发输入；不清未派发新输入', () => {
  const turns = new TaskTurns(); turns.enqueue({ uuid: 'a' }); turns.enqueue({ uuid: 'b' }); turns.enqueue({ uuid: 'c' }); turns.takeNext()
  assert.equal(turns.finish({ uuid: 'r1', user_message_uuid: 'b', user_message_uuids: ['a','b'] }).input.uuid, 'a')
  assert.equal(turns.count, 2); assert.equal(turns.takeNext().uuid, 'b')
  assert.equal(turns.finish({ uuid: 'r2', user_message_uuids: ['other'] }).accepted, false)
  assert.equal(turns.active.uuid, 'b')
})
test('重复result、迟到旧uuid、乱序result_index不能完成新输入', () => {
  const turns = new TaskTurns(); turns.enqueue({ uuid: 'a' }); turns.enqueue({ uuid: 'b' }); turns.takeNext()
  assert.ok(turns.finish({ uuid: 'r1', result_index: 5, user_message_uuid: 'a' }).accepted); turns.takeNext()
  for (const msg of [{ uuid: 'r1' }, { uuid: 'late', user_message_uuid: 'a' }, { uuid: 'r0', result_index: 4, user_message_uuid: 'b' }]) assert.equal(turns.finish(msg).accepted, false)
  assert.equal(turns.active.uuid, 'b'); assert.ok(turns.finish({ uuid: 'r2', result_index: 6, user_message_uuid: 'b' }).accepted)
})
test('旧CLI无关联字段仍一轮一result；启动错误不能假完成输入', () => {
  const turns = new TaskTurns(); turns.enqueue({ uuid: 'a' }); turns.enqueue({ uuid: 'b' }); turns.takeNext()
  assert.equal(turns.finish({ startup_failure_reason: 'invalid_config' }).accepted, false)
  assert.ok(turns.finish({ uuid: 'r1' }).accepted); assert.equal(turns.count, 1); assert.equal(turns.takeNext().uuid, 'b')
  assert.equal(turns.finish({ uuid: 'r1' }).accepted, false)
  assert.ok(turns.finish({ uuid: 'r2' }).accepted); assert.equal(turns.count, 0)
})
test('queued_turn_count不是result数，0不清本地排队，正值阻止跨SDK排队派发', () => {
  const turns = new TaskTurns(); turns.enqueue({ uuid: 'a' }); turns.enqueue({ uuid: 'b' }); turns.takeNext()
  turns.finish({ uuid: 'r1', user_message_uuid: 'a', queued_turn_count: 2 }); assert.equal(turns.takeNext(), undefined); assert.equal(turns.count, 3)
  turns.finish({ uuid: 'r2', user_message_uuids: ['external-one','external-two'], queued_turn_count: 0 })
  assert.equal(turns.count, 1); assert.equal(turns.takeNext().uuid, 'b')
})
test('本地账本关闭禁止新输入与任何派发，不自动重发', () => {
  const turns = new TaskTurns(); turns.enqueue({ uuid: 'a' }); turns.enqueue({ uuid: 'b' }); turns.takeNext()
  assert.equal(turns.close(), 1); assert.throws(() => turns.enqueue({ uuid: 'c' })); assert.equal(turns.takeNext(), undefined); assert.equal(turns.finish({ uuid: 'r' }).accepted, false)
})
test('统一状态推导：审批>轮次或排队>idle', () => {
  assert.equal(deriveTaskState(2,true,3), 'waiting'); assert.equal(deriveTaskState(0,true,0), 'running'); assert.equal(deriveTaskState(0,false,1), 'running'); assert.equal(deriveTaskState(0,false,0), 'idle')
})
test('真正的InputQueue关闭后丢弃缓冲、结束waiter并拒绝push', async () => {
  const h = fixture(), q = new h.context.InputQueue(); q.push({ uuid: 'queued' }); q.close()
  assert.equal((await q[Symbol.asyncIterator]().next()).done, true); assert.throws(() => q.push({ uuid: 'late' }))
  const q2 = new h.context.InputQueue(), pending = q2[Symbol.asyncIterator]().next(); q2.close(); assert.equal((await pending).done,true)
})
test('实际engine串行派发，补充下轮执行；整个队列结束才完成通知', async () => {
  const h = fixture(); await h.push('first'); await h.push('second'); await h.push('third')
  const it = h.rt.input[Symbol.asyncIterator](); const first = (await it.next()).value
  assert.equal(first.message.content,'first'); assert.equal(h.rt.turns.queuedCount,2); assert.equal(h.rt.state,'running'); assert.ok(first.uuid)
  h.result({ user_message_uuids: [first.uuid] }); assert.equal(h.notifications.filter(n => n.kind === 'done').length,0)
  const second = (await it.next()).value; assert.equal(second.message.content,'second'); h.result({ user_message_uuid: second.uuid })
  const third = (await it.next()).value; assert.equal(third.message.content,'third'); h.result({ user_message_uuid: third.uuid })
  assert.equal(h.rt.state,'idle'); assert.equal(h.notifications.filter(n => n.kind === 'done').length,1)
  assert.deepEqual(plain(h.context.stateOf('task')), { state:'idle', pendingCount:0, queuedCount:0, turnActive:false })
})
test('实际engine收到含其他ID的result或迟到旧result不完成当前输入', async () => {
  const h = fixture(); await h.push('first'); await h.push('second'); const first = h.rt.turns.active.uuid
  h.result({ uuid:'same-result', user_message_uuid:first }); const second = h.rt.turns.active.uuid
  h.result({ uuid:'same-result' }); h.result({ user_message_uuids:['someone-else'] }); h.result({ user_message_uuid:first })
  assert.equal(h.rt.turns.active.uuid,second); assert.equal(h.rt.state,'running'); assert.equal(h.notifications.length,0)
})
test('同state也发布pendingCount变化；多审批取消后按真实轮次推导', async () => {
  const h = fixture(); await h.push(); const a = new AbortController(), b = new AbortController()
  const pa = h.permission('a',a.signal), pb = h.permission('b',b.signal)
  assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).pendingCount,2)
  h.result({ user_message_uuid:h.rt.turns.active.uuid }); assert.equal(h.rt.state,'waiting')
  a.abort(); assert.equal((await pa).behavior,'deny'); assert.equal(h.rt.state,'waiting'); assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).pendingCount,1)
  b.abort(); assert.equal((await pb).behavior,'deny'); assert.equal(h.rt.state,'idle'); assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).pendingCount,0)
})
test('最后审批响应不无条件running；result后审批释放才派发下一轮', async () => {
  const h = fixture(); await h.push('first'); await h.push('second'); const p = h.permission('a')
  h.result({ user_message_uuid:h.rt.turns.active.uuid }); assert.equal(h.rt.turns.active,undefined); assert.equal(h.rt.state,'waiting')
  assert.equal(h.context.respondPermission('a',{ behavior:'allow' }),true); assert.equal((await p).behavior,'allow'); assert.equal(h.rt.state,'running')
  h.result({ user_message_uuid:h.rt.turns.active.uuid }); const p2 = h.permission('b'); assert.equal(h.context.respondPermission('b',{ behavior:'deny' }),true); await p2; assert.equal(h.rt.state,'idle')
})
test('notes派发时才附加并写patch；未派发补充附件不能提前授权', async () => {
  const h = fixture(); await h.push('first'); h.rt.notes = [{ text:'folder changed', patch:{ movedNotedAt:42 } }]
  await h.push('second',[{ path:'/fictional/future.txt', name:'future.txt' }]); assert.equal(h.rt.notes.length,1); assert.equal(h.metas.get('task').movedNotedAt,undefined); assert.equal(h.rt.attached.size,0)
  h.result({ user_message_uuid:h.rt.turns.active.uuid }); assert.equal(h.rt.notes,undefined); assert.equal(h.metas.get('task').movedNotedAt,42); assert.equal(h.rt.attached.has('/fictional/future.txt'),true)
  const it = h.rt.input[Symbol.asyncIterator](); await it.next(); const second = (await it.next()).value
  assert.ok(second.message.content[0].text.includes('folder changed'))
})
test('手动压缩保持单字符串并保留notes给下一条普通消息', async () => {
  const h = fixture(); h.rt.notes = [{ text:'reminder', patch:{ movedNotedAt:8 } }]; h.rt.manualCompact = true
  await h.push('/compact focus'); assert.equal(h.rt.turns.active.message.message.content,'/compact focus'); assert.equal(h.rt.notes.length,1)
  h.result({ user_message_uuid:h.rt.turns.active.uuid }); assert.equal(h.rt.manualCompact,false); await h.push('next')
  assert.equal(h.rt.notes,undefined); assert.equal(h.metas.get('task').movedNotedAt,8)
})
test('停止成功保留到明确关闭才取消排队，并提示；still_queued不当完成信号', async () => {
  const h = fixture(); await h.push('first'); await h.push('second'); const gate = deferred(); h.rt.q.interrupt = () => gate.promise
  const stop = h.context.interrupt('task'); assert.equal(h.rt.turns.queuedCount,1); assert.equal(h.rt.state,'running')
  gate.resolve({ still_queued:[h.rt.turns.active.uuid] }); await stop
  assert.equal(h.rt.retired,true); assert.equal(h.rt.q.closeCalls,1); assert.equal(h.runtimes.has('task'),false); assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).state,'idle')
  assert.ok(h.events.some(e => e.msg?.type === 'deskcode_error' && e.msg.error.includes('1 条排队输入已取消')))
  assert.ok(h.logs.some(e => e[1] === 'task.interrupt.queued'))
})
test('停止失败不能假idle：先abort/close旧runtime，明确取消排队，不重发', async () => {
  const h = fixture(); await h.push('first'); await h.push('second'); h.rt.q.interrupt = async () => { throw new Error('fake stop failure') }
  await h.context.interrupt('task'); assert.equal(h.rt.abort.signal.aborted,true); assert.equal(h.rt.q.closeCalls,1); assert.equal(h.runtimes.size,0)
  assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).state,'idle'); assert.equal(h.rt.turns.count,0)
})
test('停止不进输入锁：迟到成功/失败回执绝不能覆盖新runtime', async () => {
  for (const fail of [false,true]) {
    const h = fixture(); await h.push('first'); await h.push('queued-old'); const gate = deferred(); h.rt.q.interrupt = () => gate.promise
    h.context.inputLocks.set('task',new Promise(() => {})); const stop = h.context.interrupt('task')
    await h.context.sendMessageUnlocked('task','new-input',[],[]); const next = h.runtimes.get('task')
    assert.notEqual(next,h.rt); assert.equal(next.turns.active.message.message.content,'new-input'); const count = h.events.length
    if (fail) gate.reject(new Error('late')); else gate.resolve({ still_queued:['old'] }); await stop
    assert.equal(h.runtimes.get('task'),next); assert.equal(next.state,'running'); assert.equal(h.events.length,count); assert.equal(next.q.closeCalls,0)
    h.result({ user_message_uuid:'old' },h.rt); assert.equal(next.state,'running')
  }
})
test('停止尚未回执时续接启动失败，旧回执成功或失败都不残留running', async () => {
  for (const fail of [false, true]) {
    const h = fixture(); await h.push('first'); await h.push('queued-old')
    const gate = deferred(); h.rt.q.interrupt = () => gate.promise
    const stop = h.context.interrupt('task')
    h.context.startRuntime = async () => { throw new Error('未找到 Claude Code，离线启动失败') }
    await assert.rejects(h.context.sendMessage('task', 'explicit-new', [], []), /离线启动失败/)
    assert.equal(h.runtimes.size, 0)
    const states = h.events.filter(e => e.channel === 'task:state')
    assert.equal(states.at(-1).state, 'idle'); assert.equal(states.at(-1).queuedCount, 0)
    assert.equal(states.at(-1).turnActive, false)
    assert.ok(h.events.some(e => e.channel === 'tasks:changed'))
    const count = h.events.length
    if (fail) gate.reject(new Error('late stop failure')); else gate.resolve({ still_queued: ['old'] })
    await stop
    assert.equal(h.events.length, count); assert.equal(h.rt.q.closeCalls, 1)
    assert.equal(h.runtimes.size, 0); assert.equal(h.rt.turns.count, 0)
  }
})
test('发送前异步核验期间停止：旧输入明确未发，不能偷偷恢复已停止runtime', async () => {
  const h = fixture(), gate = deferred(); h.setEffortGate(gate.promise)
  const sending = h.push('not-yet-accepted'); await flush(); await h.context.interrupt('task'); gate.resolve()
  await assert.rejects(sending,/未发送/); assert.equal(h.rt.turns.count,0); assert.equal(h.rt.retired,true)
})
test('停止过程中result不会派发旧队列；新input只能显式续接', async () => {
  const h = fixture(); await h.push('first'); await h.push('queued-old'); const gate = deferred(); h.rt.q.interrupt = () => gate.promise
  const stop = h.context.interrupt('task'); h.result({ user_message_uuid:h.rt.turns.active.uuid }); assert.equal(h.rt.turns.active,undefined); assert.equal(h.rt.turns.queuedCount,1)
  gate.resolve(); await stop; assert.equal(h.rt.turns.count,0); assert.equal(h.notifications.length,0)
})
test('关闭忙碌runtime不丢队列；旧idle计时器不能关闭新runtime', async () => {
  const h = fixture(); await h.push('first'); await h.push('second'); h.context.closeRuntime('task'); assert.equal(h.rt.retired,undefined)
  h.result({ user_message_uuid:h.rt.turns.active.uuid }); h.result({ user_message_uuid:h.rt.turns.active.uuid }); const oldTimer = h.rt.idleTimer
  h.context.retireRuntime(h.rt,'replaced'); const next = h.runtime(); oldTimer.fn(); assert.equal(h.runtimes.get('task'),next); assert.equal(next.q.closeCalls,0)
})

test('停止撤销输入锁里尚未执行的旧发送；停止后的新发送正常执行', async () => {
  const h = fixture(), gate = deferred(); h.context.inputLocks.set('task',gate.promise)
  const oldSend = h.context.sendMessage('task','old-before-stop',[],[])
  await h.context.interrupt('task'); gate.resolve(); await assert.rejects(oldSend,/本条消息未发送/)
  assert.equal(h.runtimes.size,0); await h.context.sendMessage('task','explicit-after-stop',[],[])
  assert.equal(h.runtimes.get('task').turns.active.message.message.content,'explicit-after-stop')
})
test('尚无runtime的启动检查期间停止：启动回来也不能发送旧输入', async () => {
  const h = fixture(), gate = deferred(); h.context.retireRuntime(h.rt,'initially absent'); h.context.findSession = () => gate.promise
  const sending = h.context.sendMessage('task','old-during-start',[],[]); await flush()
  await h.context.interrupt('task'); assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).state,'idle')
  gate.resolve({ cwd:'/fictional/project' }); await assert.rejects(sending,/本条消息未发送/)
  assert.equal(h.runtimes.size,0); assert.equal(h.events.filter(e => e.channel === 'task:state').at(-1).state,'idle')
})
