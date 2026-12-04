'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, deferred, sleep, CORE, CHAT } = require('./fixture.cjs')
const count = (f, name) => f.calls.filter(([kind]) => kind === name).length
const plain = (value) => JSON.parse(JSON.stringify(value))

test('empty/default task selects, state, attention and native attach do not discover, spawn, scan or write', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    assert.equal((await f.invoke(CHAT.select, a)).running, false)
    assert.equal((await f.invoke(CHAT.state, a)).adapter, undefined)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    assert.equal((await f.invoke(CORE.open, a, 80, 24)).running, false)
    assert.equal((await f.invoke(CORE.restart, a, 80, 24)).running, false)
    assert.equal(f.calls.length, 0)
    assert.equal(f.disk(), '')
    await assert.rejects(f.invoke(CHAT.login, a), /没有可处理的登录请求/)
    await assert.rejects(f.invoke(CHAT.decide, a, 'none', true), /没有仍有效/)
    assert.equal(count(f, 'adapter'), 0)
  } finally { await f.close() }
})

test('detect and quickTask are explicit fixed IPC operations, not a conversation send', async () => {
  const f = fixture()
  try {
    assert.deepEqual(plain(await f.invoke(CHAT.detect)), { available: true, message: 'verified' })
    assert.deepEqual(plain(await f.invoke(CHAT.quickTask, 'new title')), { id: f.ids[2] })
    assert.equal(count(f, 'quickTask'), 1)
    assert.equal(count(f, 'adapter'), 0)
    assert.equal(count(f, 'send'), 0)
  } finally { await f.close() }
})

test('one submit starts work immediately only after baseline; completed turns reuse one persistent adapter', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, '第一行\n第二行 $(literal); &')
    assert.equal(count(f, 'adapter'), 1)
    assert.equal(count(f, 'send'), 1)
    assert.ok(f.calls.findIndex(([kind]) => kind === 'baseline-ready') < f.calls.findIndex(([kind]) => kind === 'adapter'))
    let state = await f.invoke(CHAT.state, a)
    assert.equal(state.running, true)
    assert.equal(state.adapter.phase, 'working')
    assert.deepEqual(state.entries.map((entry) => entry.kind), ['user'])
    f.adapters[0].text('最终'); f.adapters[0].text('回答')
    assert.equal((await f.invoke(CHAT.state, a)).entries.length, 1, 'partial output is not persisted')
    f.adapters[0].end()
    state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'ready')
    assert.equal(state.running, true, 'a turn result is not process exit')
    assert.deepEqual(f.stored(a).map((entry) => entry.text), ['第一行\n第二行 $(literal); &', '最终回答'])
    await f.invoke(CHAT.submit, a, 'second turn')
    assert.equal(count(f, 'adapter'), 1)
    assert.equal(count(f, 'begin'), 2)
    assert.equal(count(f, 'send'), 2)
    assert.ok(f.calls.findIndex(([kind]) => kind === 'finished') < f.calls.map(([kind], index) => kind === 'begin' ? index : -1).filter((n) => n >= 0)[1])
    assert.equal(count(f, 'shell') + count(f, 'pty'), 0)
  } finally { await f.close() }
})

test('concurrent startup and busy-turn sends are rejected without double processes or replay', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('begin', gate.promise)
    const first = f.invoke(CHAT.submit, a, 'first')
    await sleep()
    await assert.rejects(f.invoke(CHAT.submit, a, 'second'), /正在准备启动/)
    assert.equal(count(f, 'adapter'), 0)
    gate.resolve(); await first
    await assert.rejects(f.invoke(CHAT.submit, a, 'third'), /正在工作/)
    assert.equal(count(f, 'adapter'), 1)
    assert.equal(count(f, 'send'), 1)
  } finally { gate.resolve(); await f.close() }
})

test('click stop during discovery cancels before spawn and never sends the draft', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('discover', gate.promise)
    const send = f.invoke(CHAT.submit, a, 'not sent')
    const rejected = assert.rejects(send, /启动已取消/)
    await sleep()
    const stop = f.invoke(CORE.stop, a)
    await sleep()
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    gate.resolve(); await rejected; await stop
    assert.equal(count(f, 'adapter'), 0)
    assert.equal(count(f, 'begin'), 0)
    assert.equal(f.disk(), '')
  } finally { gate.resolve(); await f.close() }
})

test('click stop during baseline waits for cleanup and cannot spawn after cancellation', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('begin', gate.promise)
    const send = f.invoke(CHAT.submit, a, 'not sent')
    const rejected = assert.rejects(send, /启动已取消/)
    await sleep()
    const stop = f.invoke(CORE.stop, a)
    gate.resolve(); await rejected; await stop
    assert.equal(count(f, 'adapter'), 0)
    assert.equal(count(f, 'send'), 0)
    assert.equal(count(f, 'finished'), 1)
  } finally { gate.resolve(); await f.close() }
})

