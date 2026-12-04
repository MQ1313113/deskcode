'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
let ts = require('typescript')
if (!ts.transpileModule) ts = require(path.join(path.dirname(process.execPath), '../lib/node_modules/typescript'))
const repo = path.resolve(__dirname, '../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-stable-migration-'))
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }))
const oldStore = execFileSync('git', ['show', 'v0.3.7:src/main/store.ts'], { cwd: repo, encoding: 'utf8' })
const oldWorkbench = execFileSync('git', ['show', 'v0.4.0:src/main/workbenchStore.ts'], { cwd: repo, encoding: 'utf8' })
const hash = b => crypto.createHash('sha256').update(b).digest('hex')
const clone = v => JSON.parse(JSON.stringify(v))
let fixtureCounter = 0
function fixture() {
  const temp = path.join(root, String(++fixtureCounter))
  const profile = path.join(temp, 'DeskCode'), home = path.join(temp, 'home'), project = path.join(temp, 'project'), config = path.join(home, '.claude')
  for (const dir of [profile, home, project, config]) fs.mkdirSync(dir, { recursive: true })
  const io = [], fds = new Map(), observed = { ...fs }, audit = { hook: null, cli: [], now: 1700000000000 }
  for (const name of ['readFileSync', 'writeFileSync', 'openSync', 'lstatSync', 'mkdirSync', 'readdirSync', 'renameSync', 'unlinkSync', 'realpathSync', 'fsyncSync']) {
    observed[name] = (...args) => {
      const p = typeof args[0] === 'number' ? fds.get(args[0]) : String(args[0])
      io.push({ method: name, path: p, dest: name === 'renameSync' ? args[1] : undefined })
      if (audit.hook) audit.hook(name, p, args)
      const result = fs[name](...args)
      if (name === 'openSync') fds.set(result, p)
      return result
    }
  }
  const fakeProcess = Object.create(process)
  Object.defineProperty(fakeProcess, 'env', { value: { HOME: home, PATH: '/usr/bin:/bin' } })
  const timer = () => ({ unref() {} })
  function modules() {
    const cache = new Map()
    const load = (relative, source) => {
      const file = path.resolve(repo, relative)
      if (cache.has(file) && source === undefined) return cache.get(file).exports
      const mod = { exports: {} }; cache.set(file, mod)
      const code = ts.transpileModule(source ?? fs.readFileSync(file, 'utf8'), { fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText
      const noop = () => undefined
      const req = id => {
        if (id === 'node:fs') return observed
        if (id === 'node:os') return { ...os, homedir: () => home }
        if (id === 'electron') return { app: { getPath: () => profile, getVersion: () => '0.4.2' }, safeStorage: {}, dialog: {} }
        if (id.startsWith('@shared/')) return load(`src/shared/${id.slice(8)}.ts`)
        if (id === './classicTransport') return {
          createLocalTool: (...args) => args, createLocalServer: o => o,
          query: ({ options }) => {
            audit.cli.push(options)
            let finish
            const done = new Promise(r => { finish = r })
            return { async supportedModels() { return [] }, async supportedCommands() { return [] }, close() { finish() }, async *[Symbol.asyncIterator]() { await done } }
          }
        }
        if (id === './claude') return { buildSpawnEnv: async () => ({}), findClaude: async () => ({ path: '/fixture/not-real-claude' }), trustedByClaudeCode: () => false }
        if (id === './taskdir') return { samePlace: (a, b) => a === b, projectMemoryDir: () => path.join(profile, 'data/memory/projects/fixture'), taskMemoryDir: id => path.join(profile, 'data/memory/tasks', id), listMemory: () => [], memoryZoneOf: () => null }
        if (id === './folders') return { syncFolders: noop, setTaskDirs: noop, onFolderMoved: noop, mapMoved: cwd => cwd, movesOf: () => [], replacePrefix: (p, from, to) => p.startsWith(from) ? to + p.slice(from.length) : null }
        if (id === './notify') return { closeStale: () => [], notify: noop, resolveForTask: noop }
        if (id === './services') return { setBgStopper: noop, bgRunningFor: () => false, bgEndForTask: noop }
        if (id === './models') return { updateFromSession: noop }
        if (id === './files') return { scanChangedFiles: async () => [], isExistingFile: () => false }
        if (id === './oplog') return { oplog: noop, summarizeToolInput: () => '' }
        if (id.startsWith('.')) return load(path.relative(repo, path.resolve(path.dirname(file), id + '.ts')))
        return require(id)
      }
      const MockDate = class extends Date { static now() { return audit.now } }
      vm.runInNewContext(code, { exports: mod.exports, module: mod, require: req, process: fakeProcess, Buffer, console, Date: MockDate, setTimeout: timer, clearTimeout() {}, setInterval: timer, clearInterval() {}, setImmediate, AbortController, URL, __dirname: path.dirname(file), __filename: file }, { filename: file })
      return mod.exports
    }
    return { load, migration: () => load('src/main/stableMigration.ts'), core: () => load('src/main/classicHistoryStore.ts') }
  }
  function legacy(taskOptions = {}) {
    const m = modules()
    const store = m.load('src/main/oldFixtureStore.ts', oldStore)
    store.initStore()
    const id = taskOptions.id || crypto.randomUUID()
    store.addProject(project, { name: '旧项目别名', created: true })
    store.trustPath(project)
    store.setProjectPinned(project, true)
    store.setProjectOrder([project])
    store.setProjectPrefs(project, { dir: 'shared', memory: 'project' })
    store.patchSettings({ theme: 'dark', setupDone: true, apiKeyEnc: 'b64:' + Buffer.from('fixture-secret-NOT-REAL').toString('base64'), extraEnv: 'ANTHROPIC_AUTH_TOKEN=fixture-only-not-a-real-key' })
    const meta = store.upsertTaskMeta(id, { cwd: project, title: '真实旧格式任务', source: 'desk', createdAt: 1600000000000, updatedAt: 1600000000500, pinned: true, archived: false, permissionMode: 'default', model: 'sonnet', memory: 'task', ...taskOptions })
    store.addNotification({ id: 'old-pending', ts: 100, kind: 'approval', level: 'strong', title: '需要确认', body: '旧审批', taskId: id, handled: false, read: false, ref: 'old-request' })
    store.addOutputs(id, [{ path: path.join(project, 'report.md'), ts: 100, src: 'write' }])
    store.flushStore()
    return clone(meta)
  }
  function workbench() {
    const m = modules()
    const old = m.load('src/main/oldFixtureWorkbench.ts', oldWorkbench)
    const wb = new old.WorkbenchStore()
    wb.addProject(project)
    const p = wb.list().projects[0]
    const { id } = wb.newTask(p.id, '0.4 终端任务', true)
    wb.markStarted(id)
    return { id, cwd: wb.getTask(id).cwd, projectId: p.id }
  }
  function json(rel, value) { const file = path.join(profile, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)) }
  function transcript(meta, opts = {}) {
    const key = modules().load('src/main/stableLegacySession.ts').legacyProjectKey(opts.cwd || meta.cwd)
    const file = path.join(config, 'projects', key, `${meta.id}.jsonl`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const make = (type, uuid, parentUuid, content, more = {}) => ({ type, uuid, parentUuid, sessionId: meta.id, cwd: opts.cwd || meta.cwd, isSidechain: false, timestamp: '2020-09-13T12:26:40.000Z', message: { role: type, content }, ...more })
    const rows = opts.rows || [make('user', 'u-old', null, '旧用户消息'), make('assistant', 'a-old', 'u-old', [{ type: 'text', text: '旧回答 ANTHROPIC_AUTH_TOKEN=fixture-secret-text' }, { type: 'tool_use', id: 'tool-old', name: 'Read', input: { file_path: '/safe/report.md', apiKey: 'fixture-credential' } }]), make('user', 'u-result', 'a-old', [{ type: 'tool_result', tool_use_id: 'tool-old', content: '读取完成' }]), make('assistant', 'a-final', 'u-result', '最终回答')]
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + (opts.partial ? '\n{"type":' : '\n'))
    return { file, rows, make }
  }
  const snapshot = () => new Map(['data/settings.json', 'data/tasks.json', 'data/projects.json', 'data/notifications.json', 'data/outputs.json', 'workbench-v1.json'].filter(rel => fs.existsSync(path.join(profile, rel))).map(rel => [rel, fs.readFileSync(path.join(profile, rel))]))
  function open() { const m = modules(); const store = m.load('src/main/store.ts'); store.initStore(); return { ...m, store, history: m.core().createDeskHistory(profile), engine: () => m.load('src/main/engine.ts') } }
  return { temp, profile, home, config, project, io, audit, modules, legacy, workbench, json, transcript, snapshot, open }
}

function assertOriginals(f, before) { for (const [rel, data] of before) assert.equal(fs.readFileSync(path.join(f.profile, rel)).compare(data), 0, rel) }
function assertNoCLIEnumeration(f) { assert.equal(f.io.filter(v => v.method === 'readdirSync' && v.path.startsWith(f.config)).length, 0) }
function backupFiles(f) { const base = path.join(f.profile, 'backups'); return fs.readdirSync(base).filter(n => !n.startsWith('.')) }

test('actual v0.3.7 store bytes are backed up before any mutation; private permissions, settings and project prefs survive', () => {
  const f = fixture(), meta = f.legacy(), tr = f.transcript(meta), before = f.snapshot(), originalTranscript = fs.readFileSync(tr.file)
  fs.writeFileSync(path.join(f.project, 'DO-NOT-COPY.txt'), 'USER PROJECT PRIVATE CONTENT')
  fs.writeFileSync(path.join(f.config, 'settings.json'), 'CLI CONFIG MUST NOT BE READ')
  const opened = f.open()
  assertOriginals(f, before)
  assert.equal(opened.store.getTaskMeta(meta.id).pinned, true)
  assert.equal(opened.store.getSettings().theme, 'dark')
  assert.equal(opened.store.getSettings().apiKeyEnc, JSON.parse(before.get('data/settings.json')).apiKeyEnc)
  assert.equal(opened.store.myProjects()[0].path, f.project)
  assert.equal(opened.store.projectNames()[f.project], '旧项目别名')
  assert.equal(opened.store.projectPrefs(f.project).dir, 'shared')
  assert.equal(opened.store.isTrustedByApp(f.project), false, 'legacy pathname trust is not a disk identity attestation')
  const name = backupFiles(f)[0], backup = path.join(f.profile, 'backups', name)
  for (const [rel, data] of before) assert.equal(fs.readFileSync(path.join(backup, 'files', rel)).compare(data), 0)
  if (process.platform !== 'win32') { assert.equal(fs.statSync(backup).mode & 0o777, 0o700); assert.equal(fs.statSync(path.join(backup, 'files/data/settings.json')).mode & 0o777, 0o600) }
  assert.equal(fs.readFileSync(tr.file).compare(originalTranscript), 0)
  assert.equal(f.io.some(v => ['readFileSync', 'openSync', 'readdirSync'].includes(v.method) && v.path === path.join(f.project, 'DO-NOT-COPY.txt')), false)
  assert.equal(f.io.some(v => v.method === 'readFileSync' && v.path === path.join(f.config, 'settings.json')), false)
  const history = opened.history.getDeskSessionMessages(meta.id)
  assert.equal(history.length, 4)
  assert.match(JSON.stringify(history), /旧用户消息|最终回答/)
  assert.doesNotMatch(JSON.stringify(history), /fixture-secret-text|fixture-credential/)
  assert.equal(opened.history.getDeskSessionInfo(meta.id).resumeSessionId, meta.id)
  assertNoCLIEnumeration(f)
})

test('actual v0.4.0 WorkbenchStore persisted projects/tasks merge with retained classic data, no shell is resumed', async () => {
  const f = fixture(), old = f.legacy(), wb = f.workbench(), before = f.snapshot()
  const opened = f.open(), engine = opened.engine()
  assert.equal(opened.store.getTaskMeta(old.id).title, old.title)
  assert.equal(opened.store.getTaskMeta(wb.id).cwd, wb.cwd)
  assert.equal(opened.store.getTaskMeta(wb.id).project, f.project)
  assert.equal(opened.store.projectNames()[f.project], '旧项目别名', 'do not overwrite an existing custom classic name')
  assert.equal(opened.history.getDeskSessionInfo(wb.id).resumeSessionId, undefined)
  assert.equal(opened.history.getDeskSessionInfo(wb.id).legacy.origin, 'workbench-0.4')
  const items = await engine.listTasks()
  assert.equal(items.length, 2)
  const messages = await engine.loadHistory(wb.id)
  assert.match(messages[0].error, /终端滚屏.*不能恢复/)
  assert.equal(f.audit.cli.length, 0)
  assert.equal(fs.readFileSync(path.join(f.profile, 'workbench-v1.json')).compare(before.get('workbench-v1.json')), 0)
  const backup = path.join(f.profile, 'backups', backupFiles(f)[0])
  assert.equal(fs.readFileSync(path.join(backup, 'files/workbench-v1.json')).compare(before.get('workbench-v1.json')), 0)
  assertNoCLIEnumeration(f)
})

test('0.4.0-only profile does not appear empty, missing project folders remain visible without scanning/copying them', async () => {
  const f = fixture(), wb = f.workbench()
  fs.rmSync(f.project, { recursive: true })
  const opened = f.open(), items = await opened.engine().listTasks()
  assert.equal(items.length, 1); assert.equal(items[0].id, wb.id)
  assert.equal(opened.store.myProjects()[0].path, f.project)
  assert.equal(f.audit.cli.length, 0)
})

test('repeated startup is byte-idempotent, does not re-import renamed or deleted tasks', () => {
  const f = fixture(), meta = f.legacy(); f.transcript(meta)
  let opened = f.open()
  opened.history.renameDeskSession(meta.id, '新版修改名')
  opened.store.upsertTaskMeta(meta.id, { title: '新版修改名' }); opened.store.flushStore()
  opened.history.deleteDeskSession(meta.id); opened.store.deleteTaskMeta(meta.id); opened.store.flushStore()
  const state = fs.readFileSync(path.join(f.profile, 'data/stable-migration-v1.json'))
  const names = backupFiles(f)
  opened = f.open()
  assert.equal(opened.history.listDeskSessions().length, 0)
  assert.equal(Object.keys(opened.store.allTaskMeta()).length, 0)
  assert.deepEqual(backupFiles(f), names)
  assert.equal(fs.readFileSync(path.join(f.profile, 'data/stable-migration-v1.json')).compare(state), 0)
})

test('backup write failure aborts store startup and flush cannot overwrite any original or print credentials', () => {
  const f = fixture(), meta = f.legacy(), before = f.snapshot(); f.transcript(meta)
  f.audit.hook = (method, p) => { if (method === 'openSync' && p.includes('.pending')) throw Object.assign(new Error('injected'), { code: 'ENOSPC' }) }
  const m = f.modules(), store = m.load('src/main/store.ts')
  assert.throws(() => store.initStore(), error => /ENOSPC/.test(error.message) && error.message.includes(f.profile) && !error.message.includes('fixture-secret'))
  store.flushStore(); assertOriginals(f, before)
  assert.equal(fs.existsSync(path.join(f.profile, 'data/classic-history-v1')), false)
})

test('crash-left .tmp is backed up byte-for-byte and blocks migration rather than choosing empty or stale index', () => {
  const f = fixture(); f.legacy(); const before = f.snapshot()
  const tmp = path.join(f.profile, 'data/tasks.json.tmp'); fs.writeFileSync(tmp, '{"possible-newer-task":')
  assert.throws(() => f.open(), /UNRESOLVED_LEGACY_TEMP/)
  assertOriginals(f, before)
  const backup = path.join(f.profile, 'backups', backupFiles(f)[0])
  assert.equal(fs.readFileSync(path.join(backup, 'files/data/tasks.json.tmp'), 'utf8'), '{"possible-newer-task":')
  assert.equal(fs.existsSync(path.join(f.profile, 'data/stable-migration-v1.json')), false)
})

test('0.4 random crash temp without canonical state is preserved and does not silently start empty', () => {
  const f = fixture(), tmp = `workbench-v1.json.${crypto.randomUUID()}.tmp`
  fs.writeFileSync(path.join(f.profile, tmp), '{"schema":1,"projects":[')
  assert.throws(() => f.open(), /UNRESOLVED_LEGACY_TEMP/)
  assert.ok(fs.existsSync(path.join(f.profile, 'backups', backupFiles(f)[0], 'files', tmp)))
})

test('corrupt old JSON and wrong-shaped legacy indices fail closed after a durable backup', () => {
  for (const [name, value] of [['tasks', '{broken'], ['settings', 'null'], ['projects', '[]'], ['notifications', '{}'], ['outputs', '[]']]) {
    const f = fixture(); f.legacy(); fs.writeFileSync(path.join(f.profile, `data/${name}.json`), value)
    const before = f.snapshot()
    assert.throws(() => f.open(), /CORRUPT_LEGACY_JSON|INVALID_LEGACY_INDEX/)
    assertOriginals(f, before)
    assert.equal(backupFiles(f).length, 1)
  }
})

test('prepared transaction resumes safely after interruption between the two canonical index writes', () => {
  const f = fixture(), wb = f.workbench()
  let failed = false
  f.audit.hook = (method, p, args) => { if (method === 'renameSync' && args[1] === path.join(f.profile, 'data/projects.json') && !failed) { failed = true; throw Object.assign(new Error('injected'), { code: 'EIO' }) } }
  assert.throws(() => f.open(), /EIO/)
  const pending = JSON.parse(fs.readFileSync(path.join(f.profile, 'data/stable-migration-v1.json'))).data
  assert.equal(pending.phase, 'prepared')
  f.audit.hook = null
  const opened = f.open()
  assert.ok(opened.store.getTaskMeta(wb.id))
  assert.equal(opened.history.listDeskSessions().length, 1)
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.profile, 'data/stable-migration-v1.json'))).data.phase, 'complete')
  assert.equal(backupFiles(f).length, 1)
})

