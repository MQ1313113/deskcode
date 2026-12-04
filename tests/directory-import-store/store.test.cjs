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
const compiled = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-directory-import-compile-'))
let source
try {
  execFileSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2022', '--module', 'Node16', '--moduleResolution', 'Node16', '--skipLibCheck', '--strict', '--types', 'node', '--outDir', compiled, 'src/main/workbenchStore.ts'], { cwd: repo })
  source = fs.readFileSync(path.join(compiled, 'main/workbenchStore.js'), 'utf8')
} finally { fs.rmSync(compiled, { recursive: true, force: true }) }
const clone = value => JSON.parse(JSON.stringify(value))
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const taskName = () => `deskcode-task-${crypto.randomUUID()}`
function tree(root) {
  if (!fs.existsSync(root)) return []
  const rows = []
  function walk(dir, rel = '') {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), p = path.join(rel, name), s = fs.lstatSync(file)
      if (s.isSymbolicLink()) rows.push({ path: p, type: 'link', target: fs.readlinkSync(file) })
      else if (s.isDirectory()) { rows.push({ path: p, type: 'directory' }); walk(file, p) }
      else rows.push({ path: p, type: 'file', bytes: s.size, sha256: sha(fs.readFileSync(file)) })
    }
  }
  walk(root)
  return rows
}
async function fixture(fn) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-directory-import-test-'))
  const home = path.join(temp, 'home'), src = path.join(temp, 'source'), userData = path.join(temp, 'userData')
  for (const d of [home, src, userData]) fs.mkdirSync(d)
  const audit = { calls: [], renames: 0, failRename: false, now: Date.now() }
  const observed = { ...fs }
  for (const name of ['openSync', 'readFileSync', 'realpathSync', 'lstatSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'unlinkSync']) {
    observed[name] = (...args) => {
      audit.calls.push({ name, path: typeof args[0] === 'string' ? args[0] : `<fd:${args[0]}>` })
      if (name === 'renameSync') {
        audit.renames++
        if (audit.failRename) throw Object.assign(new Error('injected write failure'), { code: 'EIO' })
      }
      return fs[name](...args)
    }
  }
  observed.promises = {
    ...fs.promises,
    opendir: async (...args) => { audit.calls.push({ name: 'opendir', path: args[0] }); return fs.promises.opendir(...args) },
    lstat: async (...args) => { audit.calls.push({ name: 'async-lstat', path: args[0] }); return fs.promises.lstat(...args) }
  }
  const mod = { exports: {} }
  vm.runInNewContext(source, { exports: mod.exports, Buffer, Date: { now: () => audit.now }, require(id) {
    if (id === 'electron') return { app: { getPath: () => userData, getVersion: () => 'test' } }
    if (id === 'node:os') return { ...os, homedir: () => home }
    if (id === 'node:fs') return observed
    return require(id)
  } })
  const open = () => new mod.exports.WorkbenchStore()
  const mkdir = rel => { const p = path.join(src, rel); fs.mkdirSync(p, { recursive: true }); return p }
  const file = (rel, content = 'private fixture\n') => { const p = path.join(src, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p }
  const seed = (projects, tasks = []) => fs.writeFileSync(path.join(userData, 'workbench-v1.json'), JSON.stringify({ schema: 1, legacy: 'kept', projects, tasks }))
  const row = (preview, relative = '') => { const p = path.join(src, relative), value = preview.rows.find(r => r.path === p); assert.ok(value, `missing row ${relative}`); return value }
  const pick = (preview, relative, kind) => ({ id: row(preview, relative).id, kind })
  const noSourceWrites = () => assert.equal(audit.calls.filter(c => ['openSync', 'writeFileSync', 'renameSync', 'mkdirSync', 'unlinkSync'].includes(c.name) && (c.path === src || c.path.startsWith(src + path.sep))).length, 0)
  try { await fn({ temp, home, src, userData, audit, open, mkdir, file, seed, row, pick, noSourceWrites }) }
  finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

test('取消、替代、过期、并发预览均不写源；错误 token 不取消有效预览', () => fixture(async f => {
  f.mkdir('项目 甲'); f.file('项目 甲/说明.md', '中文 & spaces\n')
  const before = tree(f.src), s = f.open(), first = await s.previewDirectoryImport(f.src)
  s.cancelDirectoryImport(first.token)
  assert.throws(() => s.commitDirectoryImport(first.token, []), /无效/)
  const second = await s.previewDirectoryImport(f.src), third = await s.previewDirectoryImport(f.src)
  assert.throws(() => s.commitDirectoryImport(second.token, []), /无效/)
  s.cancelDirectoryImport('wrong-token')
  assert.deepEqual(clone(s.commitDirectoryImport(third.token, [])), { projectsAdded: 0, tasksAdded: 0, skipped: 0 })
  const pending = s.previewDirectoryImport(f.src), rejected = assert.rejects(pending, /取消|替代/)
  const newest = await s.previewDirectoryImport(f.src); await rejected
  f.audit.now += 10 * 60 * 1000
  assert.throws(() => s.commitDirectoryImport(newest.token, []), /过期/)
  assert.deepEqual(tree(f.src), before); assert.equal(f.audit.renames, 0); f.noSourceWrites()
}))

test('普通根直属任务可预测归根；未勾普通目录不自动导入；一次 persist 幂等重开', () => fixture(async f => {
  f.mkdir('设计甲'); f.mkdir('docs'); f.file('设计甲/file.txt')
  const before = tree(f.src), s = f.open(), p = await s.previewDirectoryImport(f.src)
  assert.equal(f.row(p).suggested, 'project'); assert.equal(f.row(p).parentProjectPath, null)
  assert.equal(f.row(p, '设计甲').suggested, 'folder'); assert.equal(f.row(p, '设计甲').parentProjectPath, f.src)
  const picks = [f.pick(p, '设计甲', 'task')]
  assert.deepEqual(clone(s.commitDirectoryImport(p.token, picks)), { projectsAdded: 1, tasksAdded: 1, skipped: 0 })
  const saved = clone(s.list()), oldBytes = fs.readFileSync(path.join(f.userData, 'workbench-v1.json'))
  assert.equal(saved.tasks[0].projectId, saved.projects[0].id); assert.equal(saved.tasks.length, 1)
  assert.equal(s.getTask(saved.tasks[0].id).terminalState, 'stopped')
  assert.deepEqual(clone(s.commitDirectoryImport(p.token, picks)), { projectsAdded: 0, tasksAdded: 0, skipped: 1 })
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'docs', 'task')]), /重新预览/)
  assert.equal(f.audit.renames, 1); assert.deepEqual(fs.readFileSync(path.join(f.userData, 'workbench-v1.json')), oldBytes)
  assert.deepEqual(clone(f.open().list()), saved); assert.deepEqual(tree(f.src), before); f.noSourceWrites()
}))

