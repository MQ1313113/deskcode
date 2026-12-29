#!/usr/bin/env node
// node --test tests/history-pagination/message-identity.mjs
// 只在内存中用既有 TS5 编译当前真实函数/模块；不安装、不构建，不加载 Electron/SDK，不访问网络或模型。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(join(repo, 'package.json'))
let ts
for (const candidate of [process.env.DESKCODE_TEST_TYPESCRIPT, '/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js', 'typescript', resolve(dirname(process.execPath), '../lib/node_modules/typescript')].filter(Boolean)) {
  try {
    const compiler = requireRepo(candidate)
    if (/^5\./.test(compiler.version ?? '') && typeof compiler.transpileModule === 'function') { ts = compiler; break }
  } catch {}
}
assert.ok(ts, '需要既有 TypeScript 5 compiler API；绝不下载或安装依赖。可用 DESKCODE_TEST_TYPESCRIPT 指定路径。')
const plain = value => JSON.parse(JSON.stringify(value))
const noExternal = name => { throw new Error(`离线测试禁止外部依赖/网络/模型：${name}`) }
function compile(source, filename) {
  const result = ts.transpileModule(source, {
    fileName: filename, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }, reportDiagnostics: true
  })
  const errors = (result.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error)
  assert.equal(errors.length, 0, `${filename}: ${errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n')}`)
  return result.outputText
}
function moduleFrom(relative, imports = {}) {
  const filename = join(repo, relative), module = { exports: {} }
  vm.runInNewContext(compile(readFileSync(filename, 'utf8'), filename), {
    module, exports: module.exports, fetch: noExternal,
    require(name) { assert.ok(Object.hasOwn(imports, name), `禁止未授权导入：${name}`); return imports[name] }
  }, { filename, timeout: 5000 })
  return module.exports
}
const files = moduleFrom('src/shared/files.ts')
const attachments = moduleFrom('src/shared/attachments.ts', { './files': files })
const context = moduleFrom('src/shared/context.ts')
const effort = moduleFrom('src/shared/effort.ts')
const models = moduleFrom('src/shared/models.ts', { './effort': effort })
const permissions = moduleFrom('src/shared/permissions.ts')
const { TaskTurns } = moduleFrom('src/main/taskTurns.ts')
const { TimelineBuilder } = moduleFrom('src/shared/timeline.ts', { './attachments': attachments, './context': context })