test('concurrent source mutation during backup and third-state mutation after interruption cannot be overwritten', () => {
  const f = fixture(); f.legacy()
  let changed = false
  f.audit.hook = (method, p) => { if (!changed && method === 'openSync' && p.includes('.pending')) { changed = true; fs.appendFileSync(path.join(f.profile, 'data/tasks.json'), ' '); } }
  assert.throws(() => f.open(), /SOURCE_CHANGED/)
  assert.equal(fs.existsSync(path.join(f.profile, 'data/stable-migration-v1.json')), false)
  const g = fixture(); g.workbench()
  g.audit.hook = (method, p, args) => { if (method === 'renameSync' && args[1] === path.join(g.profile, 'data/projects.json')) throw Object.assign(new Error('injected'), { code: 'EIO' }) }
  assert.throws(() => g.open(), /EIO/)
  g.audit.hook = null
  fs.appendFileSync(path.join(g.profile, 'data/tasks.json'), '\n ')
  const changedTasks = fs.readFileSync(path.join(g.profile, 'data/tasks.json'))
  assert.throws(() => g.open(), /SOURCE_CHANGED/)
  assert.equal(fs.readFileSync(path.join(g.profile, 'data/tasks.json')).compare(changedTasks), 0)
})

test('complete migration tolerates backup being archived offline; corrupt state remains fail-closed', () => {
  const f = fixture(); f.legacy(); f.open()
  const before = f.snapshot(), name = backupFiles(f)[0]
  fs.renameSync(path.join(f.profile, 'backups', name), path.join(f.temp, 'offline-backup'))
  const ioStart = f.io.length
  f.open()
  assertOriginals(f, before)
  assert.equal(f.io.slice(ioStart).some(v => v.method === 'readFileSync' && v.path.includes('/backups/')), false)
  const g = fixture(); g.legacy(); g.open()
  fs.writeFileSync(path.join(g.profile, 'data/stable-migration-v1.json'), '{broken')
  const beforeG = g.snapshot(); assert.throws(() => g.open()); assertOriginals(g, beforeG)
})