test('无标志的集合/项目/规范任务一级浅探测；src/docs 和更深任务不自动列出', () => fixture(async f => {
  const a = taskName(), b = taskName(), deep = taskName()
  f.mkdir(`设计甲/${a}`); f.mkdir(`设计甲/${b}`); f.mkdir('设计甲/src'); f.mkdir('设计甲/docs')
  f.mkdir(`设计乙/src/${deep}`); f.mkdir(`普通/${deep}/child`)
  const before = tree(f.src), s = f.open(), p = await s.previewDirectoryImport(f.src)
  assert.equal(f.row(p, '设计甲').suggested, 'project'); assert.match(f.row(p, '设计甲').reason, /直属/)
  assert.equal(f.row(p, `设计甲/${a}`).suggested, 'task')
  assert.equal(f.row(p, `设计甲/${a}`).parentProjectPath, path.join(f.src, '设计甲'))
  assert.equal(p.rows.some(r => r.path === path.join(f.src, '设计甲/docs')), false)
  assert.equal(p.rows.some(r => r.path === path.join(f.src, `设计乙/src/${deep}`)), false)
  assert.equal(f.row(p, '设计乙').suggested, 'folder')
  assert.deepEqual(clone(s.commitDirectoryImport(p.token, [f.pick(p, `设计甲/${a}`, 'task'), f.pick(p, `设计甲/${b}`, 'task')])), { projectsAdded: 1, tasksAdded: 2, skipped: 0 })
  assert.equal(s.list().projects[0].path, path.join(f.src, '设计甲')); assert.equal(f.audit.renames, 1)
  assert.deepEqual(tree(f.src), before); f.noSourceWrites()
}))