// AST 提取而非复制生产实现；新增的引用没有替身时会直接失败，不悄悄导入 engine 的副作用。
const engineFile = join(repo, 'src/main/engine.ts')
const engineSource = readFileSync(engineFile, 'utf8')
const engineTree = ts.createSourceFile(engineFile, engineSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const functions = [
  'withTaskInput', 'buildContent', 'sanitizeFiles', 'createTask', 'taskEffort', 'validateEffortChoice',
  'createTaskUnlocked', 'sendMessage', 'sendMessageUnlocked', 'verifyAppliedEffort', 'pushUser', 'dispatchNext'
]
const variables = ['pathKey', 'fileSummary', 'MEMORY_LABEL']
function declaration(name, isFunction) {
  const nodes = engineTree.statements.filter(node => isFunction
    ? ts.isFunctionDeclaration(node) && node.name?.text === name
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === name))
  assert.equal(nodes.length, 1, `必须从当前源码唯一提取 ${name}`)
  return nodes[0].getText(engineTree)
}
const engineCode = compile([
  ...variables.map(name => declaration(name, false)), ...functions.map(name => declaration(name, true)),
  `globalThis.realEngine = { ${functions.join(', ')} };`
].join('\n'), engineFile)

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const rawModels = [{ value: 'offline-model', displayName: '离线模型', supportsEffort: true, supportedEffortLevels: ['high', 'medium'] }]
function fixture(options = {}) {
  const f = { minted: [], enqueued: [], inputs: [], archived: [], syncs: [], metadata: new Map(), updates: [], logs: [], events: [], retired: [], starts: [], resolved: [] }
  const runtimes = new Map(), modeSwitching = new Set(), inputEpochs = new Map(), switching = new Set()
  const initialId = options.id ?? 'offline-task'
  function runtime(id, cwd = '/offline/project', mode = 'default', model = 'offline-model') {
    const turns = new TaskTurns(), enqueue = turns.enqueue.bind(turns)
    turns.enqueue = item => { enqueue(item); f.enqueued.push(item) }
    const rt = {
      taskId: id, cwd, sessionId: `session:${id}`, abort: new AbortController(), effort: options.effort ?? '', model,
      mode, modelContext: { fp: 'offline-fingerprint' }, serviceActions: 0, manualCompact: false,
      turns, pending: new Map(), pendingWrites: new Set(), attached: new Map(), idleTimer: null,
      input: { push: message => f.inputs.push(message) },
      q: {
        supportedModels: async () => rawModels,
        getSettings: async () => ({ applied: { effort: options.applied ?? 'high' } }),
        supportedCommands: async () => [{ name: 'compact' }], ...options.query
      }
    }
    Object.defineProperty(rt, 'queuedInputs', { get: () => turns.count })
    return rt
  }
  const sandbox = {
    module: { exports: {} }, exports: {}, Error, Date, setTimeout, clearTimeout, fetch: noExternal, require: noExternal,
    process: { platform: process.platform }, normalize: files.normalize, baseNameOf: files.baseNameOf,
    MAX_ATTACHMENTS: attachments.MAX_ATTACHMENTS, buildAttachmentBlock: attachments.buildAttachmentBlock,
    ...effort, ...models, ...permissions,
    randomUUID() { const id = randomUUID(); f.minted.push(id); return id },
    statSync(path) { if (path === '/offline/missing') throw new Error('ENOENT'); return { size: 123, isDirectory: () => false } },
    runtimes, modeSwitching, inputEpochs, switching, inputLocks: new Map(),
    runtimeActive: rt => runtimes.get(rt.taskId) === rt && !rt.retired && !rt.abort.signal.aborted,
    resolveForTask: (...args) => f.resolved.push(args),
    upsertTaskMeta(id, patch) { f.updates.push({ id, patch }); f.metadata.set(id, { ...f.metadata.get(id), ...patch }) },
    getTaskMeta: id => f.metadata.get(id),
    oplog: (...args) => f.logs.push(args), syncState: rt => f.syncs.push(rt),
    rememberAttached() {}, saveConversationEvent: (_rt, message) => f.archived.push(message),
    assertDir(cwd) { if (!cwd || options.badDir) throw new Error('目录不可用，本条消息未发送。') },
    isDir: cwd => !!cwd && !options.badDir, isTrusted: () => !options.untrusted,
    projectPrefs: () => ({ dir: options.dirMode ?? 'shared', memory: 'off' }), isBroadDir: () => false,
    async createTaskDir(cwd) { return { cwd: `${cwd}/task-dir`, mode: 'folder', warning: options.warning } },
    trustPath() {}, touchProject() {},
    async startRuntime(id, cwd, resume, mode, model) {
      f.starts.push({ id, cwd, resume, mode, model })
      if (options.startError) throw options.startError
      const rt = runtime(id, cwd, mode, model); runtimes.set(id, rt); return rt
    },
    taskItem: id => ({ id, cwd: f.metadata.get(id)?.cwd, title: f.metadata.get(id)?.title }),
    retireRuntime(rt, reason) { rt.retired = true; f.retired.push({ rt, reason }); if (runtimes.get(rt.taskId) === rt) runtimes.delete(rt.taskId) },
    emit: (channel, data) => f.events.push({ channel, data }), bgEndForTask() {}, stateOf: () => ({ status: 'idle' }),
    findClaude: async () => ({ path: '/offline/claude-not-executed' }), resolveClaudeConnection: async () => ({}),
    captureResolvedModelContext: () => ({ fp: options.changedConnection ? 'changed' : 'offline-fingerprint' }),
    isTaskBusy: id => !!runtimes.get(id)?.turns.turnActive, noteConnectionChange() {},
    findSession: async () => ({ cwd: '/offline/project', createdAt: 1 }), sessionOf: id => id, mapMoved: cwd => cwd,
    samePath: (a, b) => a === b, getSettings: () => ({ defaultPermissionMode: 'default' }), movedNote: () => undefined,
    listModels: async () => ({ source: 'cli', models: models.toEntries(rawModels) }), ...options.globals
  }
  vm.runInNewContext(engineCode, sandbox, { filename: engineFile, timeout: 5000 })
  const rt = runtime(initialId)
  if (options.existing !== false) runtimes.set(initialId, rt)
  f.metadata.set(initialId, { cwd: rt.cwd, effort: rt.effort, model: rt.model, permissionMode: 'default' })
  return Object.assign(f, { engine: sandbox.realEngine, sandbox, runtimes, modeSwitching, inputEpochs, switching, rt })
}
function assertIdentity(f, receipt, index = 0) {
  assert.match(receipt, uuidPattern)
  const queued = f.enqueued[index]
  assert.ok(queued, '必须实际入队，而不是仅生成回执')
  assert.equal(receipt, queued.uuid)
  assert.equal(receipt, queued.message.uuid)
  assert.equal(f.minted.filter(id => id === receipt).length, 1)
  return queued
}
function assertUnsent(f) {
  assert.equal(f.enqueued.length, 0)
  assert.equal(f.inputs.length, 0)
  assert.equal(f.archived.length, 0)
  assert.equal(f.syncs.length, 0)
  assert.equal(f.logs.some(row => row[1] === 'message.send'), false)
}
const createParams = (extra = {}) => ({ id: 'new-task', cwd: '/offline/project', text: '第一条消息', images: [], files: [], permissionMode: 'default', model: 'offline-model', ...extra })