test('symlinked app data or backup source never follows external files, flush remains inert', () => {
  const f = fixture(), outside = path.join(f.temp, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'settings.json'), 'PRIVATE OUTSIDE')
  fs.symlinkSync(outside, path.join(f.profile, 'data'), 'dir')
  assert.throws(() => f.open(), /UNSAFE_DIRECTORY/)
  assert.equal(fs.readFileSync(path.join(outside, 'settings.json'), 'utf8'), 'PRIVATE OUTSIDE')
  const g = fixture(); g.legacy(); const original = g.snapshot()
  fs.mkdirSync(path.join(g.profile, 'data/memory')); fs.symlinkSync(g.project, path.join(g.profile, 'data/memory/project-link'), 'dir')
  assert.throws(() => g.open(), /UNSAFE_BACKUP_SOURCE/)
  assertOriginals(g, original)
})

test('same task title and sanitized-path collisions do not cross-import a different cwd or unregistered terminal', async () => {
  const f = fixture(), a = path.join(f.temp, 'same.a'), b = path.join(f.temp, 'same_a')
  fs.mkdirSync(a); fs.mkdirSync(b)
  const first = f.legacy({ cwd: a, title: '重名任务' })
  f.transcript(first, { cwd: b })
  const opened = f.open(), info = opened.history.getDeskSessionInfo(first.id)
  assert.equal(info.legacy.resumable, false)
  assert.equal(info.legacy.reason, 'cwd-mismatch')
  const engine = opened.engine(), messages = await engine.loadHistory(first.id)
  assert.match(messages[0].error, /不表示旧任务原本没有对话/)
  await assert.rejects(engine.sendMessage(first.id, '不能续', []), /没有完整、唯一/)
  assert.equal(f.audit.cli.length, 0)
  assertNoCLIEnumeration(f)
})

