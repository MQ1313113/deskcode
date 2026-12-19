const assert = require('node:assert/strict')
const { test, before } = require('node:test')
const path = require('node:path')
const vm = require('node:vm')
const { rolldown } = require('rolldown')

const repo = path.resolve(__dirname, '../..')
let storeCode
before(async () => {
  const bundle = await rolldown({
    input: path.join(repo, 'src/renderer/src/store.ts'),
    platform: 'node',
    external: (id) => id === './api' || id === 'zustand',
    resolve: { alias: { '@shared': path.join(repo, 'src/shared') } }
  })
  try { storeCode = (await bundle.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
  finally { await bundle.close() }
})

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function task(id = 'a', extra = {}) {
  return { id, cwd: '/offline/project', home: '/offline/project', group: '/offline/project', title: id, model: '', permissionMode: 'default', state: 'idle', source: 'desk', pinned: false, archived: false, unread: true, pendingCount: 0, createdAt: 1, updatedAt: 1, ...extra }
}
const clone = (value) => structuredClone(value)

async function fixture(initial = [task()]) {
  const events = new Map()
  const timers = new Map()
  let timerId = 0
  const f = { db: clone(initial), calls: [], createdId: 'created-task' }
  const api = {
    on: (name, handler) => events.set(name, handler),
    app: { info: async () => ({ version: '0.3.18', platform: 'linux', arch: 'x64', userData: '/offline', home: '/offline' }) },
    settings: { get: async () => ({ setupDone: true, notifySound: false, defaultPermissionMode: 'default', defaultModel: '' }) },
    update: { state: async () => null },
    env: { check: async () => ({ ready: true, items: [] }) },
    tasks: {
      list: async () => clone(f.db),
      pending: async () => [], commands: async () => [],
      runDir: async () => '/offline/project',
      history: async () => [], context: async () => null,
      send: async (...args) => { f.calls.push(['send', ...args]); return { ok: true } },
      create: async (p) => { f.calls.push(['create', p]); const item = task(p.id, { state: 'running' }); f.db.push(item); return { ok: true, task: clone(item) } }
    },
    projects: {
      isTrusted: async () => true, recent: async () => [],
      state: async () => ({ mine: [], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false })
    },
    services: { list: async () => ({ services: [], bg: [] }) },
    notify: { list: async () => [] },
    organize: { state: async () => null },
    models: { list: async () => ({ models: [], source: 'fallback', updatedAt: 0 }) },
    ui: { setActiveTask: async (id) => f.calls.push(['active', id]) },
    git: { info: async () => null },
    files: { outputs: async () => [] }
  }
  const module = { exports: {} }
  const document = {
    hidden: false, hasFocus: () => true, addEventListener() {},
    documentElement: { dataset: {}, classList: { toggle() {} } }
  }
  const context = vm.createContext({
    module, exports: module.exports,
    require: (id) => id === './api' ? { api, errMsg: (error) => String(error?.message || error) } : require(id),
    document, window: { addEventListener() {} }, console,
    crypto: { randomUUID: () => f.createdId }, performance: { now: () => 0 },
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id },
    clearTimeout: (id) => timers.delete(id)
  })
  vm.runInContext(storeCode, context, { filename: 'actual-renderer-store.cjs' })
  const store = module.exports.useStore
  await store.getState().init()
  if (initial.length) store.setState({ activeId: initial[0].id, view: 'task' })
  f.api = api
  f.store = store
  f.state = () => store.getState()
  f.current = (id = 'a') => f.state().tasks.find((t) => t.id === id)
  f.emit = (name, payload) => { assert.ok(events.has(name), `实际 store 应接线 ${name}`); events.get(name)(payload) }
  f.stateEvent = (state, pendingCount = 0, taskId = 'a') => f.emit('task:state', { taskId, state, pendingCount })
  f.flushTimeline = () => {
    for (const [id, timer] of [...timers]) if ([35, 85, 350, 1000].includes(timer.delay)) { timers.delete(id); timer.callback() }
  }
  f.pendingSend = async (text = '离线用户消息', images = [], files = []) => {
    const ack = deferred(), started = deferred()
    api.tasks.send = (...args) => { f.calls.push(['send', ...args]); started.resolve(); return ack.promise }
    const result = f.state().sendMessage(text, images, files)
    await started.promise
    return { ack, result }
  }
  f.pendingList = () => {
    const response = deferred()
    api.tasks.list = () => response.promise
    return { response, result: f.state().refreshTasks() }
  }
  return f
}

for (const [state, count] of [['idle', 0], ['running', 0], ['waiting', 2], ['error', 0]]) {
  test(`${state}-before-ack：权威状态及审批数量不被成功发送回执覆盖`, async () => {
    const f = await fixture()
    const send = await f.pendingSend()
    f.stateEvent(state, count)
    send.ack.resolve({ ok: true })
    assert.equal(await send.result, true)
    assert.equal(f.current().state, state)
    assert.equal(f.current().pendingCount, count)
    assert.equal(f.current().unread, false)
    assert.equal(f.state().followSendSeq, 1)
    assert.equal(f.state().timelines.a.filter((t) => t.kind === 'user').length, 1)
  })
}

test('正常 send：无新权威状态时成功回执补记 running，下一次 idle 事件恢复按钮', async () => {
  const f = await fixture()
  assert.equal(await f.state().sendMessage('正常发送', []), true)
  assert.equal(f.current().state, 'running')
  assert.equal(f.state().followSendSeq, 1)
  f.stateEvent('idle')
  assert.equal(f.current().state, 'idle')
})

test('等待审批时入队成功不误报 running，也不清除审批数量', async () => {
  const f = await fixture([task('a', { state: 'waiting', pendingCount: 2 })])
  assert.equal(await f.state().sendMessage('排队输入', []), true)
  assert.equal(f.current().state, 'waiting')
  assert.equal(f.current().pendingCount, 2)
})

test('result 只更新时间线，不假完成仍可能存在排队输入的任务', async () => {
  const f = await fixture()
  assert.equal(await f.state().sendMessage('第一轮', []), true)
  f.emit('task:event', { taskId: 'a', msg: { type: 'result', subtype: 'success', is_error: false, result: '本轮完成', duration_ms: 1, num_turns: 1 } })
  assert.equal(f.current().state, 'running')
  f.stateEvent('running')
  assert.equal(f.current().state, 'running')
  f.stateEvent('idle')
  assert.equal(f.current().state, 'idle')
})

for (const [oldState, newState] of [['running', 'idle'], ['idle', 'running']]) {
  test(`late-list-response：旧 ${oldState} 快照不能覆盖列表请求后收到的 ${newState}`, async () => {
    const f = await fixture([task('a', { state: oldState })])
    const list = f.pendingList()
    f.stateEvent(newState, newState === 'idle' ? 0 : 1)
    list.response.resolve([task('a', { state: oldState, pendingCount: 9 })])
    await list.result
    assert.equal(f.current().state, newState)
    assert.equal(f.current().pendingCount, newState === 'idle' ? 0 : 1)
  })
}

test('旧列表在 send 成功之后回包，不能回滚运行状态、已读标记或更新时间', async () => {
  const f = await fixture()
  const list = f.pendingList()
  assert.equal(await f.state().sendMessage('正常发送', []), true)
  const accepted = clone(f.current())
  list.response.resolve([task()])
  await list.result
  assert.deepEqual(clone(f.current()), accepted)
})

test('send 开始前发出的旧列表先回包，不阻止正常成功发送补记运行状态', async () => {
  const f = await fixture()
  const list = f.pendingList()
  const send = await f.pendingSend()
  list.response.resolve([task()])
  await list.result
  send.ack.resolve({ ok: true })
  assert.equal(await send.result, true)
  assert.equal(f.current().state, 'running')
})

test('send 期间新发起的权威列表已返回 idle，成功回执不能再改成 running', async () => {
  const f = await fixture()
  const send = await f.pendingSend()
  await f.state().refreshTasks()
  send.ack.resolve({ ok: true })
  assert.equal(await send.result, true)
  assert.equal(f.current().state, 'idle')
})

for (const returnOrder of ['new-first', 'old-first']) {
  test(`并发 list（${returnOrder}）：仅最新发起的列表生效，包括会话字段`, async () => {
    const f = await fixture()
    const older = f.pendingList(), newer = f.pendingList()
    const newTask = task('a', { state: 'idle', activeSessionId: 'session-b', title: '新标题' })
    if (returnOrder === 'new-first') {
      newer.response.resolve([newTask]); await newer.result
      older.response.resolve([task('a', { state: 'running', activeSessionId: 'session-a' })]); await older.result
    } else {
      older.response.resolve([task('a', { state: 'running', activeSessionId: 'session-a' })]); await older.result
      assert.equal(f.current().activeSessionId, undefined)
      newer.response.resolve([newTask]); await newer.result
    }
    assert.deepEqual(clone(f.current()), newTask)
  })
}

test('最新列表失败时旧列表仍不能覆盖现状；后续刷新可正常恢复', async () => {
  const f = await fixture()
  const older = f.pendingList(), newer = f.pendingList()
  const rejected = assert.rejects(newer.result, /offline failure/)
  newer.response.reject(new Error('offline failure'))
  await rejected
  older.response.resolve([task('a', { state: 'running' })]); await older.result
  assert.equal(f.current().state, 'idle')
  f.api.tasks.list = async () => [task('a', { state: 'running' })]
  await f.state().refreshTasks()
  assert.equal(f.current().state, 'running')
})

test('session replacement：发送未回包时新列表切换会话，旧回执不污染状态、时间线或阅读位置', async () => {
  const f = await fixture([task('a', { activeSessionId: 'session-a' })])
  f.store.setState({ jump: { taskId: 'a', q: '旧阅读位置', kind: 'text', seq: 1 } })
  const send = await f.pendingSend()
  f.db = [task('a', { activeSessionId: 'session-b' })]
  await f.state().refreshTasks()
  send.ack.resolve({ ok: true })
  assert.equal(await send.result, true)
  assert.equal(f.current().activeSessionId, 'session-b')
  assert.equal(f.current().state, 'idle')
  assert.equal(f.state().timelines.a, undefined)
  assert.equal(f.state().followSendSeq, 0)
  assert.equal(f.state().jump.q, '旧阅读位置')
})

test('session replacement A → B → A：即使会话 ID 回到原值也拒绝旧发送回执', async () => {
  const f = await fixture([task('a', { activeSessionId: 'session-a' })])
  const send = await f.pendingSend()
  for (const id of ['session-b', 'session-a']) {
    f.db = [task('a', { activeSessionId: id })]
    await f.state().refreshTasks()
  }
  send.ack.resolve({ ok: true })
  assert.equal(await send.result, true)
  assert.equal(f.current().state, 'idle')
  assert.equal(f.state().followSendSeq, 0)
  assert.equal(f.state().timelines.a, undefined)
})

test('旧会话列表晚到不能覆盖新会话或触发旧会话的上下文清理', async () => {
  const f = await fixture([task('a', { activeSessionId: 'session-a' })])
  const older = f.pendingList(), newer = f.pendingList()
  newer.response.resolve([task('a', { activeSessionId: 'session-b' })]); await newer.result
  f.store.setState({ context: { a: { sessionId: 'session-b', used: 42 } }, contextFull: { a: { sessionId: 'session-b', used: 42 } } })
  older.response.resolve([task('a', { activeSessionId: 'session-a', state: 'running' })]); await older.result
  assert.equal(f.current().activeSessionId, 'session-b')
  assert.equal(f.state().context.a.used, 42)
  assert.equal(f.state().contextFull.a.used, 42)
})

test('实际恢复成功在新 session 列表回包前就使旧发送回执失效', async () => {
  const f = await fixture([task('a', { activeSessionId: 'session-a' })])
  const send = await f.pendingSend()
  const replacementList = deferred(), listStarted = deferred()
  let listCalls = 0
  f.api.tasks.list = () => { if (++listCalls === 1) return Promise.resolve(clone(f.db)); listStarted.resolve(); return replacementList.promise }
  f.api.tasks.recover = async () => ({ ok: true })
  const recovery = f.state().recoverTask('a', 'fresh', 'session-a')
  await listStarted.promise
  send.ack.resolve({ ok: true }); assert.equal(await send.result, true)
  assert.equal(f.state().followSendSeq, 0)
  assert.equal(f.state().timelines.a?.some((t) => t.kind === 'user') ?? false, false)
  replacementList.resolve([task('a', { activeSessionId: 'session-b' })])
  assert.equal(await recovery, true)
  assert.equal(f.current().activeSessionId, 'session-b')
  assert.equal(f.current().state, 'idle')
})

test('用户消息排在 IPC 回包前的流输出之前，同次回执只回底一次并清除当前定位', async () => {
  const f = await fixture()
  f.store.setState({ jump: { taskId: 'a', q: '位置', kind: 'text', seq: 1 }, sessionJump: { taskId: 'a', seq: 1 } })
  const image = { mediaType: 'image/png', data: 'fake-offline-data', name: '附件.png', preview: 'blob:offline-preview' }
  const file = { path: '/offline/project/input.txt', name: 'input.txt' }
  const send = await f.pendingSend('用户输入', [image], [file])
  f.emit('task:event', { taskId: 'a', msg: { type: 'assistant', uuid: 'assistant-1', message: { id: 'msg-1', content: [{ type: 'text', text: '先于回执到达的输出' }] } } })
  f.stateEvent('idle')
  send.ack.resolve({ ok: true }); assert.equal(await send.result, true)
  const timeline = clone(f.state().timelines.a)
  assert.equal(timeline[0].kind, 'user')
  assert.equal(timeline[0].text, '用户输入')
  assert.deepEqual(timeline[0].images, ['blob:offline-preview'])
  assert.deepEqual(timeline[0].files, [file])
  assert.equal(timeline[1].kind, 'text')
  assert.equal(timeline[1].text, '先于回执到达的输出')
  assert.equal(f.state().followSendSeq, 1)
  assert.equal(f.state().jump, null)
  assert.equal(f.state().sessionJump, null)
  assert.equal(f.current().state, 'idle')
})

test('切换到其他任务后旧发送仍提交原任务消息，但不抢阅读位置或触发回底', async () => {
  const f = await fixture([task('a'), task('b')])
  const send = await f.pendingSend()
  f.store.setState({ activeId: 'b', jump: { taskId: 'b', q: '阅读', kind: 'text', seq: 1 } })
  f.stateEvent('idle')
  send.ack.resolve({ ok: true }); assert.equal(await send.result, true)
  assert.equal(f.state().activeId, 'b')
  assert.equal(f.state().followSendSeq, 0)
  assert.equal(f.state().jump.taskId, 'b')
  assert.equal(f.state().timelines.a[0].kind, 'user')
  assert.equal(f.current().state, 'idle')
})

for (const failure of ['rejected', 'not-ok', 'untrusted']) {
  test(`发送 ${failure}：返回 false，不插入消息、不回底、不清除草稿或改状态`, async () => {
    const f = await fixture()
    f.store.setState({ draft: { cwd: '/offline/draft', mode: 'default', model: 'draft-model' } })
    const draft = clone(f.state().draft)
    if (failure === 'untrusted') {
      f.api.projects.isTrusted = async () => false
      const result = f.state().sendMessage('保留输入', [])
      for (let i = 0; i < 8 && !f.state().trustPrompt; i++) await Promise.resolve()
      assert.ok(f.state().trustPrompt)
      f.state().trustPrompt.onCancel()
      assert.equal(await result, false)
    } else {
      const send = await f.pendingSend()
      if (failure === 'rejected') send.ack.reject(new Error('offline send failure'))
      else send.ack.resolve({ ok: false, error: 'offline not accepted' })
      assert.equal(await send.result, false)
    }
    assert.deepEqual(clone(f.state().draft), draft)
    assert.equal(f.current().state, 'idle')
    assert.equal(f.state().timelines.a, undefined)
    assert.equal(f.state().followSendSeq, 0)
  })
}

for (const eventState of ['idle', 'running', 'waiting']) {
  test(`新建任务 ${eventState}-before-create-ack：未知任务事件保留，用户消息仍在输出前`, async () => {
    const f = await fixture([])
    const ack = deferred(), started = deferred(), pendingList = deferred()
    f.api.tasks.create = (p) => { started.resolve(p); return ack.promise }
    f.api.tasks.list = () => pendingList.promise
    const result = f.state().startTask({ cwd: '/offline/project', text: '新建输入', images: [], files: [], mode: 'default', model: '' })
    const params = await started.promise
    assert.equal(f.state().view, 'new')
    f.stateEvent(eventState, eventState === 'waiting' ? 3 : 0, params.id)
    f.emit('task:event', { taskId: params.id, msg: { type: 'assistant', uuid: 'created-output', message: { id: 'msg-created', content: [{ type: 'text', text: '新建输出' }] } } })
    ack.resolve({ ok: true, task: task(params.id, { state: eventState === 'running' ? 'idle' : 'running' }) })
    assert.equal(await result, true)
    assert.equal(f.current(params.id).state, eventState)
    assert.equal(f.current(params.id).pendingCount, eventState === 'waiting' ? 3 : 0)
    assert.equal(f.state().view, 'task')
    assert.equal(f.state().activeId, params.id)
    f.flushTimeline()
    assert.equal(f.state().timelines[params.id][0].kind, 'user')
    assert.equal(f.state().timelines[params.id][1].kind, 'text')
    pendingList.resolve([])
    // 后续新刷新可以权威地删除任务；这里不依赖未 await 的后台刷新结果。
  })
}

test('新建期间先完成的列表含更新会话，新建回执不能回滚到旧会话或旧运行状态', async () => {
  const f = await fixture([])
  const ack = deferred(), started = deferred()
  f.api.tasks.create = (p) => { started.resolve(p); return ack.promise }
  const result = f.state().startTask({ cwd: '/offline/project', text: '新建', images: [], files: [], mode: 'default', model: '' })
  const params = await started.promise
  f.db = [task(params.id, { state: 'idle', activeSessionId: 'replacement' })]
  await f.state().refreshTasks()
  ack.resolve({ ok: true, task: task(params.id, { state: 'running' }) })
  assert.equal(await result, true)
  assert.equal(f.current(params.id).activeSessionId, 'replacement')
  assert.equal(f.current(params.id).state, 'idle')
})

test('旧列表缺少刚创建的任务：新建成功后晚到的响应不能删除新任务', async () => {
  const f = await fixture([])
  const old = f.pendingList()
  const followup = deferred(), newListStarted = deferred()
  f.api.tasks.list = () => { newListStarted.resolve(); return followup.promise }
  assert.equal(await f.state().startTask({ cwd: '/offline/project', text: '新建', images: [], files: [], mode: 'default', model: '' }), true)
  await newListStarted.promise
  old.response.resolve([]); await old.result
  assert.ok(f.current(f.createdId))
  assert.equal(f.current(f.createdId).state, 'running')
  followup.resolve(clone(f.db))
})

test('正常权威列表可以更新模型/会话并清除上下文，也可以删除未发生新更新的任务', async () => {
  const f = await fixture()
  f.store.setState({ context: { a: { sessionId: 'a', used: 42 } }, contextFull: { a: { sessionId: 'a', used: 42 } } })
  f.db = [task('a', { activeSessionId: 'new-session', model: 'new-model', state: 'running' })]
  await f.state().refreshTasks()
  assert.equal(f.current().activeSessionId, 'new-session')
  assert.equal(f.current().state, 'running')
  assert.equal(f.state().context.a, undefined)
  assert.equal(f.state().contextFull.a, undefined)
  f.db = []
  await f.state().refreshTasks()
  assert.equal(f.state().tasks.length, 0)
})

for (const sessions of [['session-b'], ['session-b', 'session-a']]) {
  test(`信任/运行目录预检期间会话替换 ${sessions.join(' → ')}：不向新会话发消息并返回 false 保留输入`, async () => {
    const f = await fixture([task('a', { activeSessionId: 'session-a' })])
    const directory = deferred(), started = deferred()
    f.api.tasks.runDir = () => { started.resolve(); return directory.promise }
    const result = f.state().sendMessage('仍在编辑的消息', [])
    await started.promise
    for (const session of sessions) {
      f.db = [task('a', { activeSessionId: session })]
      await f.state().refreshTasks()
    }
    directory.resolve('/offline/project')
    assert.equal(await result, false)
    assert.equal(f.calls.filter((call) => call[0] === 'send').length, 0)
    assert.equal(f.state().followSendSeq, 0)
    assert.equal(f.state().timelines.a, undefined)
    assert.match(f.state().toastMsg, /草稿已保留/)
  })
}

test('其他任务的新状态不会使本任务正常发送的回执失效', async () => {
  const f = await fixture([task('a'), task('b')])
  const send = await f.pendingSend()
  f.stateEvent('waiting', 3, 'b')
  send.ack.resolve({ ok: true }); assert.equal(await send.result, true)
  assert.equal(f.current('a').state, 'running')
  assert.equal(f.current('b').state, 'waiting')
  assert.equal(f.current('b').pendingCount, 3)
})

test('并发正常 send 的本地回执互不当成权威 idle，两个输入都接受后保持 running', async () => {
  const f = await fixture()
  const first = await f.pendingSend('第一条')
  const second = await f.pendingSend('第二条')
  first.ack.resolve({ ok: true }); assert.equal(await first.result, true)
  second.ack.resolve({ ok: true }); assert.equal(await second.result, true)
  assert.equal(f.current().state, 'running')
  assert.equal(f.state().followSendSeq, 2)
  assert.equal(f.state().timelines.a.filter((item) => item.kind === 'user').length, 2)
  f.stateEvent('idle')
  assert.equal(f.current().state, 'idle')
})

for (const failure of ['rejected', 'not-ok']) {
  test(`新建任务 ${failure}：不跳转、不登记成功任务，返回 false 保留输入`, async () => {
    const f = await fixture([])
    f.api.tasks.create = async () => { if (failure === 'rejected') throw new Error('offline create failure'); return { ok: false, error: 'offline not accepted' } }
    assert.equal(await f.state().startTask({ cwd: '/offline/project', text: '保留新建输入', images: [], files: [], mode: 'default', model: '' }), false)
    assert.equal(f.state().view, 'new')
    assert.equal(f.state().activeId, null)
    assert.equal(f.state().tasks.length, 0)
    assert.equal(f.state().followSendSeq, 0)
  })
}