// 使用真实 h 封装和真实 create/send handler，但不执行 registerIpc 的其它 Electron 注册。
const indexFile = join(repo, 'src/main/index.ts')
const indexTree = ts.createSourceFile(indexFile, readFileSync(indexFile, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
const register = indexTree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'registerIpc')
assert.ok(register?.body, '必须存在真实 registerIpc')
const ipcStatements = []
for (const name of ['h', 'tasks:create', 'tasks:send']) {
  const matches = register.body.statements.filter(node => name === 'h'
    ? ts.isVariableStatement(node) && node.declarationList.declarations.some(d => ts.isIdentifier(d.name) && d.name.text === 'h')
    : ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(indexTree) === 'h'
      && ts.isStringLiteral(node.expression.arguments[0]) && node.expression.arguments[0].text === name)
  assert.equal(matches.length, 1, `必须从当前源码唯一提取 IPC ${name}`)
  ipcStatements.push(matches[0].getText(indexTree))
}
const ipcCode = compile(ipcStatements.join('\n'), indexFile)
function ipc(engine) {
  const handlers = new Map()
  vm.runInNewContext(ipcCode, {
    engine, fetch: noExternal, require: noExternal,
    ipcMain: { handle(channel, handler) { assert.equal(handlers.has(channel), false); handlers.set(channel, handler) } }
  }, { filename: indexFile, timeout: 5000 })
  return (channel, ...args) => handlers.get(channel)({ sender: 'offline-event-not-an-argument' }, ...args)
}

test('真实 pushUser 返回实际 enqueue.uuid/message.uuid，派发及归档仍为同一身份', async t => {
  t.diagnostic(`既有 TypeScript ${ts.version}；真实 AST 函数 + TaskTurns + IPC + TimelineBuilder；全程离线。`)
  const f = fixture(), receipt = await f.engine.pushUser(f.rt, '身份一致', [])
  const queued = assertIdentity(f, receipt)
  assert.equal(f.minted.length, 1)
  assert.equal(f.inputs[0], queued.message)
  assert.equal(f.archived[0].uuid, receipt)
  assert.equal(f.archived[0].session_id, f.rt.sessionId)
  assert.equal(f.syncs.length, 1)
})

test('相同文本多次 pushUser：排队时即返回各自 UUID，后续派发不换 ID', async () => {
  const f = fixture()
  const first = await f.engine.pushUser(f.rt, '完全相同文本', [])
  const second = await f.engine.pushUser(f.rt, '完全相同文本', [])
  assertIdentity(f, first, 0); const queued = assertIdentity(f, second, 1)
  assert.notEqual(first, second)
  assert.equal(f.inputs.length, 1, '第二条在真实 TaskTurns 中等待第一条 result')
  assert.equal(f.rt.turns.queuedCount, 1)
  assert.equal(f.rt.turns.finish({ uuid: 'result-one', user_message_uuid: first }).accepted, true)
  f.engine.dispatchNext(f.rt)
  assert.equal(f.inputs[1], queued.message)
  assert.equal(f.archived[1].uuid, second)
})

test('带图片/文件和压缩标志的消息仍返回同一入队 ID，保留真实内容构造', async () => {
  const f = fixture(), images = [{ mediaType: 'image/png', data: 'OFFLINE_IMAGE' }]
  const fileList = [{ path: '/offline/report.txt', name: 'report.txt', size: 123 }]
  f.rt.manualCompact = true
  const id = await f.engine.pushUser(f.rt, '附件正文', images, fileList)
  const queued = assertIdentity(f, id)
  assert.equal(queued.files, fileList); assert.equal(queued.compact, true)
  assert.deepEqual(plain(queued.message.message.content.slice(0, 2)), [
    { type: 'text', text: '附件正文' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'OFFLINE_IMAGE' } }
  ])
  assert.match(queued.message.message.content[2].text, /report\.txt/)
})

