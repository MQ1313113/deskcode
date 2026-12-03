const assert = require('node:assert/strict')
const { test, after } = require('node:test')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const Module = require('node:module')
const { execFileSync } = require('node:child_process')
const project = path.resolve(__dirname, '../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-artifacts-test-'))
const userData = path.join(root, 'userData')
fs.mkdirSync(userData)
const compiled = path.join(root, 'compiled')
const config = path.join(root, 'tsconfig.json')
fs.writeFileSync(config, JSON.stringify({
  compilerOptions: { target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', strict: true, skipLibCheck: true, esModuleInterop: true, resolveJsonModule: true, types: ['node'], typeRoots: [path.join(project, 'node_modules/@types')], rootDir: path.join(project, 'src'), outDir: compiled, paths: { '@shared/*': [path.join(project, 'src/shared/*')] } },
  files: ['src/main/artifactTracker.ts', 'src/main/files.ts', 'src/main/workbenchExtras.ts', 'src/preload/extras.ts'].map((file) => path.join(project, file))
}))
execFileSync(process.execPath, [path.join(project, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: project, stdio: 'pipe' })
fs.symlinkSync(path.join(project, 'node_modules'), path.join(compiled, 'node_modules'))
fs.mkdirSync(path.join(compiled, 'renderer'))
fs.writeFileSync(path.join(compiled, 'renderer/index.html'), '<!doctype html><title>fixture</title>')
const handlers = new Map()
let selection = { canceled: true, filePaths: [] }
let saveSelection = { canceled: true }
let chooseSave = null
let saveOptions
let messageResponse = 1
let reads = 0
const native = {
  app: { getPath: () => userData, isPackaged: false },
  dialog: {
    showOpenDialog: async () => selection,
    showSaveDialog: async (_win, options) => { saveOptions = options; if (chooseSave) await chooseSave(); return saveSelection },
    showMessageBox: async () => ({ response: messageResponse })
  },
  nativeImage: {}, shell: { openPath: async () => '' },
  ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  ipcRenderer: { invoke: async (channel, ...args) => ({ channel, args }), on() {}, removeListener() {} }
}
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return native
  if (request.startsWith('@shared/')) return originalLoad.call(this, path.join(compiled, 'shared', request.slice(8) + '.js'), parent, isMain)
  if (parent?.filename.endsWith('workbenchExtras.js') && request === './services') return { initServices() {} }
  if (parent?.filename.endsWith('workbenchExtras.js') && request === './updater') return { initUpdater() {}, shutdownUpdater() {} }
  return originalLoad.call(this, request, parent, isMain)
}
const originalOpendir = fsp.opendir
fsp.opendir = async (...args) => { reads++; return originalOpendir(...args) }
const { ArtifactTracker, isArtifactPath } = require(path.join(compiled, 'main/artifactTracker.js'))
const files = require(path.join(compiled, 'main/files.js'))
const { attachExtras } = require(path.join(compiled, 'main/workbenchExtras.js'))
const { extraApi } = require(path.join(compiled, 'preload/extras.js'))
function fixture(name) {
  const cwd = path.join(root, name)
  fs.mkdirSync(cwd)
  return { cwd, id: randomUUID(), tracker: new ArtifactTracker({ storageDir: path.join(root, 'state-' + name) }) }
}
function write(cwd, rel, text = rel) {
  const file = path.join(cwd, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}
const window = { webContents: { id: 42, mainFrame: { url: require('node:url').pathToFileURL(path.join(compiled, 'renderer/index.html')).href } }, isDestroyed: () => false, once() {} }
const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
const invoke = (name, ...args) => handlers.get('workbench:extras:' + name)(event, ...args)

after(() => {
  files.clearPreviewGrants()
  Module._load = originalLoad
  fsp.opendir = originalOpendir
  fs.rmSync(root, { recursive: true, force: true })
})

test('lazy construction/unstarted listing never enumerates task files', async () => {
  const { tracker, id, cwd } = fixture('lazy')
  write(cwd, 'existing.txt')
  const before = reads
  assert.deepEqual(await tracker.list(id, cwd), [])
  assert.equal(reads, before)
  await tracker.dispose()
})

test('baseline, modified contents, new nested directories; dependency/credential/link filtering', async () => {
  const { tracker, id, cwd } = fixture('changes')
  write(cwd, 'old.txt', 'before')
  write(cwd, 'same.txt', 'unchanged')
  fs.mkdirSync(path.join(cwd, 'empty'))
  await tracker.begin(id, cwd)
  write(cwd, 'old.txt', 'after!')
  write(cwd, 'new.txt')
  write(cwd, 'results/中文 空格.md')
  write(cwd, 'empty/new.md')
  for (const rel of ['node_modules/output.txt', 'vendor/data.txt', 'venv/data.txt', '__pycache__/data.txt', 'cache/a.txt', '.hidden.txt', '.git/a', '.env', 'env.production', 'secret.txt', 'credentials.json', 'api-key.txt', 'private_key.txt', 'certificate.pem', 'settings.json', 'a.lock', `deskcode-task-${randomUUID()}/other.txt`]) write(cwd, rel)
  const outside = write(root, 'outside.txt', 'NEVER_READ')
  fs.symlinkSync(outside, path.join(cwd, 'linked.txt'))
  fs.symlinkSync(root, path.join(cwd, 'linked-dir'))
  fs.linkSync(outside, path.join(cwd, 'hard.txt'))
  const result = await tracker.list(id, cwd)
  assert.deepEqual(result.map((a) => [a.path, a.change]), [['empty/new.md', 'added'], ['new.txt', 'added'], ['old.txt', 'modified'], ['results/中文 空格.md', 'added']])
  assert.equal(result.find((a) => a.path.startsWith('results/')).name, '中文 空格.md')
  const count = reads
  await tracker.list(id, cwd); await tracker.list(id, cwd)
  assert.equal(reads, count, 'refresh is cached, not a rescan per poll')
  await tracker.finish(id)
  fs.unlinkSync(path.join(cwd, 'new.txt'))
  assert.ok(!(await tracker.list(id, cwd)).some((a) => a.path === 'new.txt'))
  await tracker.dispose()
})

test('finished/reopened task retains artifacts; restart refreshes baseline without dropping prior output', async () => {
  const f = fixture('reopen')
  write(f.cwd, 'original.md', 'before')
  await f.tracker.begin(f.id, f.cwd)
  write(f.cwd, 'artifact.txt', 'first run')
  write(f.cwd, 'original.md', 'modified')
  await f.tracker.finish(f.id)
  await f.tracker.dispose()
  write(f.cwd, 'offline.txt', 'not a task artifact')
  const reopened = new ArtifactTracker({ storageDir: path.join(root, 'state-reopen') })
  const before = reads
  assert.deepEqual((await reopened.list(f.id, f.cwd)).map((a) => a.path), ['artifact.txt', 'original.md'])
  assert.equal(reads, before, 'cleanly finished task needs no directory enumeration after app reopen')
  await reopened.begin(f.id, f.cwd)
  write(f.cwd, 'second.txt')
  write(f.cwd, 'artifact.txt', 'second run')
  assert.deepEqual((await reopened.list(f.id, f.cwd)).map((a) => [a.path, a.change]), [['artifact.txt', 'added'], ['original.md', 'modified'], ['second.txt', 'added']])
  await reopened.remove(f.id)
  assert.deepEqual(await reopened.list(f.id, f.cwd), [])
  await reopened.dispose()
})

test('unclean app exit recovers changes from pre-launch persisted baseline once', async () => {
  const f = fixture('crash')
  await f.tracker.begin(f.id, f.cwd)
  write(f.cwd, 'not-polled.txt', 'created before app crash')
  const recovered = new ArtifactTracker({ storageDir: path.join(root, 'state-crash') })
  assert.deepEqual((await recovered.list(f.id, f.cwd)).map((a) => a.path), ['not-polled.txt'])
  const count = reads
  await recovered.list(f.id, f.cwd)
  assert.equal(reads, count)
  await recovered.dispose()
})

test('incomplete baseline/depth budget does not call unscanned existing files new', async () => {
  const f = fixture('budget')
  for (let n = 0; n < 40; n++) write(f.cwd, `existing-${n}.txt`)
  const tracker = new ArtifactTracker({ storageDir: path.join(root, 'state-small'), maxEntries: 5 })
  await tracker.begin(f.id, f.cwd)
  assert.deepEqual(await tracker.list(f.id, f.cwd), [])
  await tracker.dispose()
  const deep = fixture('depth')
  write(deep.cwd, 'nested/deeper/old.txt')
  const shallow = new ArtifactTracker({ storageDir: path.join(root, 'state-depth-limit'), maxDepth: 1 })
  await shallow.begin(deep.id, deep.cwd)
  assert.deepEqual(await shallow.list(deep.id, deep.cwd), [])
  await shallow.dispose()
})

test('IDs/path escape, cross-task roots and root replacement rejected', async () => {
  const a = fixture('task-a'), b = fixture('task-b')
  await a.tracker.begin(a.id, a.cwd)
  write(a.cwd, 'artifact.txt')
  assert.equal((await a.tracker.list(a.id, a.cwd)).length, 1)
  await assert.rejects(a.tracker.list(a.id, b.cwd), /不匹配|替换/)
  assert.deepEqual(await a.tracker.list(b.id, b.cwd), [])
  assert.throws(() => a.tracker.list('../../escape', a.cwd), /编号/)
  for (const p of ['../outside.txt', '/tmp/outside.txt', 'C:/a', 'C:\\a', 'dir/../../a', 'file://a', 'a//b', 'a/./b', '.env', 'dir/.hidden', 'dir/password.txt']) {
    assert.equal(isArtifactPath(p), false, p)
    await assert.rejects(a.tracker.authorize(a.id, a.cwd, p), /产物/)
  }
  fs.renameSync(a.cwd, a.cwd + '-old')
  fs.mkdirSync(a.cwd)
  await assert.rejects(a.tracker.list(a.id, a.cwd), /替换/)
  await assert.rejects(a.tracker.authorize(a.id, a.cwd, 'artifact.txt'), /替换/)
})

test('IPC authoritative task validation, trusted sender, actual ExtraFile safe preview and token bridge', async () => {
  const f = fixture('ipc')
  const taskDirectory = (id) => { if (id !== f.id) throw new Error('任务不存在'); return f.cwd }
  attachExtras(window, { artifacts: f.tracker, getTaskDirectory: taskDirectory })
  await assert.rejects(invoke('artifacts', randomUUID()), /不存在/)
  await f.tracker.begin(f.id, f.cwd)
  write(f.cwd, 'unsafe.html', '<script>window.INJECTED=true</script>')
  const list = await invoke('artifacts', f.id)
  assert.deepEqual(list, [{ path: 'unsafe.html', name: 'unsafe.html', change: 'added' }])
  const preview = await invoke('previewArtifact', f.id, list[0].path)
  assert.equal(preview.preview.type, 'text')
  assert.equal(preview.preview.text, '<script>window.INJECTED=true</script>')
  assert.equal(typeof preview.token, 'string')
  await assert.rejects(invoke('previewArtifact', f.id, path.join(f.cwd, 'unsafe.html')), /产物/)
  await assert.rejects(handlers.get('workbench:extras:artifacts')({ sender: { id: 7 }, senderFrame: window.webContents.mainFrame }, f.id), /非主窗口/)
  await assert.rejects(handlers.get('workbench:extras:artifacts')({ sender: window.webContents, senderFrame: { url: window.webContents.mainFrame.url } }, f.id), /非主窗口/)
  const bridged = await extraApi.extras.previewArtifact(f.id, 'unsafe.html')
  assert.deepEqual(bridged, { channel: 'workbench:extras:previewArtifact', args: [f.id, 'unsafe.html'] })
  assert.deepEqual(await extraApi.extras.artifacts(f.id), { channel: 'workbench:extras:artifacts', args: [f.id] })
  fs.unlinkSync(path.join(f.cwd, 'unsafe.html'))
  fs.symlinkSync(path.join(root, 'outside.txt'), path.join(f.cwd, 'unsafe.html'))
  await assert.rejects(files.previewFile(preview.token, window), /路径已变化|替换/)
  await assert.rejects(files.previewFile(preview.token, { ...window, webContents: { id: 7 } }), /授权/)
  await f.tracker.dispose()
})

test('saveFileAs: cancel writes nothing, copies full bytes, native overwrite, original/link/invalid token rejected', async () => {
  const f = fixture('save')
  await f.tracker.begin(f.id, f.cwd)
  const contents = '完整实际内容\n'.repeat(100000)
  const file = write(f.cwd, 'large.txt', contents)
  const identity = await f.tracker.authorize(f.id, f.cwd, 'large.txt')
  const preview = await files.previewArtifactFile(identity, window, () => {})
  assert.equal(preview.preview.type, 'text'); assert.equal(preview.preview.truncated, true)
  const target = path.join(root, 'export.txt')
  saveSelection = { canceled: true, filePath: target }
  assert.deepEqual(await files.savePreviewFileAs(preview.token, window), { ok: false, canceled: true })
  assert.equal(fs.existsSync(target), false)
  saveSelection = { canceled: false, filePath: target }
  assert.deepEqual(await files.savePreviewFileAs(preview.token, window), { ok: true })
  assert.equal(fs.readFileSync(target, 'utf8'), contents)
  assert.ok(saveOptions.properties.includes('showOverwriteConfirmation'))
  fs.writeFileSync(target, 'existing target')
  messageResponse = 0
  assert.deepEqual(await files.savePreviewFileAs(preview.token, window), { ok: false, canceled: true })
  assert.equal(fs.readFileSync(target, 'utf8'), 'existing target')
  messageResponse = 1
  assert.equal((await files.savePreviewFileAs(preview.token, window)).ok, true)
  assert.equal(fs.readFileSync(target, 'utf8'), contents)
  saveSelection = { canceled: false, filePath: file }
  await assert.rejects(files.savePreviewFileAs(preview.token, window), /原文件/)
  const targetLink = path.join(root, 'export-link.txt')
  fs.symlinkSync(target, targetLink)
  saveSelection = { canceled: false, filePath: targetLink }
  await assert.rejects(files.savePreviewFileAs(preview.token, window), /链接/)
  await assert.rejects(files.savePreviewFileAs(file, window), /授权/)
  saveSelection = { canceled: false, filePath: path.join(root, 'must-not-exist.txt') }
  chooseSave = async () => { fs.unlinkSync(file); fs.symlinkSync(path.join(root, 'outside.txt'), file) }
  await assert.rejects(files.savePreviewFileAs(preview.token, window), /替换|变化|ELOOP/)
  chooseSave = null
  assert.equal(fs.existsSync(saveSelection.filePath), false)
  assert.deepEqual(await extraApi.extras.saveFileAs(preview.token), { channel: 'workbench:extras:saveFileAs', args: [preview.token] })
  await f.tracker.dispose()
})

test('task-bound preview authorization is revoked after task removal; never follows parent symlink', async () => {
  const f = fixture('grant-revocation')
  await f.tracker.begin(f.id, f.cwd)
  write(f.cwd, 'sub/artifact.md')
  const identity = await f.tracker.authorize(f.id, f.cwd, 'sub/artifact.md')
  let exists = true
  const preview = await files.previewArtifactFile(identity, window, () => { if (!exists) throw new Error('任务已移除') })
  exists = false
  await assert.rejects(files.previewFile(preview.token, window), /移除/)
  exists = true
  const other = await files.previewArtifactFile(identity, window, () => {})
  fs.renameSync(path.join(f.cwd, 'sub'), path.join(f.cwd, 'sub-old'))
  fs.symlinkSync(path.join(f.cwd, 'sub-old'), path.join(f.cwd, 'sub'))
  await assert.rejects(files.previewFile(other.token, window), /路径已变化/)
  await f.tracker.dispose()
})

test('metadata symlink is never followed; oversized persisted index rejected', async () => {
  const f = fixture('state-link')
  await f.tracker.begin(f.id, f.cwd)
  await f.tracker.finish(f.id)
  await f.tracker.dispose()
  const state = path.join(root, 'state-state-link', f.id + '.json')
  fs.unlinkSync(state)
  fs.symlinkSync(path.join(root, 'outside.txt'), state)
  const reader = new ArtifactTracker({ storageDir: path.dirname(state) })
  await assert.rejects(reader.list(f.id, f.cwd), /普通文件/)
  fs.unlinkSync(state)
  fs.writeFileSync(state, Buffer.alloc(2 * 1024 * 1024 + 1))
  await assert.rejects(reader.list(f.id, f.cwd), /超限/)
  await reader.dispose()
})

test('finished task records evict from memory and remain lazily reloadable', async () => {
  const f = fixture('lru')
  let first
  for (let n = 0; n < 35; n++) {
    const id = randomUUID()
    if (n === 0) first = id
    await f.tracker.begin(id, f.cwd)
    await f.tracker.finish(id)
  }
  const count = reads
  assert.deepEqual(await f.tracker.list(first, f.cwd), [])
  assert.equal(reads, count, 'eviction reloads metadata, not the task directory tree')
  await f.tracker.dispose()
})