test('permission decisions are task-scoped, boolean-only, single-use and entirely parameter-free on disk', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids
    await f.invoke(CHAT.submit, a, 'work a')
    await f.invoke(CHAT.submit, b, 'work b')
    f.adapters[0].permission('request-a', 'PRIVATE_TOOL_ARGUMENT --token PRIVATE_TOOL_SECRET')
    let state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'permission')
    assert.match(state.adapter.pending[0].detail, /PRIVATE_TOOL_ARGUMENT/)
    state.adapter.pending[0].detail = 'MUTATED'; state.adapter.pending.length = 0
    assert.equal((await f.invoke(CHAT.state, a)).adapter.pending.length, 1, 'state is a deep-enough snapshot')
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [{ id: a, count: 1, kind: 'permission' }])
    await assert.rejects(f.invoke(CHAT.decide, b, 'request-a', true), /没有仍有效/)
    await assert.rejects(f.invoke(CHAT.decide, a, 'request-a', 'true'), /授权操作无效/)
    await f.invoke(CHAT.decide, a, 'request-a', true)
    await assert.rejects(f.invoke(CHAT.decide, a, 'request-a', true), /没有仍有效|已结束/)
    assert.equal(count(f, 'decide'), 1)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'working')
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    assert.match(f.disk(), /请求授权/)
    assert.match(f.disk(), /发送允许授权/)
    assert.ok(!f.disk().includes('PRIVATE_TOOL_ARGUMENT'))
    assert.ok(!f.disk().includes('PRIVATE_TOOL_SECRET'))
    assert.ok(!f.disk().includes('request-a'))
  } finally { await f.close() }
})

test('deny/cancel/exit clear pending actions; completed and stale requests cannot be clicked', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'work')
    const adapter = f.adapters[0]
    adapter.permission('deny'); await f.invoke(CHAT.decide, a, 'deny', false)
    adapter.permission('cancel'); adapter.cancel('cancel')
    await assert.rejects(f.invoke(CHAT.decide, a, 'cancel', true), /没有仍有效|已结束/)
    adapter.permission('exited'); adapter.exit(9)
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'error')
    assert.equal(state.running, false)
    assert.equal(state.adapter.pending.length, 0)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    await assert.rejects(f.invoke(CHAT.decide, a, 'exited', true), /没有仍有效/)
    assert.equal(count(f, 'decide'), 1)
    assert.match(f.disk(), /发送拒绝授权/)
    assert.match(f.disk(), /取消授权请求/)
  } finally { await f.close() }
})

test('structured state/attention polling is memory-only and cannot spawn, discover, scan or flush', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.invoke(CHAT.submit, a, 'work')
    f.adapters[0].permission()
    const before = f.calls.length, disk = f.disk()
    f.wb.chats.flush = () => { throw Error('poll must not flush') }
    for (let i = 0; i < 10; i++) { await f.invoke(CHAT.state, a); await f.invoke(CHAT.attention); await f.invoke(CHAT.select, a) }
    assert.equal(f.calls.length, before)
    assert.equal(f.disk(), disk)
    f.wb.chats.flush = () => {}
  } finally { await f.close() }
})

test('task switches preserve the correct live process; terminal APIs cannot feed structured stdin or restart PTY', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids
    await f.invoke(CHAT.submit, a, 'task a')
    await f.invoke(CHAT.select, b)
    f.adapters[0].text('only task a'); f.adapters[0].end()
    assert.equal((await f.invoke(CHAT.state, b)).entries.length, 0)
    assert.equal((await f.invoke(CHAT.select, a)).entries.at(-1).text, 'only task a')
    await assert.rejects(f.invoke(CORE.input, a, 'Y\r'), /终端未运行/)
    await assert.rejects(f.invoke(CHAT.send, a, 'legacy cannot send'), /直属工具未运行/)
    await assert.rejects(f.invoke(CHAT.start, a), /旧终端/)
    assert.equal((await f.invoke(CORE.restart, a, 80, 24)).running, false)
    assert.equal(count(f, 'adapter'), 1)
    assert.equal(count(f, 'pty') + count(f, 'shell'), 0)
  } finally { await f.close() }
})

test('login requires genuine onLogin, is explicit, drops private messages and never replays on success', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'keep in draft')
    const adapter = f.adapters[0]; adapter.text('PRIVATE_INCOMPLETE_AUTH_TEXT'); adapter.login()
    await sleep()
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'login')
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [{ id: a, count: 1, kind: 'login' }])
    await assert.rejects(f.invoke(CHAT.submit, a, 'not replayed'), /先完成登录/)
    assert.equal(count(f, 'startLogin'), 0)
    await f.invoke(CHAT.login, a)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'logging-in')
    assert.equal(f.wb.activeCount(), 1)
    f.logins[0].done(true, 'PRIVATE_LOGIN_ACCOUNT PRIVATE_OAUTH_CODE')
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.equal(count(f, 'send'), 1)
    assert.equal(count(f, 'adapter'), 1)
    assert.ok(!f.disk().includes('PRIVATE_'))
    assert.match(f.disk(), /登录成功/)
    await f.invoke(CHAT.submit, a, 'explicit resend')
    assert.equal(count(f, 'send'), 2)
    assert.equal(count(f, 'adapter'), 2)
  } finally { await f.close() }
})

test('cancel login ignores synchronous and late OAuth completion, then disallows stale cancellation', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'draft'); f.adapters[0].login(); await sleep()
    await f.invoke(CHAT.login, a)
    await f.invoke(CHAT.cancelLogin, a)
    f.logins[0].done(true, 'PRIVATE_LATE_TOKEN')
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    assert.equal(count(f, 'stopLogin'), 1)
    assert.equal(count(f, 'send'), 1)
    await assert.rejects(f.invoke(CHAT.cancelLogin, a), /没有进行中的登录/)
    assert.ok(!f.disk().includes('PRIVATE_'))
  } finally { await f.close() }
})

test('cancel login while discovering prevents a late auth process from opening', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'draft'); f.adapters[0].login(); await sleep()
    f.gate('discover', gate.promise)
    const login = f.invoke(CHAT.login, a)
    const rejected = assert.rejects(login, /登录已取消/)
    await sleep()
    const stop = f.invoke(CHAT.cancelLogin, a)
    gate.resolve(); await rejected; await stop
    assert.equal(count(f, 'startLogin'), 0)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.equal(count(f, 'send'), 1)
  } finally { gate.resolve(); await f.close() }
})