test('only verified main parent chain imports; fork, sidechain, metadata and credentials are excluded', () => {
  const f = fixture(), meta = f.legacy(), initial = f.transcript(meta)
  const make = initial.make
  const rows = [make('user', 'u', null, '根'), make('assistant', 'fork', 'u', '废弃分支'), make('assistant', 'a', 'u', '保留主线'), make('user', 'side', 'a', '不读子代理', { isSidechain: true }), { type: 'file-history-snapshot', sessionId: meta.id, snapshot: { credential: 'not-history' } }, make('user', 'u2', 'a', '续句'), make('assistant', 'a2', 'u2', '主线结束')]
  f.transcript(meta, { rows })
  const opened = f.open(), text = JSON.stringify(opened.history.getDeskSessionMessages(meta.id))
  assert.match(text, /保留主线|主线结束/); assert.doesNotMatch(text, /废弃分支|不读子代理|not-history/)
  assert.equal(opened.history.getDeskSessionInfo(meta.id).legacy.resumable, true)
})

test('crash-truncated final JSONL recovers complete messages visibly, but cannot claim resumability', async () => {
  const f = fixture(), meta = f.legacy(); f.transcript(meta, { partial: true })
  const opened = f.open(), info = opened.history.getDeskSessionInfo(meta.id)
  assert.equal(info.legacy.resumable, false); assert.equal(info.legacy.reason, 'partial-transcript')
  assert.equal(opened.history.getDeskSessionMessages(meta.id).length, 4)
  await assert.rejects(opened.engine().sendMessage(meta.id, '续聊', []), /没有完整、唯一/)
  assert.equal(f.audit.cli.length, 0)
})