test('直接选择普通项目根也发现规范任务；旧目录 UUID 绝不成为新任务 ID', () => fixture(async f => {
  const task = taskName(); f.mkdir(`设计甲/${task}`); f.file(`设计甲/${task}/.deskcode/chat.json`, '{"private":"old chat"}')
  const before = tree(f.src), s = f.open(), p = await s.previewDirectoryImport(path.join(f.src, '设计甲'))
  const chosen = f.row(p, `设计甲/${task}`)
  s.commitDirectoryImport(p.token, [{ id: chosen.id, kind: 'task' }])
  const saved = s.list().tasks[0]; assert.notEqual(saved.id, task.slice('deskcode-task-'.length))
  assert.deepEqual(tree(f.src), before)
  assert.equal(f.audit.calls.some(c => c.path.includes('.deskcode') || c.path.endsWith('chat.json')), false)
  assert.equal(f.audit.calls.some(c => ['openSync', 'readFileSync'].includes(c.name) && c.path.startsWith(f.src + path.sep)), false)
  f.noSourceWrites()
}))

test('标志仅 lstat，.git 文件/目录均识别；链接标志、同名目录不当项目标志', () => fixture(async f => {
  f.file('git-file/.git', 'gitdir: /never/read'); f.mkdir('git-dir/.git'); f.file('node/package.json', 'not even valid json')
  f.mkdir('fake/package.json'); f.mkdir('linked'); fs.symlinkSync(path.join(f.src, 'node/package.json'), path.join(f.src, 'linked/package.json'))
  const s = f.open(), p = await s.previewDirectoryImport(f.src)
  for (const rel of ['git-file', 'git-dir', 'node']) assert.equal(f.row(p, rel).suggested, 'project')
  for (const rel of ['fake', 'linked']) assert.equal(f.row(p, rel).suggested, 'folder')
  assert.equal(f.audit.calls.some(c => ['openSync', 'readFileSync'].includes(c.name) && c.path.startsWith(f.src + path.sep)), false)
}))

test('已识别项目仅展开其一级子目录；普通子目录须明确勾选，实际任务父项目正确', () => fixture(async f => {
  f.file('app/pyproject.toml'); f.mkdir('app/docs'); f.mkdir('app/src/too-deep'); f.file('other/package.json'); f.mkdir('other/test')
  const before = tree(f.src), s = f.open(), p = await s.previewDirectoryImport(f.src)
  assert.equal(f.row(p, 'app/docs').suggested, 'folder')
  assert.equal(f.row(p, 'app/docs').parentProjectPath, path.join(f.src, 'app'))
  assert.equal(p.rows.some(r => r.path.endsWith('too-deep')), false)
  const result = s.commitDirectoryImport(p.token, [f.pick(p, 'app/docs', 'task'), f.pick(p, 'other/test', 'task')])
  assert.deepEqual(clone(result), { projectsAdded: 2, tasksAdded: 2, skipped: 0 }); assert.equal(f.audit.renames, 1)
  const data = s.list(); for (const t of data.tasks) assert.equal(path.dirname(t.cwd), data.projects.find(p => p.id === t.projectId).path)
  assert.deepEqual(tree(f.src), before); f.noSourceWrites()
}))