test('provider/authentication/billing errors remain errors, not automatic login or successful final output', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'work')
    f.adapters[0].text('PRIVATE_FAILED_OUTPUT')
    f.adapters[0].notice('Claude 报告 API 或模型服务错误；供应商 401/403、配额或暂停计费；这不等于账号退出。')
    f.adapters[0].end()
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'error')
    assert.match(state.adapter.message, /不等于账号退出/)
    assert.equal(state.entries.filter((entry) => entry.kind === 'output').length, 0)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    await assert.rejects(f.invoke(CHAT.login, a), /没有可处理/)
    assert.equal(count(f, 'startLogin'), 0)
    assert.ok(!f.disk().includes('PRIVATE_FAILED_OUTPUT'))
  } finally { await f.close() }
})

test('normal exit and startup failures never auto-restart; old-generation callbacks cannot corrupt a new process', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'one')
    const old = f.adapters[0]; old.text('completed'); old.end(); old.exit(0)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.equal(count(f, 'adapter'), 1)
    await f.invoke(CHAT.submit, a, 'two')
    old.permission('late'); old.login(); old.text('PRIVATE_LATE_OUTPUT'); old.end()
    let state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'working')
    assert.equal(state.adapter.pending.length, 0)
    assert.equal(count(f, 'send'), 2)
    await f.invoke(CORE.stop, a)
    f.failDiscovery(Error('PRIVATE_DISCOVERY_DETAIL'))
    await assert.rejects(f.invoke(CHAT.submit, a, 'fail safely'), /无法启动 Claude/)
    state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'error')
    assert.ok(!state.adapter.message.includes('PRIVATE_'))
    assert.equal(count(f, 'shell') + count(f, 'pty'), 0)
    assert.ok(!f.disk().includes('PRIVATE_'))
  } finally { await f.close() }
})

test('remove during startup waits baseline cleanup, deletes only records and blocks late process creation', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('begin', gate.promise)
    const send = f.invoke(CHAT.submit, a, 'not sent')
    const rejected = assert.rejects(send, /启动已取消/)
    await sleep()
    f.decision(1)
    const remove = f.invoke(CORE.removeTask, a)
    await sleep(); gate.resolve(); await rejected; await remove
    assert.equal(count(f, 'adapter'), 0)
    assert.ok(f.calls.findIndex(([kind]) => kind === 'finished') < f.calls.findIndex(([kind]) => kind === 'removeArtifacts'))
    await assert.rejects(f.invoke(CHAT.state, a), /任务不存在/)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
  } finally { gate.resolve(); await f.close() }
})

test('remove and quit cancel login and clear permissions, retaining completed history until explicit removal', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids
    await f.invoke(CHAT.submit, a, 'task a'); f.adapters[0].text('completed reply'); f.adapters[0].end()
    await f.invoke(CHAT.submit, b, 'task b'); f.adapters[1].login(); await sleep(); await f.invoke(CHAT.login, b)
    f.decision(0)
    assert.equal(await f.exports.requestWorkbenchQuit(), false)
    assert.equal(count(f, 'stopLogin'), 0)
    f.decision(1)
    assert.equal(await f.exports.requestWorkbenchQuit(async () => false), false)
    assert.equal(count(f, 'stopLogin'), 0)
    assert.equal(await f.exports.requestWorkbenchQuit(), true)
    assert.equal(count(f, 'stopLogin'), 1)
    assert.ok(f.calls.findIndex(([kind]) => kind === 'disposeArtifacts') < f.calls.findIndex(([kind]) => kind === 'quit'))
    assert.ok(f.stored(a).some((entry) => entry.text === 'completed reply'))
    assert.equal(count(f, 'send'), 2)
  } finally { await f.close() }
})

test('shutdown during initial discovery fences future starts before disposing artifacts', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('discover', gate.promise)
    const submit = f.invoke(CHAT.submit, a, 'never sent')
    const rejected = assert.rejects(submit, /启动已取消/)
    await sleep()
    const shutdown = f.wb.shutdown()
    gate.resolve(); await rejected; await shutdown
    assert.equal(count(f, 'adapter'), 0)
    assert.equal(count(f, 'send'), 0)
    assert.equal(count(f, 'disposeArtifacts'), 1)
  } finally { gate.resolve(); await f.close() }
})

test('only trusted top-frame IPC may manage tasks; malformed text/ids/decisions fail closed', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    for (const [channel, args] of [[CHAT.submit, [a, 'x']], [CHAT.decide, [a, 'x', true]], [CHAT.login, [a]], [CHAT.cancelLogin, [a]], [CHAT.attention, []], [CHAT.quickTask, ['x']], [CHAT.detect, []]]) {
      await assert.rejects(f.invokeWith({ sender: {}, senderFrame: f.event.senderFrame }, channel, ...args), /IPC/)
      await assert.rejects(f.invokeWith({ sender: f.event.sender, senderFrame: { url: f.event.senderFrame.url } }, channel, ...args), /IPC/)
    }
    for (const value of ['', '\x1bY', 'a\rb', 'x'.repeat(32769)]) await assert.rejects(f.invoke(CHAT.submit, a, value))
    await assert.rejects(f.invoke(CHAT.submit, 'other-task', 'x'), /任务不存在/)
    f.navigate('https://untrusted.example/')
    await assert.rejects(f.invoke(CHAT.submit, a, 'x'), /IPC/)
    assert.equal(count(f, 'adapter'), 0)
    assert.equal(count(f, 'discover'), 0)
  } finally { await f.close() }
})

