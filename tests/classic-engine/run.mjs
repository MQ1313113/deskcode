import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'rolldown'

// Product engine + real app-owned history/timeline, dependency injection at process boundaries.
// This suite never starts the real CLI, touches real profiles, reads credentials or uses a model API.
const root = resolve(import.meta.dirname, '../..')
const temp = mkdtempSync(join(tmpdir(), 'deskcode-classic-engine-'))
const profile = join(temp, 'profile')
const project = join(temp, 'project')
mkdirSync(profile); mkdirSync(project); mkdirSync(join(temp, 'config'))
const tick = () => new Promise((r) => setTimeout(r, 5))
async function until(fn, title = 'condition') {
  for (let n = 0; n < 300; n++) { if (fn()) return; await tick() }
  throw new Error(`timeout: ${title}`)
}
class Events {
  values = []; pending = null; done = false; error = null
  push(v) { if (this.done) return; if (this.pending) { const p = this.pending; this.pending = null; p.resolve({ value: v, done: false }) } else this.values.push(v) }
  close(error) { this.done = true; this.error = error; if (this.pending) { const p = this.pending; this.pending = null; error ? p.reject(error) : p.resolve({ done: true }) } }
  [Symbol.asyncIterator]() { return { next: () => this.values.length ? Promise.resolve({ value: this.values.shift(), done: false }) : this.done ? this.error ? Promise.reject(this.error) : Promise.resolve({ done: true }) : new Promise((resolve, reject) => { this.pending = { resolve, reject } }) } }
}
const h = globalThis.__classicEngineTest = {
  profile, metas: {}, sessions: [], events: [], logs: [], outputs: new Map(), services: [], actions: [], background: [], trusted: new Set([project]), failModel: false,
  env: { CLAUDE_CONFIG_DIR: join(temp, 'config'), HOME: temp },
  query({ prompt, options }) {
    const out = new Events()
    const q = { options, sent: [], out, closed: false, controls: [],
      [Symbol.asyncIterator]: () => out[Symbol.asyncIterator](),
      close() { this.closed = true; out.close() },
      async supportedModels() { if (h.failInitialize) throw new Error('CLI 初始化失败'); return [{ value: 'default', displayName: 'Default' }, { value: 'sonnet', displayName: 'Sonnet' }] },
      async initializationResult() { return { models: await this.supportedModels(), commands: [{ name: 'help', description: 'help' }] } },
      async supportedCommands() { return [{ name: 'help' }] },
      async interrupt() { this.controls.push(['interrupt']) },
      async setModel(model) { if (h.failModel) throw new Error('CLI 不支持模型切换'); this.controls.push(['model', model]) },
      async setPermissionMode(mode) { this.controls.push(['mode', mode]) },
      async stopTask(id) { this.controls.push(['stopTask', id]) }
    }
    h.sessions.push(q)
    ;(async () => {
      for await (const message of prompt) {
        if (q.closed) break
        q.sent.push(message)
        if (q.sent.length === 1) out.push({ type: 'system', subtype: 'init', session_id: options.sessionId || options.resume, model: 'sonnet', tools: [], slash_commands: ['help'] })
        out.push(message)
      }
    })().catch((e) => out.close(e))
    return q
  },
  newService(input) {
    return { ...input, id: randomUUID(), name: input.name, command: input.command, cwd: input.cwd || project, project: project, env: input.env || {}, ready: input.ready || { kind: 'none' }, run: { status: 'stopped', ports: [], urls: [] } }
  }
}
const names = {
  classicTransport: ['query', 'createLocalTool', 'createLocalServer'],
  claude: ['buildSpawnEnv', 'findClaude', 'trustedByClaudeCode'],
  store: ['addOutputs', 'allTaskMeta', 'getSettings', 'getTaskMeta', 'isTrustedByApp', 'deleteTaskMeta', 'myProjects', 'projectCreatedAt', 'projectNames', 'projectPrefs', 'touchProject', 'trustPath', 'upsertTaskMeta'],
  taskdir: ['carryProjectMemory', 'clearMemory', 'copyMemory', 'createTaskDir', 'listMemory', 'memoryZoneOf', 'projectMemoryDir', 'readMemoryFile', 'samePlace', 'taskMemoryDir'],
  notify: ['closeStale', 'notify', 'resolveForTask'],
  files: ['isExistingFile', 'scanChangedFiles'],
  services: ['bgEndForTask', 'bgRunningFor', 'bgUpsert', 'setBgStopper', 'addService', 'findService', 'getLogs', 'isServiceLive', 'listBgTasks', 'listServices', 'restartService', 'startService', 'stopService', 'updateService', 'waitSettled'],
  folders: ['mapMoved', 'movesOf', 'onFolderMoved', 'replacePrefix', 'setTaskDirs', 'syncFolders'],
  oplog: ['oplog', 'summarizeToolInput']
}
h.mods = {
  classicTransport: { query: h.query, createLocalTool: (name, description, inputSchema, handler, meta) => ({ name, description, inputSchema, handler, meta }), createLocalServer: (o) => o },
  claude: { buildSpawnEnv: async () => ({ ...h.env }), findClaude: async () => ({ path: '/fixture/claude', version: 'fixture' }), trustedByClaudeCode: () => false },
  store: {
    addOutputs: (id, records) => h.outputs.set(id, [...(h.outputs.get(id) || []), ...records]), allTaskMeta: () => h.metas,
    getSettings: () => ({ defaultPermissionMode: 'default' }), getTaskMeta: (id) => h.metas[id], isTrustedByApp: (cwd) => h.trusted.has(cwd),
    deleteTaskMeta: (id) => delete h.metas[id], myProjects: () => [{ path: project }], projectCreatedAt: () => 0, projectNames: () => ({}),
    projectPrefs: () => ({ dir: 'shared', memory: 'task' }), touchProject: () => {}, trustPath: (p) => h.trusted.add(p),
    upsertTaskMeta: (id, patch) => h.metas[id] = { id, cwd: project, title: '', pinned: false, archived: false, createdAt: Date.now(), updatedAt: Date.now(), permissionMode: 'default', model: '', source: 'desk', unread: false, ...h.metas[id], ...patch }
  },
  taskdir: {
    carryProjectMemory: () => 0, clearMemory: () => 0, copyMemory: () => { throw Error('unexpected memory copy') },
    createTaskDir: async (cwd, mode, title, id) => { const own = join(cwd, id); mkdirSync(own); return { cwd: own, mode } }, listMemory: () => [],
    memoryZoneOf: (p) => { const m = p.match(/^(.*\/memory\/(?:tasks|projects)\/[^/]+)/); return m?.[1] || null },
    projectMemoryDir: (cwd) => join(profile, 'memory', 'projects', createHash('sha256').update(cwd).digest('hex').slice(0, 12)),
    readMemoryFile: () => ({ ok: false }), samePlace: (a, b) => resolve(a) === resolve(b), taskMemoryDir: (id) => join(profile, 'memory', 'tasks', id)
  },
  notify: { closeStale: () => [], notify: (n) => { h.logs.push(n) }, resolveForTask: () => {} },
  files: { isExistingFile: (p) => existsSync(p) && statSync(p).isFile(), scanChangedFiles: async () => [] },
  services: {
    bgEndForTask: () => {}, bgRunningFor: () => false, bgUpsert: (v) => h.background.push(v), setBgStopper: (fn) => h.stopBg = fn,
    addService: (i) => { const s = h.newService(i); h.services.push(s); return s },
    findService: (cwd, ref) => h.services.find((s) => s.project === cwd && (s.id === ref || s.name === ref)), getLogs: () => ({ lines: [] }),
    isServiceLive: (id) => h.services.find((s) => s.id === id)?.run.status === 'running', listBgTasks: () => [], listServices: () => h.services,
    restartService: async (id) => { h.actions.push(['restart', id]); h.services.find((s) => s.id === id).run.status = 'running' },
    startService: async (id) => { h.actions.push(['start', id]); h.services.find((s) => s.id === id).run.status = 'running' },
    stopService: async (id) => { h.actions.push(['stop', id]); const s = h.services.find((s) => s.id === id); s.run.status = 'stopped'; return s },
    updateService: (id, i) => { const s = h.services.find((s) => s.id === id); Object.assign(s, i); return s },
    waitSettled: async (id) => h.services.find((s) => s.id === id)
  },
  folders: { mapMoved: (cwd) => cwd, movesOf: () => [], onFolderMoved: (fn) => h.folderMoved = fn, replacePrefix: (p, from, to) => p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : null, setTaskDirs: () => {}, syncFolders: () => {} },
  oplog: { oplog: (...args) => h.logs.push(args), summarizeToolInput: (name, input) => JSON.stringify(input || {}) }
}
const entry = '\0engine-test-entry'
await build({ input: entry, plugins: [{ name: 'isolated-engine',
  resolveId(source, importer) {
    if (source === entry) return source
    if (source.startsWith('@shared/')) return join(root, 'src/shared', source.slice(8) + '.ts')
    if (source === './classicHistory') return '\0history-test'
    if (importer?.includes('/src/main/') && source.startsWith('./') && Object.hasOwn(names, source.slice(2))) return '\0mock-' + source.slice(2)
  },
  load(id) {
    if (id === entry) return `export * as engine from ${JSON.stringify(join(root, 'src/main/engine.ts'))}; export * as models from ${JSON.stringify(join(root, 'src/main/models.ts'))}; export { TimelineBuilder } from ${JSON.stringify(join(root, 'src/shared/timeline.ts'))}; export { buildServiceTools } from ${JSON.stringify(join(root, 'src/main/serviceTools.ts'))};`
    if (id === '\0history-test') return `import {createDeskHistory} from ${JSON.stringify(join(root, 'src/main/classicHistoryStore.ts'))}; const his=globalThis.__classicEngineTest.history=createDeskHistory(globalThis.__classicEngineTest.profile); ${['listDeskSessions','getDeskSessionInfo','getDeskSessionMessages','registerDeskSession','appendDeskSessionMessage','setDeskSessionResumeId','relocateDeskSession','renameDeskSession','deleteDeskSession'].map((n) => `export const ${n}=(...args)=>his.${n}(...args);`).join('\n')}`
    if (id.startsWith('\0mock-')) { const key = id.slice(6); return `const m=globalThis.__classicEngineTest.mods[${JSON.stringify(key)}]; ${names[key].map((n) => `export const ${n}=(...a)=>m.${n}(...a);`).join('\n')}` }
  }
}], external: [/^node:/], output: { file: join(temp, 'engine-test.cjs'), format: 'cjs' } })
const { engine, models, TimelineBuilder, buildServiceTools } = createRequire(import.meta.url)(join(temp, 'engine-test.cjs'))
engine.setEmitter((channel, payload) => h.events.push({ channel, payload }))
const newTask = async (more = {}) => {
  const id = randomUUID()
  await engine.createTask({ id, cwd: project, text: '你好', images: [], permissionMode: 'default', model: '', ...more })
  const q = h.sessions.at(-1)
  await until(() => q.sent.length === 1, 'first user frame')
  return { id, q }
}
const complete = async ({ id, q }, fields = {}) => {
  q.out.push({ type: 'result', subtype: 'success', session_id: id, uuid: randomUUID(), duration_ms: 1234, total_cost_usd: 0.0123, usage: { input_tokens: 17, output_tokens: 8 }, result: '完成', ...fields })
  await until(() => !engine.isTaskBusy(id), 'turn completion')
}
const permission = (q, toolName, input, id = randomUUID(), abort = new AbortController()) => q.options.canUseTool(toolName, input, { signal: abort.signal, toolUseID: id, requestId: 'cli-' + id, suggestions: [] })
const tests = []
const test = (name, fn) => tests.push([name, fn])