for (const [name, configure, pattern] of [
  ['权限切换', f => f.modeSwitching.add(f.rt.taskId), /权限模式正在切换/],
  ['已退休', f => { f.rt.retired = true }, /会话已关闭/],
  ['已中止', f => f.rt.abort.abort(), /会话已关闭/],
  ['正在停止', f => { f.rt.stopping = true }, /本条消息未发送/],
  ['runtime 已被替换', f => f.runtimes.set(f.rt.taskId, {}), /本条消息未发送/]
]) {
  test(`真实 pushUser ${name}拒绝：不生成回执、不入队/派发/归档`, async () => {
    const f = fixture(); configure(f)
    await assert.rejects(f.engine.pushUser(f.rt, '禁止送出', []), pattern)
    assertUnsent(f); assert.equal(f.minted.length, 0)
  })
}

for (const [name, query, applied, pattern] of [
  ['实际推理强度不一致', {}, 'medium', /实际应用 medium/],
  ['旧 CLI 缺少核验接口', { getSettings: undefined }, 'high', /无法核验实际推理强度/],
  ['核验接口失败', { getSettings: async () => { throw new Error('PRIVATE_CONFIG_MUST_NOT_LEAK') } }, 'high', /无法核验 Claude Code 实际推理强度/]
]) {
  test(`真实 verifyAppliedEffort ${name}：失败不发送、不泄漏配置、不伪造 ID`, async () => {
    const f = fixture({ effort: 'high', query, applied })
    await assert.rejects(f.engine.pushUser(f.rt, '禁止送出', []), error => pattern.test(error.message) && !error.message.includes('PRIVATE_CONFIG'))
    assertUnsent(f); assert.equal(f.minted.length, 0)
    assert.equal(f.updates.length, 0)
  })
}