test('completed text persists with OAuth URLs and tokens removed, while raw notices never enter history', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'inspect https://login.example/authorize?code=PRIVATE_USER_CODE&state=PRIVATE_USER_STATE')
    f.adapters[0].text('done https://x.example/oauth?code=PRIVATE_REPLY_CODE sk-ant-PRIVATE_REPLY_TOKEN')
    f.adapters[0].notice('本轮可见文本已达到显示上限，PRIVATE_RAW_NOTICE')
    f.adapters[0].end()
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'ready')
    assert.ok(state.entries.some((entry) => entry.kind === 'output'))
    assert.ok(!f.disk().includes('PRIVATE_'))
    assert.equal(f.calls.find(([kind]) => kind === 'send')[2].includes('PRIVATE_USER_CODE'), true, 'only the literal authorized user request reaches CLI')
  } finally { await f.close() }
})

test('error notice followed by permission cancellation never restores working/ready or drops the error hint', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.invoke(CHAT.submit, a, 'work')
    const adapter = f.adapters[0]
    adapter.permission('pending-error')
    adapter.notice('Claude 标准输入已关闭，当前任务已停止。')
    adapter.cancel('pending-error')
    adapter.permission('late-error')
    adapter.end()
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'error')
    assert.equal(state.adapter.pending.length, 0)
    assert.match(state.adapter.message, /标准输入已关闭/)
    await assert.rejects(f.invoke(CHAT.decide, a, 'late-error', true), /没有仍有效/)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
  } finally { await f.close() }
})

test('permission queue counts unique live requests and never accepts cross-turn leftovers', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.invoke(CHAT.submit, a, 'work')
    const adapter = f.adapters[0]
    adapter.permission('one'); adapter.permission('one'); adapter.permission('two')
    assert.equal((await f.invoke(CHAT.attention))[0].count, 2)
    await f.invoke(CHAT.decide, a, 'one', false)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'permission')
    adapter.cancel('two'); adapter.text('final'); adapter.end(); adapter.end()
    await f.invoke(CHAT.submit, a, 'next turn')
    await assert.rejects(f.invoke(CHAT.decide, a, 'two', true), /没有仍有效/)
    assert.equal((await f.invoke(CHAT.state, a)).entries.filter((entry) => entry.kind === 'output').length, 1)
    assert.equal(count(f, 'decide'), 1)
  } finally { await f.close() }
})

test('stop while next turn awaits previous artifact finish sends no extra message or process', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; await f.invoke(CHAT.submit, a, 'one')
    f.gate('finish', gate.promise)
    f.adapters[0].text('final'); f.adapters[0].end()
    const submit = f.invoke(CHAT.submit, a, 'not sent')
    const rejected = assert.rejects(submit, /停止|未提交|未发送/)
    await sleep()
    const stop = f.invoke(CORE.stop, a)
    await sleep(); gate.resolve(); await rejected; await stop
    assert.equal(count(f, 'send'), 1)
    assert.equal(count(f, 'adapter'), 1)
    assert.equal(count(f, 'begin'), 1)
  } finally { gate.resolve(); await f.close() }
})

test('synchronous constructor exit cannot leave a phantom running adapter or submit a message', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    f.constructorHook((adapter) => adapter.exit(7))
    await assert.rejects(f.invoke(CHAT.submit, a, 'not sent'), /异常退出/)
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.running, false)
    assert.equal(state.adapter.phase, 'error')
    assert.equal(count(f, 'send'), 0)
    assert.equal(f.wb.activeCount(), 0)
    assert.equal(f.stored(a).length, 0)
  } finally { await f.close() }
})

test('failed login preserves a retryable request, never replays, and cannot overlap another task login', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids
    await f.invoke(CHAT.submit, a, 'a'); f.adapters[0].login(); await sleep()
    await f.invoke(CHAT.submit, b, 'b'); f.adapters[1].login(); await sleep()
    await f.invoke(CHAT.login, a)
    await assert.rejects(f.invoke(CHAT.login, b), /已有登录流程/)
    f.logins[0].done(false, 'PRIVATE_LOGIN_FAILURE_DETAIL')
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'login')
    assert.equal((await f.invoke(CHAT.attention)).length, 2)
    await f.invoke(CHAT.login, b)
    assert.equal(count(f, 'startLogin'), 2)
    assert.equal(count(f, 'send'), 2)
    assert.ok(!f.disk().includes('PRIVATE_'))
    assert.match(f.disk(), /登录未完成/)
  } finally { await f.close() }
})

test('remove confirmation cancel leaves work live; accepted remove ends requests and preserves working files', async () => {
  const f = fixture()
  try {
    const fs = require('node:fs'), path = require('node:path')
    const a = f.ids[0], workFile = path.join(f.wb.store.taskDirectory(a), 'result.txt')
    fs.writeFileSync(workFile, 'USER_WORK_FILE')
    await f.invoke(CHAT.submit, a, 'work')
    const adapter = f.adapters[0]; adapter.permission('remove-pending')
    f.decision(0); await f.invoke(CORE.removeTask, a)
    assert.equal((await f.invoke(CHAT.state, a)).running, true)
    assert.equal(count(f, 'stopAdapter'), 0)
    f.decision(1); await f.invoke(CORE.removeTask, a)
    assert.equal(fs.readFileSync(workFile, 'utf8'), 'USER_WORK_FILE')
    adapter.permission('late-after-remove'); adapter.login(); adapter.text('PRIVATE_AFTER_REMOVE'); adapter.end()
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    assert.equal(f.disk().includes(a), false)
    await assert.rejects(f.invoke(CHAT.decide, a, 'remove-pending', true), /任务不存在/)
    assert.ok(f.calls.findIndex(([kind]) => kind === 'finished') < f.calls.findIndex(([kind]) => kind === 'removeArtifacts'))
  } finally { await f.close() }
})