test('missing transcript, UUID mismatch and unsafe transcript links preserve metadata without fallback new session', async () => {
  for (const kind of ['missing', 'uuid', 'link']) {
    const f = fixture(), meta = f.legacy()
    if (kind !== 'missing') {
      const tr = f.transcript(meta)
      if (kind === 'uuid') { tr.rows[0].sessionId = crypto.randomUUID(); fs.writeFileSync(tr.file, tr.rows.map(x => JSON.stringify(x)).join('\n') + '\n') }
      else { const outside = path.join(f.temp, 'outside.jsonl'); fs.renameSync(tr.file, outside); fs.symlinkSync(outside, tr.file) }
    }
    const opened = f.open(); assert.ok(opened.store.getTaskMeta(meta.id)); assert.equal(opened.history.getDeskSessionInfo(meta.id).resumeSessionId, undefined)
    await assert.rejects(opened.engine().sendMessage(meta.id, 'do not send', []), /没有完整、唯一/)
    assert.equal(f.audit.cli.length, 0); assertNoCLIEnumeration(f)
  }
})

test('long paths use actual v0.3.7 SDK 200-character + signed-hash base36 convention without directory enumeration', () => {
  const f = fixture(), long = path.join(f.project, 'p'.repeat(100), 'q'.repeat(100), '中文路径'.repeat(12))
  const meta = f.legacy({ cwd: long }), tr = f.transcript(meta)
  const expectedHash = [...long].reduce((n, c) => ((n << 5) - n + c.charCodeAt(0)) | 0, 0)
  assert.equal(path.basename(path.dirname(tr.file)), long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200) + '-' + Math.abs(expectedHash).toString(36))
  const opened = f.open(); assert.equal(opened.history.getDeskSessionMessages(meta.id).length, 4); assert.equal(opened.history.getDeskSessionInfo(meta.id).legacy.resumable, true)
  assertNoCLIEnumeration(f)
})