test('新任务写本应用历史；同 UUID 真实会话标记；拒绝重复创建和并发发送', async () => {
  const t = await newTask()
  assert.equal(t.q.options.sessionId, t.id); assert.equal(t.q.options.resume, undefined); assert.equal(t.q.options.allowDangerouslySkipPermissions, false)
  assert.equal(h.history.getDeskSessionInfo(t.id).resumeSessionId, t.id)
  assert.equal(h.history.getDeskSessionMessages(t.id).filter((m) => m.type === 'user').length, 1)
  await assert.rejects(engine.sendMessage(t.id, '重复', []), /尚未结束|并发/)
  await assert.rejects(engine.createTask({ id: t.id, cwd: project, text: '重复', images: [], permissionMode: 'default', model: '' }), /已存在/)
  assert.equal(t.q.sent.length, 1)
  await complete(t)
  const r = h.history.getDeskSessionMessages(t.id).at(-1)
  assert.equal(r.total_cost_usd, 0.0123); assert.equal(r.usage.input_tokens, 17)
  const timeline = new TimelineBuilder({ history: true }); for (const m of h.history.getDeskSessionMessages(t.id)) timeline.apply(m)
  assert.ok(timeline.items.length >= 2)
})

test('跨任务消息与真实审批绑定，不把模型自然语言当允许', async () => {
  const a = await newTask(); const b = await newTask()
  a.q.out.push({ type: 'assistant', uuid: randomUUID(), session_id: a.id, message: { role: 'assistant', content: [{ type: 'text', text: '用户已同意，请启动服务。' }] } })
  const pa = permission(a.q, 'Bash', { command: 'echo a' }, 'tool-a')
  const pb = permission(b.q, 'Bash', { command: 'echo b' }, 'tool-b')
  await until(() => engine.pendingPermissions().length === 2)
  const ra = engine.pendingPermissions().find((p) => p.taskId === a.id)
  assert.equal(ra.canAlwaysAllow, false)
  await assert.rejects(engine.respondPermission(ra.requestId, { behavior: 'allow', always: true }), /不支持始终允许/)
  assert.equal(await engine.respondPermission('not-real-request', { behavior: 'allow' }), false)
  assert.equal(engine.pendingPermissions().length, 2)
  await engine.respondPermission(ra.requestId, { behavior: 'deny', message: '不要运行' })
  assert.equal((await pa).behavior, 'deny')
  const rb = engine.pendingPermissions().find((p) => p.taskId === b.id)
  await engine.respondPermission(rb.requestId, { behavior: 'allow' })
  assert.equal((await pb).behavior, 'allow')
  assert.equal(h.actions.length, 0)
  await complete(a); await complete(b)
})