test('stop timeout retains the one process and blocks approvals, duplicate sends and fallback launch', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.invoke(CHAT.submit, a, 'work')
    const adapter = f.adapters[0]; adapter.permission('timeout-pending'); adapter.ignoreStop = true
    await assert.rejects(f.invoke(CORE.stop, a), /尚未退出/)
    await assert.rejects(f.invoke(CHAT.submit, a, 'no second process'), /正在准备或提交/)
    await assert.rejects(f.invoke(CHAT.decide, a, 'timeout-pending', true), /没有仍有效/)
    assert.equal((await f.invoke(CHAT.state, a)).running, false, 'stopping process is not presented as operational')
    assert.equal(f.wb.activeCount(), 1, 'slot retained until confirmed exit')
    assert.equal(count(f, 'adapter'), 1)
    assert.equal(count(f, 'send'), 1)
    adapter.exit(0)
    assert.equal(f.wb.activeCount(), 0)
  } finally { for (const adapter of f.adapters) adapter.exit(0); await f.close() }
})

test('unstarted login request can be explicitly canceled or stopped without opening native auth', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'first draft'); f.adapters[0].login(); await sleep()
    await f.invoke(CHAT.cancelLogin, a)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    assert.equal(count(f, 'startLogin'), 0)
    assert.equal(count(f, 'send'), 1)
    await f.invoke(CHAT.submit, a, 'explicit next draft'); f.adapters[1].login(); await sleep()
    await f.invoke(CORE.stop, a)
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.equal(count(f, 'startLogin'), 0)
    assert.equal(count(f, 'send'), 2)
    assert.match(f.disk(), /取消登录/)
  } finally { await f.close() }
})

test('structured adapter startup receives only the shared filtered Claude environment', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.invoke(CHAT.submit, a, 'work')
    assert.deepEqual(plain(f.adapters[0].options.env), { PATH: '/trusted/bin', SAFE_ENV: 'filtered' })
    assert.equal(count(f, 'claudeEnvironment'), 1)
    const envCall = f.calls.find(([kind]) => kind === 'claudeEnvironment')
    assert.equal(envCall[1], '/installed/claude')
    assert.equal(envCall[2], f.wb.store.taskDirectory(a))
  } finally { await f.close() }
})

test('no_credential with unknown auth state offers optional Claude login AND CC Switch cancel/fix/resend', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; f.authState('unknown')
    await f.invoke(CHAT.submit, a, 'draft'); f.adapters[0].login(); await sleep()
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'login')
    assert.match(state.adapter.message, /Claude 账号/)
    assert.match(state.adapter.message, /CC Switch/)
    assert.match(state.adapter.message, /点击取消/)
    assert.equal(count(f, 'authStatus'), 1)
    assert.equal(count(f, 'startLogin'), 0)
    for (let i = 0; i < 3; i++) { await f.invoke(CHAT.state, a); await f.invoke(CHAT.attention) }
    assert.equal(count(f, 'authStatus'), 1, 'polls never repeat CLI auth inspection')
    await f.invoke(CHAT.cancelLogin, a)
    await f.invoke(CHAT.submit, a, 'explicit resend after provider fix')
    assert.equal(count(f, 'send'), 2)
    assert.equal(count(f, 'startLogin'), 0)
  } finally { await f.close() }
})

test('auth status logged-in keeps missing-provider credentials as an actionable error, not account logout', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; f.authState('logged-in')
    await f.invoke(CHAT.submit, a, 'draft'); f.adapters[0].login(); await sleep()
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'error')
    assert.match(state.adapter.message, /safe auth status: logged-in/)
    assert.match(state.adapter.message, /供应商路由/)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    await assert.rejects(f.invoke(CHAT.login, a), /没有可处理/)
    assert.equal(count(f, 'startLogin'), 0)
    await f.invoke(CHAT.submit, a, 'explicit retry')
    assert.equal(count(f, 'send'), 2)
  } finally { await f.close() }
})

test('stop fences a delayed auth-status result and waits its bounded helper without creating a login request', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('auth', gate.promise)
    await f.invoke(CHAT.submit, a, 'draft'); f.adapters[0].login(); await sleep()
    const stop = f.invoke(CORE.stop, a)
    await sleep()
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    gate.resolve(); await stop
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'idle')
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
    assert.equal(count(f, 'startLogin'), 0)
    assert.equal(count(f, 'send'), 1)
    assert.ok(!f.disk().includes('需要登录'))
  } finally { gate.resolve(); await f.close() }
})

test('trusted provider status reasons survive turn-end/exit verbatim, without a second auth probe', async () => {
  const f = fixture()
  try {
    const a = f.ids[0], message = '当前模型服务拒绝访问（403）。请检查服务权限、模型访问权限及 CC Switch 配置。'
    await f.invoke(CHAT.submit, a, 'work')
    f.adapters[0].notice(message); f.adapters[0].end(); f.adapters[0].exit(0)
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'error')
    assert.equal(state.adapter.message, message)
    assert.equal(count(f, 'authStatus'), 0)
    assert.equal(count(f, 'startLogin'), 0)
    assert.deepEqual(plain(await f.invoke(CHAT.attention)), [])
  } finally { await f.close() }
})