test('saved folder rename and workDirFrom locate exact old file, while duplicate exact candidates block ambiguous resume', () => {
  const f = fixture(), old = path.join(f.temp, 'before-rename'), meta = f.legacy({ workDirFrom: old })
  f.transcript(meta, { cwd: old })
  const opened = f.open(); assert.equal(opened.history.getDeskSessionMessages(meta.id).length, 4)
  const g = fixture(), prev = path.join(g.temp, 'previous'), second = g.legacy({ workDirFrom: prev })
  g.transcript(second); g.transcript(second, { cwd: prev })
  const guarded = g.open(); assert.equal(guarded.history.getDeskSessionInfo(second.id).legacy.reason, 'ambiguous-candidates')
})

test('verified old CLI UUID is passed only on explicit trusted send; workbench sends start new, never replay commands', async () => {
  const f = fixture(), meta = f.legacy(); f.transcript(meta)
  const opened = f.open(), engine = opened.engine()
  assert.equal(f.audit.cli.length, 0)
  opened.store.trustPath(f.project)
  await engine.sendMessage(meta.id, '本次明确续聊', [])
  assert.equal(f.audit.cli.length, 1); assert.equal(f.audit.cli[0].resume, meta.id); assert.equal(f.audit.cli[0].sessionId, undefined)
  engine.shutdownAll()
  const g = fixture(), wb = g.workbench(), fresh = g.open(), newEngine = fresh.engine()
  fresh.store.trustPath(wb.cwd)
  await newEngine.sendMessage(wb.id, '现在开启新对话', [])
  assert.equal(g.audit.cli[0].resume, undefined); assert.equal(g.audit.cli[0].sessionId, wb.id)
  newEngine.shutdownAll()
})