test('已注册无标志项目展开；重扫/重开/重叠根保持旧标题 ID 和归属，不跨项目重复挂接', () => fixture(async f => {
  const oldRoot = { id: crypto.randomUUID(), name: '旧根标题', path: f.src }
  const nested = { id: crypto.randomUUID(), name: '我的项目名', path: f.mkdir('registered') }
  const cwd = f.mkdir('registered/work'), oldTask = { id: crypto.randomUUID(), title: '不能覆盖的旧标题', projectId: oldRoot.id, cwd, terminalState: 'stopped' }
  f.seed([oldRoot, nested], [oldTask]); const s = f.open(), p = await s.previewDirectoryImport(f.src)
  assert.equal(f.row(p, 'registered').suggested, 'project'); assert.deepEqual(clone(f.row(p, 'registered').existing), ['project'])
  assert.deepEqual(clone(f.row(p, 'registered/work').existing), ['task']); assert.equal(f.row(p, 'registered/work').parentProjectPath, f.src)
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'registered/work', 'project')]), /角色/)
  assert.deepEqual(clone(s.commitDirectoryImport(p.token, [f.pick(p, 'registered/work', 'task'), f.pick(p, 'registered', 'project')])), { projectsAdded: 0, tasksAdded: 0, skipped: 2 })
  const overlap = await s.previewDirectoryImport(nested.path)
  s.commitDirectoryImport(overlap.token, [f.pick(overlap, 'registered/work', 'task')])
  const taskRoot = await s.previewDirectoryImport(cwd)
  assert.equal(taskRoot.rows.length, 1); assert.deepEqual(clone(taskRoot.rows[0].allowed), ['task']); assert.equal(taskRoot.rows[0].parentProjectPath, null)
  s.commitDirectoryImport(taskRoot.token, [{ id: taskRoot.rows[0].id, kind: 'task' }])
  assert.equal(f.audit.renames, 0); assert.deepEqual(clone(f.open().list().tasks), [{ id: oldTask.id, title: oldTask.title, projectId: oldRoot.id, cwd }])
  assert.equal(s.list().projects[1].name, nested.name)
}))

test('预览后已有其它角色，提交拒绝角色转换且不部分导入', () => fixture(async f => {
  f.mkdir('plain'); f.mkdir('another'); const s = f.open(), p = await s.previewDirectoryImport(f.src)
  s.addProject(path.join(f.src, 'plain')); const before = clone(s.list()), writes = f.audit.renames
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'another', 'task'), f.pick(p, 'plain', 'task')]), /另一角色/)
  assert.deepEqual(clone(s.list()), before); assert.equal(f.audit.renames, writes)
}))

test('不透明 token+ID+kind；拒绝越界 ID、额外路径、重复 ID、无效角色；返回行不可篡改内部快照', () => fixture(async f => {
  f.mkdir('plain'); const s = f.open(), p = await s.previewDirectoryImport(f.src), valid = f.pick(p, 'plain', 'task')
  for (const picks of [[{ id: '/tmp/outside', kind: 'task' }], [{ ...valid, path: '/tmp/outside' }], [valid, valid], [{ ...valid, kind: 'shell' }], [{ id: f.row(p).id, kind: 'task' }]]) assert.throws(() => s.commitDirectoryImport(p.token, picks))
  f.row(p).allowed.push('task'); f.row(p).path = '/tmp/outside'; assert.throws(() => s.commitDirectoryImport(p.token, [{ id: f.row(p, 'plain').id, kind: 'shell' }]))
  s.commitDirectoryImport(p.token, [valid]); assert.equal(s.list().tasks[0].cwd, path.join(f.src, 'plain'))
}))