test('native login safe callback feedback remains actionable in state but history contains only the outcome', async () => {
  const f = fixture()
  try {
    const a = f.ids[0], feedback = '本机 Claude 登录已完成；若仍是网关 401，请检查 CC Switch 路由与凭据。'
    await f.invoke(CHAT.submit, a, 'draft'); f.adapters[0].login(); await sleep(); await f.invoke(CHAT.login, a)
    f.logins[0].done(true, feedback)
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'idle')
    assert.ok(state.adapter.message.startsWith(feedback))
    assert.match(state.adapter.message, /草稿明确重发/)
    assert.equal(count(f, 'send'), 1)
    assert.equal(f.disk().includes(feedback), false)
    assert.match(f.disk(), /登录成功/)
  } finally { await f.close() }
})

test('turn is working before send, uses the user entry id and survives synchronous success then immediate exit', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    let accepted
    f.sendHook((adapter) => {
      accepted = plain(f.wb.sessions.get(a).turn)
      assert.equal(accepted.status, 'working')
      assert.equal(accepted.id, f.wb.chats.entries(a).at(-1).id)
      adapter.text('instant reply'); adapter.end(); adapter.exit(0)
    })
    await f.invoke(CHAT.submit, a, 'instant request')
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.running, false)
    assert.equal(state.adapter.phase, 'idle')
    assert.deepEqual(plain(state.adapter.turn), { id: accepted.id, status: 'succeeded' })
    assert.equal(state.entries.at(-1).text, 'instant reply')
    await f.invoke(CORE.stop, a)
    assert.deepEqual(plain((await f.invoke(CHAT.select, a)).adapter.turn), { id: accepted.id, status: 'succeeded' })
  } finally { await f.close() }
})

test('empty successful turn remains succeeded through duplicate end, exit errors, late login and stop', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'no text required')
    const adapter = f.adapters[0], id = (await f.invoke(CHAT.state, a)).adapter.turn.id
    adapter.end(); adapter.end()
    adapter.notice('Claude 进程已退出，当前轮次未正常完成。请检查 CLI 安装及 CC Switch / 模型服务配置，然后重新发送。')
    adapter.login(); await sleep(); adapter.exit(7)
    await f.invoke(CORE.stop, a)
    const state = await f.invoke(CHAT.state, a)
    assert.deepEqual(plain(state.adapter.turn), { id, status: 'succeeded' })
    assert.equal(state.entries.filter((entry) => entry.kind === 'output').length, 0)
  } finally { await f.close() }
})

test('each accepted turn gets a different user id and renderer snapshots cannot mutate the retained result', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'one')
    let state = await f.invoke(CHAT.state, a)
    const firstId = state.adapter.turn.id
    assert.equal(firstId, state.entries.find((entry) => entry.kind === 'user').id)
    state.adapter.turn.id = 'renderer-mutated'; state.adapter.turn.status = 'failed'
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: firstId, status: 'working' })
    f.adapters[0].end()
    await f.invoke(CHAT.submit, a, 'two')
    state = await f.invoke(CHAT.state, a)
    const secondId = state.adapter.turn.id
    assert.notEqual(secondId, firstId)
    assert.equal(secondId, state.entries.filter((entry) => entry.kind === 'user').at(-1).id)
    assert.equal(state.adapter.turn.status, 'working')
    f.adapters[0].end()
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: secondId, status: 'succeeded' })
    assert.equal(count(f, 'adapter'), 1)
  } finally { await f.close() }
})

test('busy and concurrently rejected submits never replace or fail the accepted working turn', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'first'); f.adapters[0].end()
    const first = plain((await f.invoke(CHAT.state, a)).adapter.turn)
    f.gate('begin', gate.promise)
    const next = f.invoke(CHAT.submit, a, 'accepted next')
    await sleep()
    await assert.rejects(f.invoke(CHAT.submit, a, 'concurrent rejected'), /正在准备或提交/)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), first)
    gate.resolve(); await next
    const second = plain((await f.invoke(CHAT.state, a)).adapter.turn)
    assert.notEqual(second.id, first.id)
    assert.equal(second.status, 'working')
    await assert.rejects(f.invoke(CHAT.submit, a, 'busy rejected'), /正在工作/)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), second)
    assert.equal(count(f, 'send'), 2)
  } finally { gate.resolve(); await f.close() }
})

test('startup, cancellation and failed discovery retain the previous completed turn until an actual submit', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'one'); f.adapters[0].end(); f.adapters[0].exit(0)
    const completed = plain((await f.invoke(CHAT.state, a)).adapter.turn)
    f.gate('discover', gate.promise)
    const next = f.invoke(CHAT.submit, a, 'canceled before send')
    const rejected = assert.rejects(next, /启动已取消/)
    await sleep()
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'starting')
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), completed)
    const stop = f.invoke(CORE.stop, a)
    gate.resolve(); await rejected; await stop
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), completed)
    f.failDiscovery(Error('discovery unavailable'))
    await assert.rejects(f.invoke(CHAT.submit, a, 'not accepted'), /无法启动 Claude/)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), completed)
    assert.equal(count(f, 'send'), 1)
  } finally { gate.resolve(); await f.close() }
})