for (const [name, mutate] of [
  ['权限切换', f => f.modeSwitching.add(f.rt.taskId)],
  ['停止', f => { f.rt.stopping = true }],
  ['退休', f => { f.rt.retired = true }],
  ['中止', f => f.rt.abort.abort()],
  ['替换 runtime', f => f.runtimes.set(f.rt.taskId, {})]
]) {
  test(`真实推理核验等待期间${name}：await 后二次检查仍不发送`, async () => {
    const gate = deferred(), entered = deferred()
    const f = fixture({ effort: 'high', query: { getSettings: async () => { entered.resolve(); return gate.promise } } })
    const pending = f.engine.pushUser(f.rt, '禁止竞态送出', [])
    const rejected = assert.rejects(pending, /权限模式正在切换|本条消息未发送/)
    await entered.promise; mutate(f); gate.resolve({ applied: { effort: 'high' } })
    await rejected; assertUnsent(f); assert.equal(f.minted.length, 0)
  })
}

test('真实 createTask（含输入锁）返回首条实际入队 UUID，并保留 task/warning', async () => {
  const f = fixture({ existing: false, dirMode: 'folder', warning: '离线目录警告' })
  const receipt = await f.engine.createTask(createParams())
  assertIdentity(f, receipt.messageId)
  assert.equal(receipt.task.id, 'new-task'); assert.equal(receipt.task.cwd, '/offline/project/task-dir')
  assert.equal(receipt.warning, '离线目录警告')
  assert.notEqual(receipt.messageId, receipt.task.id)
  assert.equal(f.starts.length, 1); assert.equal(f.inputs[0].uuid, receipt.messageId)
})

test('真实 createTask 自动任务 ID 和首条消息 UUID 分别生成且不混用', async () => {
  const f = fixture({ existing: false }), receipt = await f.engine.createTask(createParams({ id: undefined }))
  assert.match(receipt.task.id, uuidPattern); assertIdentity(f, receipt.messageId)
  assert.notEqual(receipt.task.id, receipt.messageId); assert.equal(f.minted.length, 2)
})

test('真实 createTask 核验失败：retire 原 runtime，向上传递失败而非成功 messageId', async () => {
  const f = fixture({ existing: false, effort: 'high', applied: 'medium' })
  await assert.rejects(f.engine.createTask(createParams({ effort: 'high' })), /实际应用 medium/)
  assertUnsent(f); assert.equal(f.minted.length, 0)
  assert.equal(f.retired.length, 1); assert.equal(f.runtimes.has('new-task'), false)
  assert.equal(f.events.some(event => event.channel === 'tasks:changed'), true)
})

for (const [name, options, params, pattern] of [
  ['权限非法', {}, { permissionMode: 'fake-mode' }, /无效的权限模式/],
  ['目录不可信', { untrusted: true }, {}, /UNTRUSTED/],
  ['启动失败', { startError: new Error('离线启动失败') }, {}, /离线启动失败/]
]) {
  test(`真实 createTask ${name}失败：不发送，不创建消息 ID`, async () => {
    const f = fixture({ existing: false, ...options })
    await assert.rejects(f.engine.createTask(createParams(params)), pattern)
    assertUnsent(f); assert.equal(f.minted.length, 0)
  })
}

test('真实 sendMessage/Unlocked（含输入锁）透传 pushUser UUID，续接启动路径同样透传', async () => {
  for (const existing of [true, false]) {
    const f = fixture({ existing })
    const id = await f.engine.sendMessage(f.rt.taskId, '普通发送', [])
    assertIdentity(f, id); assert.equal(f.inputs[0].uuid, id)
    assert.equal(f.starts.length, existing ? 0 : 1)
  }
})

test('同任务并发 sendMessage 相同文本：输入锁保留两条各自入队 ID，不重发旧消息', async () => {
  const f = fixture()
  const ids = await Promise.all([f.engine.sendMessage(f.rt.taskId, '重复文本', []), f.engine.sendMessage(f.rt.taskId, '重复文本', [])])
  ids.forEach((id, i) => assertIdentity(f, id, i))
  assert.equal(new Set(ids).size, 2); assert.equal(f.enqueued.length, 2); assert.equal(f.inputs.length, 1)
})