test('隐藏/依赖/构建/隐私敏感子项与外部链接跳过且不浅探测', () => fixture(async f => {
  const external = path.join(f.temp, 'outside'); fs.mkdirSync(external); fs.writeFileSync(path.join(external, 'private.json'), 'external secret')
  for (const name of ['.private', 'node_modules', 'build', 'dist', 'out', 'vendor', 'Library', 'AppData', 'credentials', 'secrets']) f.mkdir(`${name}/${taskName()}`)
  fs.symlinkSync(external, path.join(f.src, 'external-link'), 'dir'); f.mkdir('ordinary')
  const before = tree(f.src), outsideBefore = tree(external), s = f.open(), p = await s.previewDirectoryImport(f.src)
  assert.deepEqual(clone(p.rows.map(r => path.relative(f.src, r.path)).sort()), ['', 'ordinary'])
  assert.ok(p.skipped >= 11)
  assert.equal(f.audit.calls.some(c => c.path === external || c.path.startsWith(external + path.sep)), false)
  for (const name of ['.private', 'node_modules', 'build', 'Library']) assert.equal(f.audit.calls.some(c => c.name === 'opendir' && c.path === path.join(f.src, name)), false)
  s.commitDirectoryImport(p.token, [f.pick(p, 'ordinary', 'project')])
  assert.deepEqual(tree(f.src), before); assert.deepEqual(tree(external), outsideBefore); f.noSourceWrites()
}))

test('拒绝隐藏、系统、用户主目录、元数据及其祖先、UNC/设备路径；root/父链链接不跟随扫描', () => fixture(async f => {
  const s = f.open(); f.mkdir('good'); fs.symlinkSync(f.src, path.join(f.temp, 'root-link'), 'dir')
  for (const root of [f.home, f.userData, f.temp, '/etc', '/proc', '/usr', '/tmp', '//server/share', '\\\\server\\share', '\\\\?\\C:\\Users\\x', path.join(f.src, '.hidden'), path.join(f.temp, 'root-link'), path.join(f.temp, 'root-link/good')]) await assert.rejects(s.previewDirectoryImport(root))
  assert.equal(f.audit.renames, 0)
}))

test('未勾候选被替换为外部链接也使整次确认失败；取消能力，绝不部分导入', () => fixture(async f => {
  f.mkdir('selected'); f.mkdir('unselected'); const s = f.open(), p = await s.previewDirectoryImport(f.src)
  fs.renameSync(path.join(f.src, 'unselected'), path.join(f.temp, 'moved'))
  fs.symlinkSync(f.home, path.join(f.src, 'unselected'), 'dir'); const before = tree(f.src)
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'selected', 'task')]), /链接|替换/)
  assert.throws(() => s.commitDirectoryImport(p.token, []), /无效/); assert.equal(s.list().tasks.length, 0)
  assert.equal(f.audit.renames, 0); assert.deepEqual(tree(f.src), before); f.noSourceWrites()
}))

test('根重建与父链重建即使候选 inode 不变也拒绝', () => fixture(async f => {
  f.mkdir('parent/root/child'); const s = f.open(), root = path.join(f.src, 'parent/root'), p = await s.previewDirectoryImport(root)
  fs.renameSync(path.join(f.src, 'parent'), path.join(f.src, 'old-parent')); fs.mkdirSync(path.join(f.src, 'parent'))
  fs.renameSync(path.join(f.src, 'old-parent/root'), root)
  assert.throws(() => s.commitDirectoryImport(p.token, [{ id: p.rows.find(r => r.path.endsWith('/child')).id, kind: 'task' }]), /替换|重建/)
  const second = await s.previewDirectoryImport(root)
  fs.renameSync(root, path.join(f.src, 'old-root')); fs.mkdirSync(root); fs.mkdirSync(path.join(root, 'child'))
  assert.throws(() => s.commitDirectoryImport(second.token, []), /替换|重建/); assert.equal(f.audit.renames, 0)
}))