test('ID conflicts between classic and workbench fail closed rather than replacing an authentic task', () => {
  const f = fixture(), meta = f.legacy(), wb = f.workbench()
  const file = path.join(f.profile, 'workbench-v1.json'), raw = JSON.parse(fs.readFileSync(file)); raw.tasks[0].id = meta.id; fs.writeFileSync(file, JSON.stringify(raw))
  const before = f.snapshot(); assert.throws(() => f.open(), /TASK_ID_CONFLICT/); assertOriginals(f, before)
  assert.notEqual(wb.id, meta.id)
})

test('already-migrated corrupt canonical index never loads defaults or gets overwritten during shutdown', () => {
  const f = fixture(); f.legacy(); f.open()
  const taskFile = path.join(f.profile, 'data/tasks.json'); fs.writeFileSync(taskFile, '{broken-after-crash')
  const m = f.modules(), store = m.load('src/main/store.ts')
  assert.throws(() => store.initStore(), /STORE_READ_FAILED/)
  store.flushStore(); assert.equal(fs.readFileSync(taskFile, 'utf8'), '{broken-after-crash')
})

test('actual v0.3.7 terminal pin/rename annotation with empty cwd stays preserved but never discovered', () => {
  const f = fixture(), meta = f.legacy()
  const m = f.modules(), old = m.load('src/main/oldAnnotationFixture.ts', oldStore)
  old.initStore()
  const id = crypto.randomUUID()
  old.upsertTaskMeta(id, { title: '仅终端注记', pinned: true })
  old.flushStore()
  const before = f.snapshot(), opened = f.open()
  assert.equal(opened.store.getTaskMeta(id).cwd, '')
  assert.equal(opened.store.getTaskMeta(id).source, 'terminal')
  assert.equal(opened.history.getDeskSessionInfo(id), undefined)
  assert.ok(opened.history.getDeskSessionInfo(meta.id))
  assertOriginals(f, before); assertNoCLIEnumeration(f)
})

