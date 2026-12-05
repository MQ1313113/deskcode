'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const repo = path.resolve(__dirname, '../..')
const compiled = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-import-compiled-'))
const sources = new Map()
try {
  const config = path.join(compiled, 'tsconfig.json')
  fs.writeFileSync(config, JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', strict: true, skipLibCheck: true, types: ['node'], typeRoots: [path.join(repo, 'node_modules/@types')], rootDir: path.join(repo, 'src'), outDir: path.join(compiled, 'js'), paths: { '@shared/*': [path.join(repo, 'src/shared/*')] } }, files: ['main/store.ts', 'main/classicDirectoryImport.ts'].map(file => path.join(repo, 'src', file)) }))
  execFileSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: repo })
  const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, entry.name); if (entry.isDirectory()) walk(file); else sources.set(path.relative(path.join(compiled, 'js'), file), fs.readFileSync(file, 'utf8')) } }
  walk(path.join(compiled, 'js'))
} finally { fs.rmSync(compiled, { recursive: true, force: true }) }
const clone = v => JSON.parse(JSON.stringify(v))
const taskName = () => `deskcode-task-${crypto.randomUUID()}`
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
function tree(dir) {
  const rows = []
  const walk = (base, rel = '') => {
    for (const name of fs.readdirSync(base).sort()) {
      const file = path.join(base, name), key = path.join(rel, name), stat = fs.lstatSync(file)
      if (stat.isSymbolicLink()) rows.push([key, 'link', fs.readlinkSync(file)])
      else if (stat.isDirectory()) { rows.push([key, 'dir']); walk(file, key) }
      else rows.push([key, 'file', hash(fs.readFileSync(file))])
    }
  }
  walk(dir); return rows
}
async function fixture(fn) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-directory-import-'))
  const home = path.join(temp, 'home'), source = path.join(temp, 'source'), userData = path.join(temp, 'userData'), data = path.join(userData, 'data')
  for (const dir of [home, source, data]) fs.mkdirSync(dir, { recursive: true })
  const io = [], fds = new Map(), timers = new Set(), modules = new Set(), audit = { renames: 0, renameFailures: 0, failRenameAt: 0, failRollback: false, failUnlinkJournal: false, now: Date.now(), dialogResult: { canceled: true, filePaths: [] }, dialogWait: null }
  const observed = { ...fs }
  const writes = new Set(['writeFileSync', 'renameSync', 'mkdirSync', 'unlinkSync', 'openSync'])
  for (const method of ['readFileSync', 'openSync', 'lstatSync', 'realpathSync', 'readdirSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'unlinkSync']) {
    observed[method] = (...args) => {
      const name = typeof args[0] === 'number' ? fds.get(args[0]) : args[0]
      io.push({ method, path: name, args: args.slice(1) })
      if (method === 'renameSync') {
        audit.renames++
        if (audit.renames === audit.failRenameAt || audit.failRollback && audit.renames > audit.failRenameAt) {
          audit.renameFailures++
          throw Object.assign(new Error('injected rename failure'), { code: 'EIO' })
        }
      }
      if (method === 'unlinkSync' && audit.failUnlinkJournal && String(name).endsWith('classic-directory-import-journal.json')) throw Object.assign(new Error('injected journal cleanup failure'), { code: 'EACCES' })
      const value = fs[method](...args)
      if (method === 'openSync') fds.set(value, name)
      return value
    }
  }
  observed.promises = { ...fs.promises,
    opendir: async (...args) => { io.push({ method: 'opendir', path: args[0] }); return fs.promises.opendir(...args) },
    lstat: async (...args) => { io.push({ method: 'async-lstat', path: args[0] }); return fs.promises.lstat(...args) }
  }
  // Real migration modules stay in the graph, but no ambient CLI config/profile may
  // escape this fixture through process.env (homedir alone is not sufficient).
  const fakeProcess = Object.create(process)
  Object.defineProperty(fakeProcess, 'env', { value: { HOME: home, USERPROFILE: home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: path.join(home, '.claude') } })
  const isWrite = c => writes.has(c.method) && (c.method !== 'openSync' || (typeof c.args[0] === 'string' ? /[wa+]/.test(c.args[0]) : !!(c.args[0] & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))))
  const checkpoint = () => ({ ioAt: io.length, renames: audit.renames })
  const assertNoWritesSince = mark => {
    assert.equal(audit.renames, mark.renames, 'operation performed a rename after its startup baseline')
    assert.deepEqual(io.slice(mark.ioAt).filter(isWrite), [], 'operation attempted a write after its startup baseline')
  }
  const failImportRename = phase => { audit.failRenameAt = audit.renames + phase }
  function open() {
    const cache = new Map()
    const load = file => {
      if (cache.has(file)) return cache.get(file).exports
      modules.add(path.relative(path.join(repo, 'src'), file))
      const mod = { exports: {} }; cache.set(file, mod)
      const content = sources.get(path.relative(path.join(repo, 'src'), file).replace(/\.ts$/, '.js'))
      assert.ok(content, `missing compiled module ${file}`)
      const MockDate = class extends Date { static now() { return audit.now } }
      const req = id => {
        if (id === 'electron') return { app: { getPath: () => userData }, safeStorage: {}, dialog: { showOpenDialog: async (_win, opts) => { assert.deepEqual(clone(opts.properties), ['openDirectory']); return audit.dialogWait ? await audit.dialogWait : audit.dialogResult } } }
        if (id === 'node:fs' || id === 'fs') return observed
        if (id === 'node:os' || id === 'os') return { ...os, homedir: () => home }
        // Check BEFORE relative resolution. App-owned history is a legitimate
        // migration dependency; CLI/engine/transport/SDK execution is not.
        if (/(?:^|[/@-])(?:engine|claude|classicTransport|transport|sdk)(?:$|[/.-])|@anthropic-ai|@modelcontextprotocol/.test(id)) throw new Error(`Forbidden dependency: ${id}`)
        if (id.startsWith('@shared/')) return load(path.join(repo, 'src/shared', id.slice(8) + '.ts'))
        if (id.startsWith('.')) return load(path.resolve(path.dirname(file), id + '.ts'))
        return require(id)
      }
      const fixtureTimeout = (fn, delay) => { const timer = setTimeout(() => { timers.delete(timer); fn() }, delay); timers.add(timer); return timer }
      vm.runInNewContext(content, { exports: mod.exports, require: req, Buffer, Date: MockDate, process: fakeProcess, console: { ...console, error: () => {} }, setTimeout: fixtureTimeout, clearTimeout }, { filename: file })
      return mod.exports
    }
    const store = load(path.join(repo, 'src/main/store.ts'))
    store.initStore()
    const imports = load(path.join(repo, 'src/main/classicDirectoryImport.ts'))
    return { store, importer: new imports.ClassicDirectoryImport(), isImported: imports.isClassicImportedTask, startup: checkpoint() }
  }
  const mkdir = rel => { const file = path.join(source, rel); fs.mkdirSync(file, { recursive: true }); return file }
  const file = (rel, text = 'fixture secret\n') => { const f = path.join(source, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f }
  const row = (p, rel = '') => { const value = p.rows.find(v => v.path === path.join(source, rel)); assert.ok(value, `missing ${rel}`); return value }
  const pick = (p, rel, kind) => ({ id: row(p, rel).id, kind })
  const state = s => clone({ projects: s.store.myProjects(), tasks: s.store.allTaskMeta(), names: s.store.projectNames() })
  const seed = (tasks = {}, projects = {}) => {
    fs.writeFileSync(path.join(data, 'tasks.json'), JSON.stringify(tasks, null, 2) + '\n')
    fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ recent: [], trusted: [], mine: [], hidden: [], names: {}, lastParent: '', ids: {}, moved: [], pinned: [], order: [], prefs: {}, ...projects }, null, 2) + '\n')
  }
  const assertNoSourceAccess = () => {
    const inside = p => typeof p === 'string' && (p === source || p.startsWith(source + path.sep))
    assert.equal(io.some(c => inside(c.path) && (c.method === 'readFileSync' || writes.has(c.method))), false, 'source contents were opened/read/written')
    assert.equal(io.some(c => /\.claude[\\/](projects|history)|conversation\.json|chat\.json|\.deskcode/.test(c.path || '')), false, 'old chat/config was accessed')
  }
  try { await fn({ temp, home, source, userData, data, io, audit, modules, open, mkdir, file, row, pick, state, seed, checkpoint, assertNoWritesSince, failImportRename, isWrite, assertNoSourceAccess }) }
  finally { for (const timer of timers) clearTimeout(timer); fs.rmSync(temp, { recursive: true, force: true }) }
}

for (const profile of ['fresh', 'complete']) test(`${profile} profile：正式迁移真实加载；预览/取消零写入；确认只写本应用索引且跨重启保留`, t => fixture(async f => {
  f.mkdir('one'); f.file('one/conversation.json', 'not application history')
  const sourceBefore = tree(f.source)
  if (profile === 'complete') {
    f.open()
    const mark = f.checkpoint(), profileBefore = tree(f.userData)
    f.open()
    f.assertNoWritesSince(mark); assert.deepEqual(tree(f.userData), profileBefore, 'completed migration startup must be byte-idempotent')
  }
  const startupBefore = f.checkpoint(), s = f.open()
  if (profile === 'fresh') assert.ok(f.audit.renames > startupBefore.renames, 'the fresh migration baseline must be observed, not mocked away')
  else f.assertNoWritesSince(startupBefore)
  for (const name of ['main/stableMigration.ts', 'main/classicHistoryStore.ts', 'main/stableLegacySession.ts']) assert.equal(f.modules.has(name), true, `real dependency was not loaded: ${name}`)
  const stateFile = path.join(f.data, 'stable-migration-v1.json'), stateBytes = fs.readFileSync(stateFile)
  const envelope = JSON.parse(stateBytes)
  assert.equal(envelope.data.phase, 'complete'); assert.equal(envelope.checksum, hash(JSON.stringify(envelope.data)))
  const backupBefore = tree(path.join(f.userData, 'backups')), profileBefore = tree(f.userData)
  const p = await s.importer.previewDirectoryImport(f.source)
  s.importer.cancel(p.token)
  const q = await s.importer.previewDirectoryImport(f.source)
  f.assertNoWritesSince(s.startup); assert.deepEqual(tree(f.userData), profileBefore)
  assert.deepEqual(clone(s.importer.confirm(q.token, [f.pick(q, 'one', 'task')])), { projectsAdded: 1, tasksAdded: 1, skipped: 0 })
  const saved = f.state(s), task = Object.values(saved.tasks)[0]
  assert.equal(task.cwd, path.join(f.source, 'one')); assert.equal(task.memory, 'task'); assert.equal(task.source, 'desk')
  const targets = f.io.slice(s.startup.ioAt).filter(c => c.method === 'renameSync').map(c => path.basename(c.args[0]))
  assert.deepEqual(targets, ['tasks.json', 'projects.json', 'classic-directory-import-journal.json', 'projects.json', 'tasks.json', 'classic-directory-import-journal.json'])
  assert.equal(f.io.filter(f.isWrite).every(c => typeof c.path === 'string' && (c.path === f.userData || c.path.startsWith(f.userData + path.sep))), true, 'all migration/import writes must remain inside the temporary app profile')
  const beforeRestart = f.checkpoint(), persisted = tree(f.userData), reopened = f.open()
  assert.deepEqual(f.state(reopened), saved); f.assertNoWritesSince(beforeRestart); assert.deepEqual(tree(f.userData), persisted)
  assert.deepEqual(fs.readFileSync(stateFile), stateBytes); assert.deepEqual(tree(path.join(f.userData, 'backups')), backupBefore)
  assert.equal(fs.existsSync(path.join(f.data, 'classic-directory-import-journal.json')), false)
  assert.deepEqual(tree(f.source), sourceBefore); f.assertNoSourceAccess()
  t.diagnostic(`temporary ${profile} profile; startup renames=${s.startup.renames - startupBefore.renames}; import renames=${targets.length}; loaded=${[...f.modules].join(',')}`)
}))

test('目录导入独立 UUID/原 cwd/任务记忆；不读取旧聊天、不启动执行层', () => fixture(async f => {
  const old = taskName(); f.mkdir(`项目/${old}`); f.file(`项目/${old}/conversation.json`, '{"private":"old"}'); f.file(`项目/${old}/.deskcode/chat.json`)
  const before = tree(f.source), s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  assert.equal(f.row(p, '项目').suggested, 'project')
  const result = s.importer.confirm(p.token, [f.pick(p, `项目/${old}`, 'task')])
  assert.deepEqual(clone(result), { projectsAdded: 1, tasksAdded: 1, skipped: 0 })
  const t = Object.values(s.store.allTaskMeta())[0]
  assert.notEqual(t.id, old.slice(14)); assert.match(t.id, /^[a-f0-9-]{36}$/); assert.equal(t.cwd, path.join(f.source, `项目/${old}`))
  assert.equal(t.memory, 'task'); assert.equal(t.dirMode, 'folder'); assert.equal(t.dirOf, path.join(f.source, '项目')); assert.equal(t.dirReadyAt, f.audit.now)
  assert.equal(t.source, 'desk'); assert.equal(t.permissionMode, 'default'); assert.equal(t.project, undefined); assert.equal(t.workDirFrom, undefined); assert.equal(s.isImported(t), true)
  assert.equal(s.isImported({ ...t, classicImport: undefined }), false)
  assert.deepEqual(f.state(f.open()), f.state(s)); assert.deepEqual(tree(f.source), before); f.assertNoSourceAccess()
}))

test('普通文件夹不自动推断；只选任务会加入明确列出的父项目；重复确认幂等', () => fixture(async f => {
  f.mkdir('设计甲'); f.mkdir('docs'); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  assert.equal(f.row(p, '设计甲').suggested, 'folder'); assert.deepEqual(clone(f.row(p, '设计甲').allowed), ['project', 'task'])
  const picks = [f.pick(p, '设计甲', 'task')]
  assert.deepEqual(clone(s.importer.confirm(p.token, picks)), { projectsAdded: 1, tasksAdded: 1, skipped: 0 })
  assert.equal(s.store.myProjects()[0].path, f.source); assert.equal(Object.keys(s.store.allTaskMeta()).length, 1)
  const writes = f.audit.renames
  assert.deepEqual(clone(s.importer.confirm(p.token, picks)), { projectsAdded: 0, tasksAdded: 0, skipped: 1 }); assert.equal(f.audit.renames, writes)
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'docs', 'task')]), /重新预览/)
  f.assertNoSourceAccess()
}))

test('已有任务任何来源/归档状态保护，不覆盖 ID/标题/项目归属/记忆；不转换角色', () => fixture(async f => {
  const cwd = f.mkdir('registered/work'), id = crypto.randomUUID()
  // This case exercises existing records AFTER migration, not legacy transcript
  // import. Use a real persisted TaskMeta shape, not a partial upsert patch.
  f.open()
  const old = { id, cwd, title: '旧标题', source: 'terminal', archived: true, project: '/offline/owner', memory: 'off', createdAt: 1, updatedAt: 2, permissionMode: 'default', model: '', pinned: false, unread: false }
  f.seed({ [id]: old }, { mine: [{ path: path.join(f.source, 'registered'), addedAt: 1 }], names: { [path.join(f.source, 'registered')]: '旧项目名' } })
  const s = f.open(), p = await s.importer.previewDirectoryImport(f.source), before = f.state(s)
  assert.deepEqual(clone(f.row(p, 'registered/work').existing), ['task'])
  assert.equal(f.row(p, 'registered/work').parentProjectPath, '/offline/owner')
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'registered/work', 'project')]), /角色/)
  assert.deepEqual(clone(s.importer.confirm(p.token, [f.pick(p, 'registered/work', 'task')])), { projectsAdded: 0, tasksAdded: 0, skipped: 1 })
  assert.deepEqual(f.state(s), before); f.assertNoWritesSince(s.startup)
  assert.equal(f.io.some(c => String(c.path).startsWith('/offline')), false)
  const direct = await s.importer.previewDirectoryImport(cwd); assert.equal(direct.rows.length, 1)
  assert.deepEqual(clone(direct.rows[0].allowed), ['task']); f.assertNoSourceAccess()
}))

test('取消、替代、过期、dispose 与并发预览能力隔离；错误 token 不影响有效预览', () => fixture(async f => {
  f.mkdir('plain'); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  s.importer.cancel(p.token); assert.throws(() => s.importer.confirm(p.token, []), /无效/)
  const a = await s.importer.previewDirectoryImport(f.source), b = await s.importer.previewDirectoryImport(f.source)
  assert.throws(() => s.importer.confirm(a.token, []), /无效/); s.importer.cancel('wrong'); s.importer.confirm(b.token, [])
  const pending = s.importer.previewDirectoryImport(f.source), rejection = assert.rejects(pending, /取消|替代/)
  await s.importer.previewDirectoryImport(f.source); await rejection
  const c = await s.importer.previewDirectoryImport(f.source); f.audit.now += 600_000
  assert.throws(() => s.importer.confirm(c.token, []), /过期/)
  const d = await s.importer.previewDirectoryImport(f.source); s.importer.dispose(); assert.throws(() => s.importer.confirm(d.token, []), /无效/)
  f.assertNoWritesSince(s.startup); f.assertNoSourceAccess()
}))

test('原生选择只接受目录，取消或窗口销毁/替代不发布预览', () => fixture(async f => {
  const s = f.open(), win = { destroyed: false, isDestroyed() { return this.destroyed } }
  assert.equal(await s.importer.pick(win), null)
  let resolveDialog; f.audit.dialogWait = new Promise(resolve => { resolveDialog = resolve })
  const pending = s.importer.pick(win); win.destroyed = true; s.importer.dispose(); resolveDialog({ canceled: false, filePaths: [f.source] })
  assert.equal(await pending, null); f.assertNoWritesSince(s.startup)
  assert.equal(f.io.some(c => c.method === 'opendir'), false); f.assertNoSourceAccess()
}))

test('token + 不透明 id + kind；拒绝额外字段、重复 id、伪造路径、伪造角色、篡改返回值', () => fixture(async f => {
  f.mkdir('plain'); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source), valid = f.pick(p, 'plain', 'task')
  for (const picks of [[{ ...valid, path: '/tmp/outside' }], [valid, valid], [{ id: '/tmp/outside', kind: 'task' }], [{ ...valid, kind: 'shell' }], [{ id: f.row(p).id, kind: 'task' }]]) assert.throws(() => s.importer.confirm(p.token, picks))
  const returnedRow = f.row(p, 'plain'); returnedRow.path = '/tmp/outside'; returnedRow.allowed.push('shell')
  s.importer.confirm(p.token, [valid]); assert.equal(Object.values(s.store.allTaskMeta())[0].cwd, path.join(f.source, 'plain')); f.assertNoSourceAccess()
}))

test('有限浅扫描，不跟随链接/隐藏/依赖/构建目录；标志只 lstat 不读内容', () => fixture(async f => {
  const old = taskName(); f.mkdir(`app/${old}`); f.file('app/package.json', 'not even JSON'); f.mkdir('app/src/deeper'); f.mkdir('plain/docs/deeper')
  for (const name of ['.private', 'node_modules', 'build', 'dist', 'out', 'credentials', 'Library']) f.mkdir(`${name}/${taskName()}`)
  const outside = path.join(f.temp, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'secret'), 'never read')
  fs.symlinkSync(outside, path.join(f.source, 'link'), 'dir')
  f.mkdir('fake/package.json'); f.mkdir('linked-marker'); fs.symlinkSync(path.join(f.source, 'app/package.json'), path.join(f.source, 'linked-marker/package.json'))
  const before = tree(f.source), s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  assert.equal(f.row(p, 'app').suggested, 'project'); assert.equal(f.row(p, `app/${old}`).suggested, 'task'); assert.equal(f.row(p, 'app/src').suggested, 'folder')
  assert.equal(p.rows.some(row => row.path.endsWith('deeper')), false); assert.equal(p.rows.some(row => row.path.endsWith('plain/docs')), false)
  assert.equal(f.row(p, 'fake').suggested, 'folder'); assert.equal(f.row(p, 'linked-marker').suggested, 'folder')
  assert.equal(f.io.some(c => String(c.path).startsWith(outside)), false)
  assert.deepEqual(tree(f.source), before); f.assertNoSourceAccess()
}))

test('根/父链链接，隐藏、系统、主目录、数据目录及其祖先拒绝', () => fixture(async f => {
  const s = f.open(); f.mkdir('good'); fs.symlinkSync(f.source, path.join(f.temp, 'root-link'), 'dir')
  for (const root of [f.home, f.userData, f.temp, '/etc', '/proc', '/usr', '/tmp', '//server/share', '\\\\server\\share', path.join(f.source, '.hidden'), path.join(f.temp, 'root-link/good')]) await assert.rejects(s.importer.previewDirectoryImport(root))
  f.assertNoWritesSince(s.startup)
}))

test('未选目录被替换为链接、祖先替换、标志变化均拒绝整次提交', () => fixture(async f => {
  f.mkdir('selected'); f.mkdir('unselected'); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  fs.renameSync(path.join(f.source, 'unselected'), path.join(f.temp, 'moved')); fs.symlinkSync(f.home, path.join(f.source, 'unselected'), 'dir')
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'selected', 'task')]), /链接|替换/)
  assert.throws(() => s.importer.confirm(p.token, []), /无效/); f.assertNoWritesSince(s.startup)
  fs.unlinkSync(path.join(f.source, 'unselected')); f.mkdir('unselected')
  const second = await s.importer.previewDirectoryImport(f.source); f.file('selected/package.json', '{}')
  assert.throws(() => s.importer.confirm(second.token, []), /标志/)
  const third = await s.importer.previewDirectoryImport(f.source)
  fs.renameSync(f.userData, path.join(f.temp, 'old-data')); fs.symlinkSync(f.home, f.userData, 'dir')
  assert.throws(() => s.importer.confirm(third.token, []), /替换|链接/); f.assertNoWritesSince(s.startup)
}))

test('预览后角色变化拒绝全部提交；不留下自动父项目', () => fixture(async f => {
  f.mkdir('plain'); f.mkdir('another'); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  s.store.addProject(path.join(f.source, 'plain')); s.store.flushStore()
  const before = f.state(s), writes = f.audit.renames
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'another', 'task'), f.pick(p, 'plain', 'task')]), /另一角色/)
  assert.deepEqual(f.state(s), before); assert.equal(f.audit.renames, writes); f.assertNoSourceAccess()
}))

for (let phase = 1; phase <= 6; phase++) test(`真实双 JSON 写入第 ${phase} 次 rename 故障回滚：无部分记录/临时文件`, () => fixture(async f => {
  f.mkdir('one'); f.mkdir('two'); f.seed()
  const s = f.open(), before = f.state(s), sourceBefore = tree(f.source), p = await s.importer.previewDirectoryImport(f.source)
  f.failImportRename(phase)
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'one', 'task'), f.pick(p, 'two', 'task')]), /injected/)
  assert.equal(f.audit.renameFailures, 1, 'the requested import rename fault must actually fire')
  assert.deepEqual(f.state(s), before); assert.deepEqual(f.state(f.open()), before)
  assert.equal(fs.readdirSync(f.data).some(name => name.endsWith('.tmp') || name.includes('journal')), false)
  assert.deepEqual(tree(f.source), sourceBefore); f.assertNoSourceAccess()
}))

test('prepared 事务进程崩溃/回滚磁盘失败：保留日志、阻止继续访问，重启回滚后再加载', () => fixture(async f => {
  f.mkdir('one'); f.seed(); const s = f.open(), before = f.state(s), p = await s.importer.previewDirectoryImport(f.source)
  const markerFile = path.join(f.data, 'stable-migration-v1.json'), markerBefore = fs.readFileSync(markerFile), backupsBefore = tree(path.join(f.userData, 'backups'))
  assert.equal(JSON.parse(markerBefore).data.phase, 'complete')
  f.failImportRename(5); f.audit.failRollback = true
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'one', 'task')]), /恢复|暂停/)
  assert.throws(() => s.store.allTaskMeta(), /暂停/)
  const journal = JSON.parse(fs.readFileSync(path.join(f.data, 'classic-directory-import-journal.json'), 'utf8')); assert.equal(journal.phase, 'prepared')
  f.audit.failRenameAt = 0; f.audit.failRollback = false
  assert.deepEqual(f.state(f.open()), before)
  assert.deepEqual(fs.readFileSync(markerFile), markerBefore); assert.deepEqual(tree(path.join(f.userData, 'backups')), backupsBefore)
  assert.equal(fs.existsSync(path.join(f.data, 'classic-directory-import-journal.json')), false); f.assertNoSourceAccess()
}))

test('committed 后清理失败仍报告成功，保留日志；重启 roll-forward 同一 UUID，无幽灵重试', () => fixture(async f => {
  f.mkdir('one'); f.seed(); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  const markerFile = path.join(f.data, 'stable-migration-v1.json'), markerBefore = fs.readFileSync(markerFile), backupsBefore = tree(path.join(f.userData, 'backups'))
  assert.equal(JSON.parse(markerBefore).data.phase, 'complete')
  f.audit.failUnlinkJournal = true
  assert.deepEqual(clone(s.importer.confirm(p.token, [f.pick(p, 'one', 'task')])), { projectsAdded: 1, tasksAdded: 1, skipped: 0 })
  const journal = JSON.parse(fs.readFileSync(path.join(f.data, 'classic-directory-import-journal.json'), 'utf8')); assert.equal(journal.phase, 'committed')
  const id = Object.keys(journal.after.tasks)[0]
  f.audit.failUnlinkJournal = false
  const reopened = f.open(); assert.equal(Object.keys(reopened.store.allTaskMeta())[0], id); assert.equal(reopened.store.myProjects().length, 1)
  assert.deepEqual(fs.readFileSync(markerFile), markerBefore); assert.deepEqual(tree(path.join(f.userData, 'backups')), backupsBefore)
  assert.equal(fs.existsSync(path.join(f.data, 'classic-directory-import-journal.json')), false); f.assertNoSourceAccess()
}))

test('已完成迁移 profile：损坏/链接恢复日志与坏 tasks 启动 fail closed，不覆盖原索引', () => fixture(async f => {
  f.seed(); f.open()
  const mark = f.checkpoint(), tasksBefore = fs.readFileSync(path.join(f.data, 'tasks.json')), projectsBefore = fs.readFileSync(path.join(f.data, 'projects.json'))
  const journal = path.join(f.data, 'classic-directory-import-journal.json'); fs.writeFileSync(journal, '{bad')
  assert.throws(() => f.open(), /目录导入事务待恢复/); assert.deepEqual(fs.readFileSync(path.join(f.data, 'tasks.json')), tasksBefore)
  assert.equal(fs.readFileSync(journal, 'utf8'), '{bad')
  fs.unlinkSync(journal); fs.symlinkSync(path.join(f.home, 'missing'), journal); assert.throws(() => f.open(), /目录导入事务待恢复/)
  assert.equal(fs.lstatSync(journal).isSymbolicLink(), true)
  fs.unlinkSync(journal); fs.writeFileSync(path.join(f.data, 'tasks.json'), '[]'); f.mkdir('one')
  assert.throws(() => f.open(), error => error.name === 'StableMigrationError' && error.code === 'STORE_READ_FAILED')
  assert.equal(fs.readFileSync(path.join(f.data, 'tasks.json'), 'utf8'), '[]')
  assert.deepEqual(fs.readFileSync(path.join(f.data, 'projects.json')), projectsBefore); f.assertNoWritesSince(mark)
  f.assertNoSourceAccess()
}))

for (const phase of ['prepared', 'committed']) test(`尚未迁移且确有旧 app-owned ${phase} journal：先备份后保护性拒绝，不冒充正式版导入恢复`, () => fixture(async f => {
  // Actual v0.3.7/v0.4.0 tags have no such journal. This deliberately models a
  // pre-stable/development profile, not a normal journal made AFTER 0.4.2 migration.
  f.seed()
  const tasksFile = path.join(f.data, 'tasks.json'), projectsFile = path.join(f.data, 'projects.json')
  const tasksBefore = fs.readFileSync(tasksFile), projectsBefore = fs.readFileSync(projectsFile)
  const before = { tasks: JSON.parse(tasksBefore), projects: JSON.parse(projectsBefore) }
  const journal = path.join(f.data, 'classic-directory-import-journal.json')
  const journalBytes = Buffer.from(JSON.stringify({ schema: 1, phase, before, after: before }) + '\n')
  fs.writeFileSync(journal, journalBytes)
  let failure
  assert.throws(() => f.open(), error => { failure = error; return error.name === 'StableMigrationError' && error.code === 'UNRESOLVED_DIRECTORY_TRANSACTION' })
  assert.deepEqual(fs.readFileSync(tasksFile), tasksBefore); assert.deepEqual(fs.readFileSync(projectsFile), projectsBefore); assert.deepEqual(fs.readFileSync(journal), journalBytes)
  assert.deepEqual(fs.readFileSync(path.join(failure.backupDirectory, 'files/data/classic-directory-import-journal.json')), journalBytes)
  assert.deepEqual(fs.readFileSync(path.join(failure.backupDirectory, 'files/data/tasks.json')), tasksBefore)
  assert.deepEqual(fs.readFileSync(path.join(failure.backupDirectory, 'files/data/projects.json')), projectsBefore)
  assert.equal(fs.existsSync(path.join(f.data, 'stable-migration-v1.json')), false)
  f.assertNoSourceAccess()
}))

test('256 行与 4096 entry 共用扫描预算；普通目录浅探测不无界枚举', () => fixture(async f => {
  for (let i = 0; i < 270; i++) f.mkdir(`folder-${i}`)
  const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  assert.equal(p.rows.length, 256); assert.equal(p.truncated, true)
  assert.equal(f.io.filter(c => c.method === 'opendir').length, 1)
  assert.ok(f.io.some(c => c.method === 'async-lstat')); s.importer.cancel(p.token)
  f.assertNoSourceAccess()
}))

test('大目录 entry 预算有界、配额先验无父项目残留', () => fixture(async f => {
  f.mkdir('plain'); for (let i = 0; i < 4100; i++) f.file(`plain/file-${i}`, '')
  const projects = Array.from({ length: 200 }, (_, i) => ({ path: `/offline/${i}`, addedAt: 1 }))
  f.seed({}, { mine: projects }); const s = f.open(), p = await s.importer.previewDirectoryImport(f.source)
  assert.equal(p.truncated, true); assert.equal(p.rows.length, 2)
  assert.throws(() => s.importer.confirm(p.token, [f.pick(p, 'plain', 'task')]), /上限/)
  f.assertNoWritesSince(s.startup); assert.equal(f.io.some(c => String(c.path).startsWith('/offline')), false)
  assert.equal(Object.keys(s.store.allTaskMeta()).length, 0); f.assertNoSourceAccess()
}))


test('旧 trusted 字符串没有磁盘身份不自动升级；明确确认后可跨重开校验', () => fixture(async f => {
  const cwd = f.mkdir('default-workspace')
  f.seed({}, { trusted: [cwd] })
  const s = f.open()
  assert.equal(s.store.isTrustedByApp(cwd), false)
  s.store.trustPath(cwd)
  assert.equal(s.store.isTrustedByApp(cwd), true)
  const saved = JSON.parse(fs.readFileSync(path.join(f.data, 'projects.json'), 'utf8'))
  const identity = Object.values(saved.trustIdentities)[0]
  assert.equal(identity.path, fs.realpathSync(cwd)); assert.equal(identity.ino, fs.lstatSync(cwd).ino); assert.equal(identity.dev, fs.lstatSync(cwd).dev)
  assert.equal(f.open().store.isTrustedByApp(cwd), true); f.assertNoSourceAccess()
}))

test('默认目录被外部换成另一个普通目录后不可继承信任，当前进程和重开均重新确认', () => fixture(async f => {
  const cwd = f.mkdir('default-workspace'), s = f.open()
  s.store.trustPath(cwd); assert.equal(s.store.isTrustedByApp(cwd), true)
  fs.renameSync(cwd, path.join(f.source, 'original-workspace')); fs.mkdirSync(cwd); fs.writeFileSync(path.join(cwd, 'external-file'), 'untrusted replacement')
  assert.equal(s.store.isTrustedByApp(cwd), false)
  const reopened = f.open(); assert.equal(reopened.store.isTrustedByApp(cwd), false)
  reopened.store.trustPath(cwd)
  assert.equal(reopened.store.isTrustedByApp(cwd), true); assert.equal(f.open().store.isTrustedByApp(cwd), true)
  f.assertNoSourceAccess()
}))

test('目录缺失、被换为链接或父链链接时不信任，不创建源目录、不隐式重新授信', () => fixture(async f => {
  const cwd = f.mkdir('trusted'), s = f.open(); s.store.trustPath(cwd)
  fs.renameSync(cwd, path.join(f.source, 'real-original'))
  assert.equal(s.store.isTrustedByApp(cwd), false); assert.throws(() => s.store.trustPath(cwd), /不存在|链接|验证/)
  assert.equal(fs.existsSync(cwd), false)
  fs.symlinkSync(path.join(f.source, 'real-original'), cwd, 'dir')
  assert.equal(s.store.isTrustedByApp(cwd), false); assert.throws(() => s.store.trustPath(cwd), /链接|验证/)
  const parent = f.mkdir('parent/child'); s.store.trustPath(parent)
  fs.renameSync(path.join(f.source, 'parent'), path.join(f.source, 'moved-parent')); fs.symlinkSync(path.join(f.source, 'moved-parent'), path.join(f.source, 'parent'), 'dir')
  assert.equal(s.store.isTrustedByApp(parent), false); assert.equal(f.open().store.isTrustedByApp(parent), false)
  f.assertNoSourceAccess()
}))

test('真实文件夹改名可按同一身份迁移信任；keepTrust 字符串不能授信替换目录', () => fixture(async f => {
  const from = f.mkdir('original'), to = path.join(f.source, 'renamed'), s = f.open(); s.store.trustPath(from)
  fs.renameSync(from, to)
  s.store.applyFolderMove(from, to, p => p === from ? to : null, false)
  assert.equal(s.store.isTrustedByApp(to), true); assert.equal(s.store.isTrustedByApp(from), false)
  const replacement = f.mkdir('replacement')
  s.store.applyFolderMove(to, replacement, p => p === to ? replacement : null, true)
  assert.equal(s.store.isTrustedByApp(replacement), false); assert.equal(f.open().store.isTrustedByApp(replacement), false)
  f.assertNoSourceAccess()
}))

test('信任身份严格写入失败不授信，旧索引/旧信任均保留', () => fixture(async f => {
  const first = f.mkdir('first'), second = f.mkdir('second'), s = f.open(); s.store.trustPath(first)
  const before = fs.readFileSync(path.join(f.data, 'projects.json'))
  f.audit.failRenameAt = f.audit.renames + 1
  assert.throws(() => s.store.trustPath(second), /injected/)
  assert.equal(s.store.isTrustedByApp(first), true); assert.equal(s.store.isTrustedByApp(second), false)
  assert.deepEqual(fs.readFileSync(path.join(f.data, 'projects.json')), before)
  assert.equal(f.open().store.isTrustedByApp(second), false); f.assertNoSourceAccess()
}))

// Task-local full access is an attested opt-in, never a migrated/default permission.
test('旧 bypass 存档缺少有效确认时安全降权；真实磁盘重开保留仅确认过的 A，B 与目录信任不升权', () => fixture(async f => {
  const cwd = f.mkdir('full-access-project'), ids = Array.from({ length: 5 }, () => crypto.randomUUID())
  const [confirmed, absent, denied, malformed, safe] = ids
  const base = { cwd, title: 'stored task', permissionMode: 'bypassPermissions', source: 'desk', createdAt: 10, updatedAt: 20 }
  f.seed(Object.fromEntries(ids.map(id => [id, { id, ...base, ...(id === confirmed ? { fullAccessConfirmed: true } : id === denied ? { fullAccessConfirmed: false } : id === malformed ? { fullAccessConfirmed: 'true' } : id === safe ? { permissionMode: 'default', fullAccessConfirmed: true } : {}) }])), { mine: [{ path: cwd, addedAt: 1 }], trusted: [cwd] })
  fs.writeFileSync(path.join(f.data, 'settings.json'), JSON.stringify({ defaultPermissionMode: 'bypassPermissions' }) + '\n')
  const s = f.open().store
  assert.equal(s.getTaskMeta(confirmed).permissionMode, 'bypassPermissions'); assert.equal(s.getTaskMeta(confirmed).fullAccessConfirmed, true)
  for (const id of [absent, denied, malformed, safe]) { assert.equal(s.getTaskMeta(id).permissionMode, 'default'); assert.notEqual(s.getTaskMeta(id).fullAccessConfirmed, true) }
  assert.equal(s.getSettings().defaultPermissionMode, 'default'); assert.equal(s.isTrustedByApp(cwd), false, 'task confirmation does not attest the directory identity')
  s.flushStore()
  const saved = JSON.parse(fs.readFileSync(path.join(f.data, 'tasks.json'), 'utf8'))
  assert.equal(saved[confirmed].fullAccessConfirmed, true); assert.equal(saved[absent].permissionMode, 'default')
  const reopened = f.open().store
  assert.equal(reopened.getTaskMeta(confirmed).fullAccessConfirmed, true); assert.equal(reopened.getTaskMeta(absent).permissionMode, 'default'); assert.equal(reopened.isTrustedByApp(cwd), false)
  assert.throws(() => reopened.patchSettings({ defaultPermissionMode: 'bypassPermissions' }), /任务|默认|完全允许/)
}))

test('实际 store 安全模式会清除历史确认；重开后只有模式字符串不能重新授权', () => fixture(async f => {
  const cwd = f.mkdir('revoke-project'), id = crypto.randomUUID(), s = f.open().store
  s.upsertTaskMeta(id, { cwd, source: 'desk', permissionMode: 'bypassPermissions', fullAccessConfirmed: true }, true)
  s.upsertTaskMeta(id, { permissionMode: 'plan' }, true)
  assert.notEqual(s.getTaskMeta(id).fullAccessConfirmed, true)
  const opened = f.open().store
  assert.equal(opened.getTaskMeta(id).permissionMode, 'plan'); assert.notEqual(opened.getTaskMeta(id).fullAccessConfirmed, true)
  opened.upsertTaskMeta(id, { permissionMode: 'bypassPermissions' }, true)
  assert.notEqual(opened.getTaskMeta(id).permissionMode, 'bypassPermissions'); assert.notEqual(JSON.parse(fs.readFileSync(path.join(f.data, 'tasks.json')))[id].fullAccessConfirmed, true)
}))

test('完全允许的严格磁盘写入失败会回滚内存元数据，不留下未持久化的授权', () => fixture(async f => {
  const cwd = f.mkdir('fault-project'), id = crypto.randomUUID(), s = f.open().store
  s.upsertTaskMeta(id, { cwd, source: 'desk', permissionMode: 'default', title: 'before' }, true)
  const before = clone(s.getTaskMeta(id)), bytes = fs.readFileSync(path.join(f.data, 'tasks.json'))
  f.audit.failRenameAt = f.audit.renames + 1
  assert.throws(() => s.upsertTaskMeta(id, { permissionMode: 'bypassPermissions', fullAccessConfirmed: true }, true))
  assert.deepEqual(clone(s.getTaskMeta(id)), before); assert.deepEqual(fs.readFileSync(path.join(f.data, 'tasks.json')), bytes)
}))