test('标志增加/替换、源目录消失均 fail closed，包括空选择', () => fixture(async f => {
  f.mkdir('plain'); const s = f.open(), p = await s.previewDirectoryImport(f.src)
  f.file('plain/package.json', '{}'); assert.throws(() => s.commitDirectoryImport(p.token, []), /标志/)
  const second = await s.previewDirectoryImport(f.src); fs.rmSync(path.join(f.src, 'plain'), { recursive: true })
  assert.throws(() => s.commitDirectoryImport(second.token, [])); assert.equal(f.audit.renames, 0)
}))

test('userData 父链/目录替换后确认拒绝，不向外部位置持久化', () => fixture(async f => {
  f.mkdir('plain'); const s = f.open(), p = await s.previewDirectoryImport(f.src)
  fs.renameSync(f.userData, path.join(f.temp, 'old-userData')); fs.symlinkSync(f.home, f.userData, 'dir')
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'plain', 'task')]), /替换|链接/)
  assert.equal(f.audit.renames, 0); assert.deepEqual(tree(f.home), [])
}))

test('写失败无部分状态、原索引/源文件不变且临时文件清理；同 token 可重试', () => fixture(async f => {
  f.mkdir('one'); f.mkdir('two'); const s = f.open(); s.addProject(f.src)
  const before = tree(f.src), original = fs.readFileSync(path.join(f.userData, 'workbench-v1.json')), state = clone(s.list())
  const p = await s.previewDirectoryImport(f.src), picks = [f.pick(p, 'one', 'task'), f.pick(p, 'two', 'task')]
  f.audit.failRename = true; assert.throws(() => s.commitDirectoryImport(p.token, picks), /injected/)
  assert.deepEqual(clone(s.list()), state); assert.deepEqual(fs.readFileSync(path.join(f.userData, 'workbench-v1.json')), original)
  assert.deepEqual(fs.readdirSync(f.userData), ['workbench-v1.json']); assert.deepEqual(tree(f.src), before)
  f.audit.failRename = false; assert.equal(s.commitDirectoryImport(p.token, picks).tasksAdded, 2); f.noSourceWrites()
}))

test('项目配额先验含自动父项目；不触碰无关/离线已注册目录', () => fixture(async f => {
  f.mkdir('new-task'); const unrelated = path.join(f.temp, 'offline-volume')
  const projects = Array.from({ length: 200 }, (_, i) => ({ id: crypto.randomUUID(), name: `old ${i}`, path: path.join(unrelated, `${i}`) }))
  f.seed(projects); const s = f.open(); f.audit.calls.length = 0
  const p = await s.previewDirectoryImport(f.src), before = fs.readFileSync(path.join(f.userData, 'workbench-v1.json'))
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'new-task', 'task')]), /上限/)
  assert.equal(f.audit.calls.some(c => c.path.startsWith(unrelated)), false)
  assert.equal(s.list().projects.length, 200); assert.equal(s.list().tasks.length, 0); assert.equal(f.audit.renames, 0)
  assert.deepEqual(fs.readFileSync(path.join(f.userData, 'workbench-v1.json')), before)
}))

test('任务配额先验，不先写自动父项目', () => fixture(async f => {
  const oldProject = { id: crypto.randomUUID(), name: 'old', path: f.mkdir('old') }; f.mkdir('new-task')
  const tasks = Array.from({ length: 1000 }, (_, i) => ({ id: crypto.randomUUID(), projectId: oldProject.id, title: `old ${i}`, cwd: oldProject.path, terminalState: 'stopped' }))
  f.seed([oldProject], tasks); const s = f.open(), p = await s.previewDirectoryImport(f.src)
  assert.throws(() => s.commitDirectoryImport(p.token, [f.pick(p, 'new-task', 'task')]), /上限/)
  assert.equal(s.list().projects.length, 1); assert.equal(s.list().tasks.length, 1000); assert.equal(f.audit.renames, 0)
}))