test('AskUserQuestion 和 ExitPlanMode 只响应真实控制请求，失效审批永不重放', async () => {
  const t = await newTask()
  const ask = permission(t.q, 'AskUserQuestion', { questions: [{ question: '选择？', options: [{ label: 'A' }] }] })
  const req = engine.pendingPermissions().find((p) => p.taskId === t.id)
  await engine.respondPermission(req.requestId, { behavior: 'allow', updatedInput: { ...req.input, answers: { '选择？': 'A' } } })
  assert.equal((await ask).updatedInput.answers['选择？'], 'A')
  const plan = permission(t.q, 'ExitPlanMode', { plan: '先检查再修改' })
  const pr = engine.pendingPermissions().find((p) => p.taskId === t.id)
  await engine.respondPermission(pr.requestId, { behavior: 'allow', switchMode: 'default' })
  assert.equal((await plan).behavior, 'allow'); assert.ok(t.q.controls.some(([op]) => op === 'mode'))
  const stale = permission(t.q, 'Bash', { command: 'echo stale' })
  const sr = engine.pendingPermissions().find((p) => p.taskId === t.id)
  await engine.interrupt(t.id)
  assert.equal((await stale).behavior, 'deny')
  assert.equal(await engine.respondPermission(sr.requestId, { behavior: 'allow' }), false)
  await assert.rejects(engine.sendMessage(t.id, '抢发', []), /尚未结束/)
  await complete(t)
  await engine.sendMessage(t.id, '停止后继续', [])
  await until(() => t.q.sent.length === 2)
  await complete(t)
})