test('真实 sendMessage 核验失败不发送，sendMessageUnlocked 清理 manualCompact 并保留错误', async () => {
  const f = fixture({ effort: 'high', applied: 'medium' })
  await assert.rejects(f.engine.sendMessage(f.rt.taskId, '普通发送', []), /实际应用 medium/)
  assertUnsent(f); assert.equal(f.minted.length, 0)
  await assert.rejects(f.engine.sendMessageUnlocked(f.rt.taskId, '/compact', [], [], true), /实际应用 medium/)
  assert.equal(f.rt.manualCompact, false); assertUnsent(f); assert.equal(f.minted.length, 0)
})

test('真实 sendMessage 会话切换/停止 epoch/连接变化忙碌检查保持拒绝且不伪造 UUID', async () => {
  const switching = fixture(); switching.switching.add(switching.rt.taskId)
  await assert.rejects(switching.engine.sendMessage(switching.rt.taskId, '禁止', []), /正在切换会话/)
  assertUnsent(switching); assert.equal(switching.minted.length, 0)
  const epoch = fixture(); epoch.inputEpochs.set(epoch.rt.taskId, 1)
  await assert.rejects(epoch.engine.sendMessageUnlocked(epoch.rt.taskId, '禁止', [], [], false, 0), /任务已被停止/)
  assertUnsent(epoch); assert.equal(epoch.minted.length, 0)
  const changed = fixture({ changedConnection: true, globals: { isTaskBusy: () => true } })
  await assert.rejects(changed.engine.sendMessage(changed.rt.taskId, '禁止', []), /配置已变更/)
  assertUnsent(changed); assert.equal(changed.minted.length, 0)
})

test('真实 create/send IPC + 真实 engine 全链路：成功回执等于实际 enqueue.message.uuid', async () => {
  const f = fixture({ existing: false }), invoke = ipc(f.engine)
  const created = await invoke('tasks:create', createParams())
  assert.equal(created.ok, true); assertIdentity(f, created.messageId, 0)
  const sent = await invoke('tasks:send', created.task.id, '第二条', [], [])
  assert.equal(sent.ok, true); assertIdentity(f, sent.messageId, 1)
  assert.notEqual(sent.messageId, created.messageId)
  assert.equal(f.inputs.length, 1, 'IPC 的排队回执不是模型完成回执')
})

test('真实 IPC h 去除 Electron event，create/send 原样转发参数及成功 ID，无另造 UUID', async () => {
  const params = createParams(), images = [{ mediaType: 'image/png', data: 'OFFLINE' }], fileList = [{ path: '/offline/file' }]
  const task = { id: 'created' }, createId = randomUUID(), sendId = randomUUID(), seen = []
  const invoke = ipc({
    async createTask(...args) { seen.push(args); return { task, warning: '保留警告', messageId: createId } },
    async sendMessage(...args) { seen.push(args); return sendId }
  })
  const created = await invoke('tasks:create', params), sent = await invoke('tasks:send', 'created', '正文', images, fileList)
  assert.deepEqual(plain(created), { ok: true, task, warning: '保留警告', messageId: createId })
  assert.deepEqual(plain(sent), { ok: true, messageId: sendId })
  assert.equal(seen[0].length, 1); assert.equal(seen[0][0], params)
  assert.equal(seen[1].length, 4); assert.equal(seen[1][0], 'created'); assert.equal(seen[1][1], '正文')
  assert.equal(seen[1][2], images); assert.equal(seen[1][3], fileList)
})