test('大目录行数有界且 truncated；无无界任务/目录遍历', () => fixture(async f => {
  for (let i = 0; i < 350; i++) f.mkdir(`folder-${String(i).padStart(4, '0')}`)
  const before = tree(f.src), s = f.open(), start = performance.now(), p = await s.previewDirectoryImport(f.src)
  const previewMs = performance.now() - start
  assert.equal(p.truncated, true); assert.equal(p.rows.length, 256)
  assert.equal(f.audit.calls.filter(c => c.name === 'opendir').length, 1)
  assert.ok(f.audit.calls.some(c => c.name === 'async-lstat'))
  const commitStart = performance.now(); s.commitDirectoryImport(p.token, []); const commitMs = performance.now() - commitStart
  s.cancelDirectoryImport(p.token); assert.deepEqual(tree(f.src), before); f.noSourceWrites()
  console.log(`row-budget preview: ${Math.round(previewMs)}ms; full revalidation commit: ${Math.round(commitMs)}ms; rows=${p.rows.length}`)
}))

test('大文件目录共用 4096 entry 预算且 truncated，普通目录浅探测亦计入预算', () => fixture(async f => {
  f.mkdir('plain'); for (let i = 0; i < 4200; i++) f.file(`plain/file-${String(i).padStart(5, '0')}`, '')
  const before = tree(f.src), s = f.open(), start = performance.now(), p = await s.previewDirectoryImport(f.src)
  const previewMs = performance.now() - start
  assert.equal(p.truncated, true); assert.equal(p.rows.length, 2); assert.equal(f.row(p, 'plain').suggested, 'folder')
  assert.equal(f.audit.calls.filter(c => c.name === 'opendir').length, 2)
  assert.ok(p.skipped <= 4096); s.cancelDirectoryImport(p.token); assert.deepEqual(tree(f.src), before); f.noSourceWrites()
  console.log(`entry-budget preview: ${Math.round(previewMs)}ms; skipped=${p.skipped}`)
}))

test('旧聊天/userData history 不读、不迁移；树和内容 SHA256 可审计', () => fixture(async f => {
  const task = taskName(); f.mkdir(`project/${task}`); f.file(`project/${task}/conversation.json`, '{"secret":"source old conversation"}')
  const oldChatDir = path.join(f.userData, 'data/chats'); fs.mkdirSync(oldChatDir, { recursive: true }); fs.writeFileSync(path.join(oldChatDir, 'old.json'), '{"secret":"userdata old conversation"}')
  const before = tree(f.src), oldBefore = tree(oldChatDir), s = f.open(), p = await s.previewDirectoryImport(f.src)
  s.commitDirectoryImport(p.token, [f.pick(p, `project/${task}`, 'task')])
  const after = tree(f.src)
  assert.deepEqual(after, before); assert.deepEqual(tree(oldChatDir), oldBefore)
  assert.equal(f.audit.calls.some(c => c.path.startsWith(oldChatDir) || c.path.endsWith('conversation.json')), false)
  f.noSourceWrites()
  if (process.env.DIRECTORY_IMPORT_EVIDENCE) {
    fs.mkdirSync(process.env.DIRECTORY_IMPORT_EVIDENCE, { recursive: true })
    fs.writeFileSync(path.join(process.env.DIRECTORY_IMPORT_EVIDENCE, 'source-integrity.json'), JSON.stringify({ sourceBefore: before, sourceAfter: after, sourceBeforeSHA256: sha(JSON.stringify(before)), sourceAfterSHA256: sha(JSON.stringify(after)), oldChatBefore: oldBefore, oldChatAfter: tree(oldChatDir), oldChatBeforeSHA256: sha(JSON.stringify(oldBefore)), oldChatAfterSHA256: sha(JSON.stringify(tree(oldChatDir))), imports: clone(s.list()), io: f.audit.calls.map(c => ({ ...c, path: c.path.replaceAll(f.temp, '<fixture>') })) }, null, 2) + '\n')
  }
}))