test('a canceled first startup has no accepted turn', async () => {
  const f = fixture(), gate = deferred()
  try {
    const a = f.ids[0]; f.gate('discover', gate.promise)
    const next = f.invoke(CHAT.submit, a, 'not accepted')
    const rejected = assert.rejects(next, /启动已取消/)
    await sleep()
    assert.equal((await f.invoke(CHAT.state, a)).adapter.turn, undefined)
    const stop = f.invoke(CORE.stop, a)
    gate.resolve(); await rejected; await stop
    assert.equal((await f.invoke(CHAT.state, a)).adapter.turn, undefined)
    assert.equal(count(f, 'send'), 0)
  } finally { gate.resolve(); await f.close() }
})

test('failed turn remains readable after exit, repeated stop and provider-login cancellation', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'work')
    const id = (await f.invoke(CHAT.state, a)).adapter.turn.id
    f.adapters[0].notice('当前模型服务拒绝访问（403）。请检查服务权限、模型访问权限及 CC Switch 配置。')
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
    f.adapters[0].end(); f.adapters[0].exit(0)
    await f.invoke(CORE.stop, a); await f.invoke(CORE.stop, a)
    assert.deepEqual(plain((await f.invoke(CHAT.select, a)).adapter.turn), { id, status: 'failed' })
    await f.invoke(CHAT.submit, a, 'explicit retry')
    const retryId = (await f.invoke(CHAT.state, a)).adapter.turn.id
    f.adapters[1].login()
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: retryId, status: 'failed' })
    await sleep(); await f.invoke(CHAT.cancelLogin, a)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: retryId, status: 'failed' })
    assert.notEqual(id, retryId)
  } finally { await f.close() }
})

test('failed login, login retry and synchronous/late cancellation never erase or replace the failed turn', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'draft')
    const id = (await f.invoke(CHAT.state, a)).adapter.turn.id
    f.adapters[0].login(); await sleep(); await f.invoke(CHAT.login, a)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
    f.logins[0].done(false, 'safe login failure')
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
    await f.invoke(CHAT.login, a); await f.invoke(CHAT.cancelLogin, a)
    f.logins[1].done(true, 'late completion')
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.phase, 'idle')
    assert.deepEqual(plain(state.adapter.turn), { id, status: 'failed' })
    assert.equal(count(f, 'send'), 1)
  } finally { await f.close() }
})

test('successful native login keeps the failed request result until explicit resend accepts a new id', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'draft')
    const id = (await f.invoke(CHAT.state, a)).adapter.turn.id
    f.adapters[0].login(); await sleep(); await f.invoke(CHAT.login, a)
    f.logins[0].done(true, 'safe login completed')
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
    await f.invoke(CHAT.submit, a, 'explicit resend')
    const state = await f.invoke(CHAT.state, a)
    assert.notEqual(state.adapter.turn.id, id)
    assert.equal(state.adapter.turn.status, 'working')
    assert.equal(count(f, 'send'), 2)
  } finally { await f.close() }
})

test('unfinished zero/nonzero exit and explicit stop fail only the still-working turn', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids
    await f.invoke(CHAT.submit, a, 'zero exit'); await f.invoke(CHAT.submit, b, 'nonzero exit')
    const aId = (await f.invoke(CHAT.state, a)).adapter.turn.id, bId = (await f.invoke(CHAT.state, b)).adapter.turn.id
    f.adapters[0].exit(0); f.adapters[1].exit(9)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: aId, status: 'failed' })
    assert.deepEqual(plain((await f.invoke(CHAT.state, b)).adapter.turn), { id: bId, status: 'failed' })
    await f.invoke(CHAT.submit, a, 'stop incomplete')
    const nextId = (await f.invoke(CHAT.state, a)).adapter.turn.id
    await f.invoke(CORE.stop, a)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: nextId, status: 'failed' })
  } finally { await f.close() }
})

test('user history append/flush and adapter send failures retain a failed accepted turn without replay', async (t) => {
  for (const stage of ['append', 'flush', 'send']) await t.test(stage, async () => {
    const f = fixture()
    const append = f.wb.chats.append.bind(f.wb.chats), flush = f.wb.chats.flush.bind(f.wb.chats)
    try {
      const a = f.ids[0]
      if (stage === 'append') f.wb.chats.append = () => { throw Error('append failed') }
      if (stage === 'flush') f.wb.chats.flush = () => { throw Error('flush failed') }
      if (stage === 'send') f.sendHook(() => { throw Error('write failed') })
      await assert.rejects(f.invoke(CHAT.submit, a, 'accepted request'), /未能完成提交/)
      const state = await f.invoke(CHAT.state, a), turn = plain(state.adapter.turn)
      assert.equal(typeof turn.id, 'string'); assert.ok(turn.id)
      assert.equal(turn.status, 'failed')
      assert.equal(count(f, 'send'), stage === 'send' ? 1 : 0)
      f.wb.chats.append = append; f.wb.chats.flush = flush
      f.adapters[0].end(); f.adapters[0].exit(0)
      await f.invoke(CORE.stop, a)
      assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), turn)
    } finally { f.wb.chats.append = append; f.wb.chats.flush = flush; await f.close() }
  })
})

test('assistant history append/flush failures fail completion, even when the successful result has no text', async (t) => {
  for (const stage of ['append', 'flush', 'empty-flush']) await t.test(stage, async () => {
    const f = fixture()
    const append = f.wb.chats.append.bind(f.wb.chats), flush = f.wb.chats.flush.bind(f.wb.chats)
    try {
      const a = f.ids[0]
      await f.invoke(CHAT.submit, a, 'request')
      const id = (await f.invoke(CHAT.state, a)).adapter.turn.id
      if (stage !== 'empty-flush') f.adapters[0].text('reply')
      if (stage === 'append') f.wb.chats.append = () => { throw Error('append failed') }
      else f.wb.chats.flush = () => { throw Error('flush failed') }
      f.adapters[0].end()
      const state = await f.invoke(CHAT.state, a)
      assert.equal(state.adapter.phase, 'error')
      assert.match(state.adapter.message, /聊天记录保存失败/)
      assert.deepEqual(plain(state.adapter.turn), { id, status: 'failed' })
      f.wb.chats.append = append; f.wb.chats.flush = flush
      f.adapters[0].exit(0)
      assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
    } finally { f.wb.chats.append = append; f.wb.chats.flush = flush; await f.close() }
  })
})