test('真实 create/send IPC 失败：ok:false 且无 messageId，Error/字符串错误均不伪造身份', async () => {
  for (const failure of [Object.assign(new Error('发送前检查失败'), { messageId: '伪造错误身份' }), '原样字符串错误']) {
    const invoke = ipc({ async createTask() { throw failure }, async sendMessage() { throw failure } })
    for (const [channel, args] of [['tasks:create', [createParams()]], ['tasks:send', ['task', '正文', []]]]) {
      const receipt = await invoke(channel, ...args)
      assert.deepEqual(plain(receipt), { ok: false, error: typeof failure === 'string' ? failure : failure.message })
      assert.equal(Object.hasOwn(receipt, 'messageId'), false)
    }
  }
})

test('真实 create/send IPC 遇到真实推理核验失败：不发送且失败回执没有 messageId', async () => {
  for (const channel of ['tasks:create', 'tasks:send']) {
    const f = fixture({ effort: 'high', applied: 'medium' }), invoke = ipc(f.engine)
    const receipt = channel === 'tasks:create'
      ? await invoke(channel, createParams({ effort: 'high' })) : await invoke(channel, f.rt.taskId, '禁止', [])
    assert.equal(receipt.ok, false); assert.match(receipt.error, /实际应用 medium/)
    assert.equal(Object.hasOwn(receipt, 'messageId'), false); assertUnsent(f); assert.equal(f.minted.length, 0)
  }
})

test('真实共享 TimelineBuilder.addUser 第五参数保持后端 UUID，历史回放采用同一 ID', async () => {
  const f = fixture(), images = [{ mediaType: 'image/png', data: 'OFFLINE_IMAGE' }]
  const fileList = [{ path: '/offline/report.txt', name: 'report.txt', size: 123 }]
  const id = await f.engine.pushUser(f.rt, '用户正文', images, fileList), queued = assertIdentity(f, id)
  const ts = 1700000000000, live = new TimelineBuilder(), history = new TimelineBuilder({ history: true })
  const imageUrls = ['data:image/png;base64,OFFLINE_IMAGE']
  live.addUser('用户正文', imageUrls, fileList, ts, id)
  assert.equal(history.apply({ ...queued.message, timestamp: new Date(ts).toISOString() }), true)
  assert.equal(live.items[0].id, queued.message.uuid); assert.equal(history.items[0].id, id)
  const visible = item => ({ kind: item.kind, id: item.id, text: item.text, images: item.images, ts: item.ts,
    files: item.files?.map(file => ({ path: file.path, name: file.name })) })
  // 存档附件解析本来就只恢复 path/name/isDir/inline，不要求无关 size 元数据往返相等。
  assert.deepEqual(plain(visible(live.items[0])), plain(visible(history.items[0])))
  assert.equal(live.items[0].files, fileList); assert.equal(live.items[0].images, imageUrls)
  const before = live.items[0]
  live.addNotice('info', '不改变用户身份')
  assert.equal(live.items[0], before); assert.equal(live.items[0].id, id)
})

test('真实共享 addUser 同文本不同稳定 ID 不混同，兼容旧四参数及显式 undefined 默认 ID', () => {
  const live = new TimelineBuilder(), a = randomUUID(), b = randomUUID()
  live.addUser('相同文本', [], [], 42, a); live.addUser('相同文本', [], [], 43, b)
  assert.deepEqual(Array.from(live.items, item => item.id), [a, b])
  assert.deepEqual(Array.from(live.items, item => item.ts), [42, 43])
  const old = live.items
  live.addUser('旧调用', [], [], 44); live.addUser('省略第五参数', [], [], 45, undefined); live.addUser('默认参数')
  assert.notEqual(live.items, old); assert.equal(old.length, 2)
  assert.equal(new Set(Array.from(live.items, item => item.id)).size, 5)
  for (const item of live.items.slice(2)) { assert.equal(typeof item.id, 'string'); assert.ok(item.id.startsWith('u')); assert.ok(item.id.length > 1) }
  assert.equal(live.items[2].files, undefined)
})