// Virtual platform adapters run the actual compiled store against real temporary files.
// They check path semantics, not native Windows junction/reparse-point behavior.
for (const windows of [true, false]) test(`${windows ? 'Windows' : 'macOS'} 路径语义：普通 Users 项目可用，Windows 大小写索引不重复`, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-import-platform-'))
  const api = windows ? path.win32 : path.posix
  const virtualRoot = windows ? 'C:\\' : '/'
  const home = windows ? 'C:\\Users\\Alice' : '/Users/Alice'
  const projectPath = api.join(home, 'Work'), data = api.join(home, windows ? 'AppData' : 'Library', 'DeskCode')
  const toHost = value => typeof value === 'string' ? path.join(temp, ...api.relative(virtualRoot, value).split(api.sep).filter(Boolean).map(s => s.toLowerCase())) : value
  const names = { users: 'Users', alice: 'Alice', work: 'Work', appdata: 'AppData', library: 'Library', deskcode: 'DeskCode' }
  const toVirtual = value => api.join(virtualRoot, ...path.relative(temp, value).split(path.sep).filter(Boolean).map(s => names[s] || s))
  fs.mkdirSync(toHost(api.join(projectPath, 'child')), { recursive: true }); fs.mkdirSync(toHost(data), { recursive: true })
  const oldProject = { id: crypto.randomUUID(), name: 'platform old title', path: windows ? projectPath.toLowerCase() : projectPath }
  fs.writeFileSync(toHost(api.join(data, 'workbench-v1.json')), JSON.stringify({ schema: 1, legacy: 'kept', projects: [oldProject], tasks: [] }))
  const adapted = { ...fs }
  for (const method of ['mkdirSync', 'lstatSync', 'existsSync', 'openSync', 'readFileSync', 'writeFileSync', 'unlinkSync']) adapted[method] = (p, ...args) => fs[method](toHost(p), ...args)
  adapted.realpathSync = p => toVirtual(fs.realpathSync(toHost(p)))
  adapted.renameSync = (a, b) => fs.renameSync(toHost(a), toHost(b))
  adapted.promises = { ...fs.promises, opendir: (p, options) => fs.promises.opendir(toHost(p), options), lstat: p => fs.promises.lstat(toHost(p)) }
  const mod = { exports: {} }
  try {
    vm.runInNewContext(source, { exports: mod.exports, Buffer, require(id) {
      if (id === 'electron') return { app: { getPath: () => data, getVersion: () => 'platform-test' } }
      if (id === 'node:os') return { ...os, homedir: () => home }
      if (id === 'node:path') return api
      if (id === 'node:fs') return adapted
      return require(id)
    } })
    const s = new mod.exports.WorkbenchStore(), p = await s.previewDirectoryImport(projectPath.toLowerCase())
    assert.equal(p.root, projectPath); assert.deepEqual(clone(p.rows[0].existing), ['project'])
    const child = p.rows.find(r => r.path === api.join(projectPath, 'child')); assert.ok(child)
    const result = s.commitDirectoryImport(p.token, [{ id: p.rows[0].id, kind: 'project' }, { id: child.id, kind: 'task' }])
    assert.deepEqual(clone(result), { projectsAdded: 0, tasksAdded: 1, skipped: 1 })
    assert.equal(s.list().projects.length, 1); assert.equal(s.list().tasks[0].projectId, oldProject.id)
    assert.equal(new mod.exports.WorkbenchStore().list().tasks.length, 1)
    if (windows) for (const bad of ['C:\\Users', '\\\\server\\share', '\\\\?\\C:\\Users\\Alice\\Work', 'C:\\Users\\Alice\\Work:stream']) await assert.rejects(s.previewDirectoryImport(bad))
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})