test('missing parentUuid keeps the provable suffix visible but does not prove full-chain resume', () => {
  const f = fixture(), meta = f.legacy(), initial = f.transcript(meta)
  const rows = [initial.make('user', 'u', 'missing-parent', '已证后缀'), initial.make('assistant', 'a', 'u', '仍可显示')]
  f.transcript(meta, { rows })
  const opened = f.open(), info = opened.history.getDeskSessionInfo(meta.id)
  assert.equal(info.legacy.reason, 'incomplete-parent-chain')
  assert.equal(info.legacy.resumable, false)
  assert.equal(opened.history.getDeskSessionMessages(meta.id).length, 2)
})

test('explicit transcript byte budget prevents large reads and returns a visible non-resumable boundary', () => {
  const f = fixture(), meta = f.legacy(); f.transcript(meta)
  const m = f.modules(), parser = m.load('src/main/stableLegacySession.ts')
  const start = f.io.length
  const result = parser.readRegisteredLegacyTranscript(meta, f.config, [], 1)
  assert.equal(result.reason, 'transcript-budget-exhausted')
  assert.equal(result.resumable, false); assert.equal(result.bytesRead, 0)
  assert.equal(f.io.slice(start).some(v => v.method === 'readFileSync' && v.path.endsWith('.jsonl')), false)
})

test('prepared-state recovery requires an intact verified backup before allowing target writes', () => {
  const f = fixture(); f.workbench()
  f.audit.hook = (method, p, args) => { if (method === 'renameSync' && args[1] === path.join(f.profile, 'data/projects.json')) throw Object.assign(new Error('injected'), { code: 'EIO' }) }
  assert.throws(() => f.open(), /EIO/)
  f.audit.hook = null
  const name = backupFiles(f)[0]
  fs.writeFileSync(path.join(f.profile, 'backups', name, 'files/workbench-v1.json'), '{}')
  assert.throws(() => f.open(), /CORRUPT_BACKUP/)
})

test('real v0.3.7 services object and v0.4.0 manual-services array are preserved without execution', () => {
  const f = fixture(); f.legacy()
  f.json('data/services.json', { defs: [], runs: {} })
  f.json('workbench-extras-v1/manual-services.json', [{ id: crypto.randomUUID(), name: '旧手动服务', command: 'echo DO-NOT-EXECUTE', cwd: f.project, projectPath: f.project }])
  f.open(); assert.equal(f.audit.cli.length, 0)
  const backup = path.join(f.profile, 'backups', backupFiles(f)[0])
  assert.equal(JSON.parse(fs.readFileSync(path.join(backup, 'files/data/services.json'))).defs.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(backup, 'files/workbench-extras-v1/manual-services.json')))[0].name, '旧手动服务')
})