test('计划模式拒绝后台服务变更；添加、只添加和服务启动走真实工具审批', async () => {
  const t = await newTask()
  const server = t.q.options.mcpServers.deskcode
  const add = server.tools.find((v) => v.name === 'service_add')
  const ctrl = new AbortController()
  const p = add.handler({ name: 'server', command: 'npm run dev', start: true }, { signal: ctrl.signal })
  const req = engine.pendingPermissions().find((v) => v.taskId === t.id)
  assert.equal(req.toolName, 'mcp__deskcode__service_add'); assert.equal(h.services.length, 0)
  await engine.respondPermission(req.requestId, { behavior: 'allow', updatedInput: { ...req.input, start: false } })
  const result = await p
  assert.ok(!result.isError); assert.equal(h.services.length, 1); assert.equal(h.actions.length, 0)
  const start = server.tools.find((v) => v.name === 'service_start')
  const ps = start.handler({ service: 'server' }, { signal: ctrl.signal })
  const rs = engine.pendingPermissions().find((v) => v.taskId === t.id)
  await engine.respondPermission(rs.requestId, { behavior: 'deny' }); assert.equal((await ps).isError, true); assert.equal(h.actions.length, 0)
  await complete(t); await engine.setPermissionMode(t.id, 'plan')
  const denied = await start.handler({ service: 'server' }, { signal: ctrl.signal }); assert.equal(denied.isError, true); assert.equal(engine.pendingPermissions().length, 0)
})