test('permission response write failure marks the working turn failed without replacing its id', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'work')
    const id = (await f.invoke(CHAT.state, a)).adapter.turn.id
    f.adapters[0].permission('write-failure')
    f.adapters[0].decide = () => { throw Error('stdin write failed') }
    await assert.rejects(f.invoke(CHAT.decide, a, 'write-failure', true), /授权响应未能提交/)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
    await f.invoke(CORE.stop, a)
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id, status: 'failed' })
  } finally { await f.close() }
})

test('two task turns never mix through selection, failures, login cancellation and stale process callbacks', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids
    await f.invoke(CHAT.submit, a, 'a'); await f.invoke(CHAT.submit, b, 'b')
    const aId = (await f.invoke(CHAT.state, a)).adapter.turn.id, bId = (await f.invoke(CHAT.state, b)).adapter.turn.id
    assert.notEqual(aId, bId)
    await f.invoke(CHAT.select, b)
    f.adapters[0].end(); f.adapters[0].exit(0)
    assert.deepEqual(plain((await f.invoke(CHAT.state, b)).adapter.turn), { id: bId, status: 'working' })
    f.adapters[1].login(); await sleep(); await f.invoke(CHAT.login, b); await f.invoke(CHAT.cancelLogin, b)
    assert.deepEqual(plain((await f.invoke(CHAT.select, a)).adapter.turn), { id: aId, status: 'succeeded' })
    assert.deepEqual(plain((await f.invoke(CHAT.state, b)).adapter.turn), { id: bId, status: 'failed' })
    await f.invoke(CHAT.submit, a, 'next a')
    const nextA = plain((await f.invoke(CHAT.state, a)).adapter.turn)
    f.adapters[0].notice('stale failure'); f.adapters[0].login(); f.adapters[0].end()
    f.logins[0].done(true, 'stale login completion')
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), nextA)
    assert.deepEqual(plain((await f.invoke(CHAT.state, b)).adapter.turn), { id: bId, status: 'failed' })
    f.adapters[2].end()
    assert.deepEqual(plain((await f.invoke(CHAT.state, a)).adapter.turn), { id: nextA.id, status: 'succeeded' })
  } finally { await f.close() }
})

test('concrete provider 403 survives a later generic exit notice and process exit without another auth probe', async () => {
  const f = fixture()
  try {
    const a = f.ids[0], reason = '当前模型服务拒绝访问（403）。请检查服务权限、模型访问权限及 CC Switch 配置。'
    await f.invoke(CHAT.submit, a, 'work')
    const id = (await f.invoke(CHAT.state, a)).adapter.turn.id
    f.adapters[0].notice(reason)
    f.adapters[0].notice('Claude 输出在完整协议消息前中断。')
    f.adapters[0].notice('Claude 进程已退出，当前轮次未正常完成。请检查 CLI 安装及 CC Switch / 模型服务配置，然后重新发送。')
    f.adapters[0].exit(1)
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.message, reason)
    assert.equal(state.adapter.phase, 'error')
    assert.deepEqual(plain(state.adapter.turn), { id, status: 'failed' })
    assert.equal(count(f, 'authStatus'), 0)
    assert.equal(count(f, 'startLogin'), 0)
  } finally { await f.close() }
})

test('adapter extra-question refusal is nonfatal and can still end as a successful turn', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'work')
    f.adapters[0].notice('已拒绝额外问答、计划或工作区切换请求；当前界面仅支持一次性工具允许/拒绝。请在聊天中明确所需信息后重试。')
    assert.equal((await f.invoke(CHAT.state, a)).adapter.turn.status, 'working')
    assert.equal((await f.invoke(CHAT.state, a)).adapter.phase, 'working')
    f.adapters[0].text('completed'); f.adapters[0].end()
    const state = await f.invoke(CHAT.state, a)
    assert.equal(state.adapter.turn.status, 'succeeded')
    assert.equal(state.adapter.phase, 'ready')
    assert.equal(state.entries.at(-1).text, 'completed')
  } finally { await f.close() }
})

test('advanced start clearing the adapter still exposes the last accepted Claude turn', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    await f.invoke(CHAT.submit, a, 'completed Claude request'); f.adapters[0].end()
    await f.invoke(CORE.stop, a)
    const completed = plain((await f.invoke(CHAT.state, a)).adapter.turn)
    await f.invoke(CHAT.configure, process.execPath, [__filename])
    await assert.rejects(f.invoke(CHAT.start, a), /unexpected legacy PTY/)
    assert.equal(f.wb.sessions.get(a).adapter, undefined, 'advanced launch replaces the adapter, not the retained turn')
    const state = await f.invoke(CHAT.state, a)
    assert.deepEqual(plain(state.adapter.turn), completed)
    state.adapter.turn.status = 'failed'
    await f.invoke(CORE.stop, a)
    assert.deepEqual(plain((await f.invoke(CHAT.select, a)).adapter.turn), completed)
    assert.equal(count(f, 'send'), 1)
  } finally { await f.close() }
})