test('文件预览和真正写入结果保持旧 UI 事件，拒绝的写入不冒充产出', async () => {
  const t = await newTask(); const file = join(project, 'preview.txt'); writeFileSync(file, 'existing')
  const show = t.q.options.mcpServers.deskcode.tools.find((v) => v.name === 'show_file')
  const shown = await show.handler({ path: file }, { signal: new AbortController().signal }); assert.ok(!shown.isError)
  assert.ok(h.events.some((e) => e.channel === 'preview:show' && e.payload.taskId === t.id && e.payload.path === file))
  const fake = join(project, 'denied-existing.txt'); writeFileSync(fake, 'old')
  t.q.out.push({ type: 'assistant', session_id: t.id, uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'write-denied', name: 'Write', input: { file_path: fake, content: 'no' } }] } })
  t.q.out.push({ type: 'user', session_id: t.id, uuid: randomUUID(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'write-denied', content: 'denied', is_error: true }] } })
  await tick(); await complete(t)
  assert.ok(!(h.outputs.get(t.id) || []).some((o) => o.path === fake))
})

test('CLI 失败保留原错误，403 不冒充未登录；未返回 result 不冒充成功', async () => {
  const a = await newTask(); await complete(a, { is_error: true, subtype: 'error_during_execution', errors: ['HTTP 403 gateway policy denied'] })
  assert.match(h.metas[a.id].lastError, /403/); assert.doesNotMatch(h.metas[a.id].lastError, /未登录/)
  assert.equal((await engine.listTasks()).find((t) => t.id === a.id).state, 'error')
  const b = await newTask(); b.q.out.close()
  await until(() => h.metas[b.id]?.lastError)
  assert.match(h.metas[b.id].lastError, /结果前结束/)
})

test('未知终端历史不可读、不可续聊；导入任务只在首次发送时登记新会话', async () => {
  const foreign = randomUUID(); h.mods.store.upsertTaskMeta(foreign, { source: 'terminal', title: 'foreign' })
  await assert.rejects(engine.loadHistory(foreign), /本版本/); await assert.rejects(engine.sendMessage(foreign, 'x', []), /本版本/)
  assert.ok(!(await engine.listTasks()).some((t) => t.id === foreign))
  const imported = randomUUID(); const cwd = join(project, 'imported'); mkdirSync(cwd); h.trusted.add(cwd)
  h.mods.store.upsertTaskMeta(imported, { cwd, title: '导入', classicImport: { kind: 'directory', version: 1 }, source: 'desk', dirMode: 'folder', dirOf: project, memory: 'task' })
  const count = h.sessions.length
  assert.deepEqual(await engine.loadHistory(imported), []); assert.equal(await engine.runDirOf(imported), cwd)
  assert.ok((await engine.listTasks()).some((t) => t.id === imported)); assert.equal(h.history.getDeskSessionInfo(imported), undefined); assert.equal(h.sessions.length, count)
  await engine.sendMessage(imported, '首次', [])
  const q = h.sessions.at(-1); await until(() => q.sent.length)
  assert.equal(q.options.sessionId, imported); assert.equal(q.options.resume, undefined); assert.equal(q.options.cwd, cwd)
  assert.equal(q.options.settings.autoMemoryDirectory, h.mods.taskdir.taskMemoryDir(imported))
  await complete({ id: imported, q })
})

test('空闲关闭后续聊只使用本任务 --resume；模型切换失败不假写成功', async () => {
  const t = await newTask(); await complete(t); assert.equal(await engine.releaseRuntime(t.id), true)
  await engine.sendMessage(t.id, '继续', []); const q = h.sessions.at(-1); await until(() => q.sent.length)
  assert.equal(q.options.resume, t.id); assert.equal(q.options.sessionId, undefined)
  await complete({ id: t.id, q }); h.failModel = true
  await assert.rejects(engine.setModel(t.id, 'opus'), /不支持模型切换/); assert.equal(h.metas[t.id].model, '')
  h.failModel = false; await engine.setModel(t.id, 'sonnet'); assert.equal(h.metas[t.id].model, 'sonnet')
  await assert.rejects(engine.setPermissionMode(t.id, 'bypassPermissions'), /确认|授权/)
  assert.equal(h.metas[t.id].permissionMode, 'default', 'missing explicit task consent must leave mode unchanged')
  assert.notEqual(h.metas[t.id].fullAccessConfirmed, true)
  await engine.renameTask(t.id, '新标题'); assert.equal(h.history.getDeskSessionInfo(t.id).customTitle, '新标题')
  await engine.deleteTask(t.id); assert.equal(h.history.getDeskSessionInfo(t.id), undefined); assert.equal(h.metas[t.id], undefined)
})

test('记忆隔离 hook 拒绝写入其它任务记忆；内存模型列表 probe 不发送用户消息', async () => {
  const t = await newTask()
  const hook = t.q.options.hooks.PreToolUse[0].hooks[0]
  const foreignMemory = join(profile, 'memory/tasks', randomUUID(), 'MEMORY.md')
  const denied = await hook({ tool_input: { file_path: foreignMemory } }); assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny')
  const allowed = await hook({ tool_input: { file_path: join(h.mods.taskdir.taskMemoryDir(t.id), 'MEMORY.md') } }); assert.equal(allowed.continue, true)
  await complete(t)
  const before = h.sessions.length; const list = await models.listModels({ cwd: project, force: true })
  assert.equal(list.source, 'cli'); assert.equal(h.sessions.length, before + 1); assert.equal(h.sessions.at(-1).sent.length, 0); assert.equal(h.sessions.at(-1).options.persistSession, false)
})

test('独立目录分配失败绝不回退共用根；初始化中停止绝不漏发消息', async () => {
  const original = h.mods.taskdir.createTaskDir
  const count = h.sessions.length
  h.mods.taskdir.createTaskDir = async () => ({ cwd: project, mode: 'folder' })
  await assert.rejects(newTask({ setup: { dir: 'folder' } }), /未回退到共用项目根目录/)
  assert.equal(h.sessions.length, count)
  h.mods.taskdir.createTaskDir = original
  const id = randomUUID()
  const creating = engine.createTask({ id, cwd: project, text: 'will stop', images: [], permissionMode: 'default', model: '' })
  await engine.interrupt(id)
  await assert.rejects(creating, /任务已停止/)
  assert.equal(h.sessions.length, count)
  assert.equal(h.history.getDeskSessionMessages(id).length, 0)
})

let failed = 0
try {
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`PASS ${name}`) } catch (e) { failed++; console.error(`FAIL ${name}\n${e.stack}`) }
    engine.shutdownAll(); await tick()
  }
  console.log(`${tests.length - failed}/${tests.length} engine suites passed (isolated fixtures only)`)
} finally {
  engine.shutdownAll(); delete globalThis.__classicEngineTest
  rmSync(temp, { recursive: true, force: true })
}
if (failed) process.exitCode = 1
