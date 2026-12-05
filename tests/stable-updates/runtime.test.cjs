'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const JSZip = require('jszip')
const repo = path.resolve(__dirname, '../..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-stable-tests-'))
const config = path.join(temp, 'tsconfig.json')
fs.writeFileSync(config, JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'Node16', moduleResolution: 'Node16', noCheck: true, skipLibCheck: true, esModuleInterop: true, types: ['node'], typeRoots: [path.join(repo, 'node_modules/@types')], rootDir: path.join(repo, 'src'), outDir: path.join(temp, 'js'), paths: { '@shared/*': [path.join(repo, 'src/shared/*')] } }, files: ['main/index.ts', 'main/updater.ts', 'main/stableUpdateZip.ts', 'shared/stableUpdates.ts', 'shared/version.ts'].map(p => path.join(repo, 'src', p)) }))
execFileSync(process.execPath, [path.join(repo, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: repo })
const code = name => fs.readFileSync(path.join(temp, 'js', name + '.js'), 'utf8')
const load = (name, stubs = {}, extra = {}) => {
  const exports = {}
  vm.runInNewContext(code(name), { exports, require: id => Object.hasOwn(stubs, id) ? stubs[id] : require(id), __dirname: path.join(repo, 'out/main'), Buffer, process, console, URL, TextDecoder, Response, AbortController, AbortSignal, setTimeout, clearTimeout, setInterval, clearInterval, ...extra })
  return exports
}
const stable = load('shared/stableUpdates'), version = load('shared/version')
test.after(() => fs.rmSync(temp, { recursive: true, force: true }))

test('稳定渠道拒绝 draft/prerelease、版本后缀与 ClassicPreview/错误版本附件', () => {
  for (const tag of ['v0.4.2', '0.4.3', 'v12.30.4']) assert.equal(stable.isStableUpdateVersion(tag), true)
  for (const tag of ['v0.4.2-preview.1', 'v0.5.0-beta.1', 'v01.4.2', 'v0.4', '../0.4.2', '', null]) assert.equal(stable.isStableUpdateVersion(tag), false)
  for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: 'v0.5.0-preview.1' }]) assert.throws(() => stable.assertStableRelease({ tag_name: 'v0.4.3', ...patch }))
  const assets = ['DeskCodeClassicPreview-0.4.3-win-x64.zip', 'DeskCodePreview-0.4.3-win-x64.zip', 'DeskCode-0.4.2-win-x64.zip', 'DeskCode-0.4.3-win-x64-setup.exe', 'DeskCode-0.4.3-win-x64.zip'].map(name => ({ name, state: 'uploaded' }))
  assert.equal(stable.stableUpdateAsset({ tag_name: 'v0.4.3', assets }, 'win-x64.zip').name, 'DeskCode-0.4.3-win-x64.zip')
  assert.equal(stable.stableUpdateAsset({ tag_name: 'v0.4.3', assets }, 'win-arm64.zip'), undefined)
  assert.equal(stable.stableUpdateAsset({ tag_name: 'v0.4.3', assets: [{ name: 'DeskCode-0.4.3-win-x64.zip', state: 'new' }] }, 'win-x64.zip'), undefined)
  assert.equal(version.isNewer('0.4.2', '0.3.7'), true)
  assert.equal(version.isNewer('0.4.2', '0.4.0'), true)
  assert.equal(version.isNewer('0.4.3', '0.4.2'), true)
  assert.equal(version.isNewer('0.4.3', '0.3.7'), true)
})

function runtime({ packaged = true, env = {}, switchPath = '', failStore = false, pending = [], running = [], responses = [] } = {}) {
  const calls = [], handlers = {}, appEvents = {}, userPaths = { appData: '/profile', userData: switchPath || '/profile/DeskCodeClassicPreview' }
  let readyResolve
  const app = { isPackaged: packaged, commandLine: { hasSwitch: s => s === 'user-data-dir' && !!switchPath }, setName: n => calls.push(['name', n]), setPath: (k, v) => { userPaths[k] = v }, getPath: k => userPaths[k], setAppUserModelId: n => calls.push(['aumid', n]), requestSingleInstanceLock: () => true, on: (n, cb) => { appEvents[n] = cb }, whenReady: () => new Promise(resolve => { readyResolve = resolve }), getVersion: () => '0.4.2', quit: () => calls.push(['quit']), exit: n => calls.push(['exit', n]) }
  class BrowserWindow {
    constructor() { calls.push(['window']); this.webContents = { mainFrame: { url: 'file://' + path.join(repo, 'out/renderer/index.html') }, once() {}, setWindowOpenHandler() {}, on() {}, send() {} } }
    on() {} isDestroyed() { return false } isMinimized() { return false } show() {} focus() {} loadFile() { return Promise.resolve() } isFocused() { return true }
    static getAllWindows() { return [] }
  }
  const store = { initStore() { calls.push(['store']); if (failStore) { const e = new Error('MIGRATION_STOP backup=/safe/local'); e.name = 'StableMigrationError'; throw e } }, getSettings: () => ({ theme: 'system', servicesOnQuit: 'keep' }), getTaskMeta: () => ({ title: 'task' }), flushStore: () => calls.push(['flush']) }
  let pendingIndex = 0
  const engine = { pendingPermissions: () => pending[Math.min(pendingIndex++, pending.length - 1)] || [], describePermission: () => ({ title: '需要你确认：执行命令', detail: '' }), listTasks: async () => running, setEmitter() {}, reconcileStale: () => calls.push(['reconcile']), shutdownAll: () => calls.push(['shutdown']) }
  const services = { liveServices: () => [], detachAll: () => calls.push(['detach']), initServices: () => calls.push(['services']), flushServices: () => calls.push(['flush-services']) }
  const update = { initUpdater: () => calls.push(['updater']), getUpdateState: () => ({ status: 'ready', canAutoInstall: true, current: '0.4.2' }), installUpdate: async () => { calls.push(['install']); return { ok: true } }, shutdownUpdater: () => calls.push(['shutdown-updater']) }
  const dialog = { showMessageBox: async () => { calls.push(['confirm']); return { response: responses.shift() ?? 0 } }, showErrorBox: (title, detail) => calls.push(['startup-error', title, detail]) }
  const stubs = { electron: { app, BrowserWindow, dialog, ipcMain: { handle: (ch, fn) => { handlers[ch] = fn } }, nativeTheme: {}, Menu: { setApplicationMenu() {}, buildFromTemplate: x => x }, shell: {}, clipboard: {} }, './store': store, './engine': engine, './services': services, './updater': update, './files': { registerFileScheme() {}, installFileProtocol() {} }, './oplog': { oplog: (...x) => calls.push(['oplog', ...x]), onOpLog() {} }, './notify': { initNotify() {}, refreshBadge() {} }, './models': { initModels() {} }, './search': { initSearch() {} }, './folders': { onFolderMoved() {}, onMissingChanged() {} }, './claude': { loadShellEnv: () => Promise.resolve(), findClaude() {} }, './classicDirectoryImport': { ClassicDirectoryImport: class { dispose() {} } }, '@shared/attachments': {} }
  const exports = {}
  vm.runInNewContext(code('main/index') + '\nexports._test={requestExit,registerIpc,createWindow,getWin:()=>win};', { exports, require: id => Object.hasOwn(stubs, id) ? stubs[id] : id.startsWith('./') ? {} : require(id), __dirname: path.join(repo, 'out/main'), process: { platform: 'win32', arch: 'x64', env }, Buffer, console, Error, URL, setTimeout, clearTimeout, setInterval: () => ({ unref() {} }) })
  return { calls, paths: userPaths, ready: readyResolve, api: exports._test, handlers }
}

test('正式运行时精确使用旧 DeskCode 数据目录与身份、生产忽略测试覆盖', () => {
  const f = runtime({ env: { DESKCODE_USERDATA: '/malicious/preview' }, switchPath: '/other-preview' })
  assert.equal(f.paths.userData, '/profile/DeskCode')
  assert.ok(f.calls.some(x => x[0] === 'name' && x[1] === 'DeskCode'))
  assert.ok(f.calls.some(x => x[0] === 'aumid' && x[1] === 'com.deskcode.app'))
  assert.equal(runtime({ packaged: false, env: { DESKCODE_USERDATA: '/isolated-test' } }).paths.userData, '/isolated-test')
  assert.equal(runtime({ packaged: false, switchPath: '/explicit-test' }).paths.userData, '/explicit-test')
})

test('更新IPC仍只接受可信本地主页面，拒绝其他窗口、子框架与导航页面', async () => {
  const f = runtime(); f.api.createWindow(); f.api.registerIpc()
  const sender = f.api.getWin().webContents, senderFrame = sender.mainFrame
  assert.equal((await f.handlers['update:state']({ sender, senderFrame })).status, 'ready')
  await assert.rejects(f.handlers['update:install']({ sender: {}, senderFrame }), /只接受本地/)
  await assert.rejects(f.handlers['update:install']({ sender, senderFrame: { url: senderFrame.url } }), /只接受本地/)
  senderFrame.url = 'https://example.invalid/injected'
  await assert.rejects(f.handlers['update:install']({ sender, senderFrame }), /只接受本地/)
  assert.equal(f.calls.some(x => x[0] === 'install'), false)
})

test('迁移失败封闭退出：不创建窗口、不启动服务/更新器、不写入收尾', async () => {
  const f = runtime({ failStore: true }); f.ready(); await new Promise(resolve => setImmediate(resolve))
  assert.ok(f.calls.some(x => x[0] === 'startup-error' && x[2].includes('MIGRATION_STOP')))
  assert.ok(f.calls.some(x => x[0] === 'exit' && x[1] === 1))
  for (const name of ['window', 'updater', 'services', 'reconcile', 'oplog', 'flush', 'flush-services']) assert.equal(f.calls.some(x => x[0] === name), false, name)
})

test('启动严格先完成 store.initStore，再初始化有副作用模块与UI', async () => {
  const f = runtime(); f.ready(); await new Promise(resolve => setImmediate(resolve))
  const at = name => f.calls.findIndex(x => x[0] === name)
  for (const name of ['updater', 'services', 'reconcile', 'oplog', 'window']) assert.ok(at(name) > at('store'), name)
})

test('取消审批不会启动安装器，重复更新请求单飞且确认完成后才安装/退出', async () => {
  const item = { requestId: 'permission-a', taskId: 'task-a' }
  const canceled = runtime({ pending: [[item]], responses: [0] })
  assert.equal((await canceled.api.requestExit('update')).canceled, true)
  assert.equal(canceled.calls.some(x => x[0] === 'install'), false)
  const f = runtime({ pending: [[item], [], []], running: [{ state: 'running', title: 'real task' }], responses: [1, 1] })
  const a = f.api.requestExit('update'), b = f.api.requestExit('update')
  assert.equal(a, b)
  assert.equal((await a).ok, true)
  assert.equal(f.calls.filter(x => x[0] === 'install').length, 1)
  assert.ok(f.calls.findIndex(x => x[0] === 'install') > f.calls.map(x => x[0]).lastIndexOf('confirm'))
  assert.ok(f.calls.some(x => x[0] === 'quit'))
})

test('退出期间新出现的权限确认不能复用上一项许可', async () => {
  const a = { requestId: 'a', taskId: 'task' }, b = { requestId: 'b', taskId: 'task' }
  const f = runtime({ pending: [[a], [], [b]], responses: [1, 0] })
  assert.equal((await f.api.requestExit('update')).canceled, true)
  assert.equal(f.calls.filter(x => x[0] === 'confirm').length, 2)
  assert.equal(f.calls.some(x => x[0] === 'install'), false)
})

function updater({ release, packaged = false, platform = 'linux', env = {}, zip, hash, pending } = {}) {
  const dir = fs.mkdtempSync(path.join(temp, 'profile-')), calls = [], emitted = [], settings = { autoCheckUpdate: false, updateMode: 'manual', updateRepo: '', updateTokenEnc: '', proxy: '' }
  const target = path.join(dir, 'installed', 'DeskCode.app')
  if (pending) { fs.mkdirSync(path.join(dir, 'updates')); fs.writeFileSync(path.join(dir, 'updates/pending.json'), JSON.stringify(pending)) }
  const app = { isPackaged: packaged, getVersion: () => '0.4.2', getPath: () => dir, getAppPath: () => path.join(dir, 'missing-package') }
  const store = { getSettings: () => settings, patchSettings: p => Object.assign(settings, p), decryptSecret: () => '', allNotifications: () => [], patchNotification() {} }
  const fetch = async url => { calls.push(['fetch', String(url)]); return /releases\/latest$/.test(String(url)) ? new Response(JSON.stringify(release), { headers: { 'Content-Type': 'application/json' } }) : new Response('', { status: 404 }) }
  const download = async opts => { calls.push(['download']); fs.writeFileSync(opts.dest, zip); return { size: zip.length, used: ['fixture'], viaMirror: false } }
  const sha256File = async file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  const stubs = { electron: { app, net: { fetch }, session: { defaultSession: { setProxy: async () => {} } }, shell: { openExternal: url => calls.push(['open', url]) } }, './store': store, './notify': { notify: x => calls.push(['notification', x]), refreshBadge() {} }, './oplog': { oplog: (...x) => calls.push(['log', ...x]) }, './download': { BUILTIN_MIRRORS: [], download, sha256File, isTransient: () => false, mirrorLabel: x => x }, './windows-updater/helper-resource': {}, './stableUpdateZip': load('main/stableUpdateZip'), '@shared/stableUpdates': stable, '@shared/version': version, '@shared/update-config': { DEFAULT_UPDATE_REPO: 'MQ1313113/deskcode' } }
  const api = load('main/updater', stubs, { process: { ...process, platform, arch: 'x64', env: { ...process.env, ...env }, execPath: platform === 'darwin' ? '/Applications/DeskCode.app/Contents/MacOS/DeskCode' : process.execPath }, setInterval: () => ({ unref() {} }), clearInterval() {} })
  api.initUpdater({ emit: (_ch, state) => emitted.push(state), getWin: () => null }); api.shutdownUpdater()
  return { api, dir, target, calls, emitted, settings }
}

const rel = (patch = {}) => ({ tag_name: 'v0.4.3', draft: false, prerelease: false, html_url: 'https://evil.invalid', assets: [], body: 'Stable notes', ...patch })
test('真实更新器稳定检查：拒绝预发布、无匹配附件不下载、发布链接不可被响应劫持', async () => {
  for (const release of [rel({ prerelease: true }), rel({ tag_name: 'v0.4.3-preview.1' }), rel({ draft: true })]) {
    const f = updater({ release }); assert.equal((await f.api.checkForUpdate({ manual: true })).status, 'error')
    assert.equal(f.calls.some(x => x[0] === 'download'), false)
  }
  const f = updater({ release: rel({ assets: [{ name: 'DeskCodeClassicPreview-0.4.3-linux-x64.zip' }] }) })
  const state = await f.api.checkForUpdate({ manual: true })
  assert.equal(state.status, 'available'); assert.equal(state.info.assetName, undefined)
  assert.equal(state.info.pageUrl, 'https://github.com/MQ1313113/deskcode/releases/tag/v0.4.3')
})

test('打包正式版忽略测试 API / DRYRUN 环境，生产网络固定为 GitHub', async () => {
  const f = updater({ packaged: true, release: rel(), env: { DESKCODE_UPDATE_API: 'http://evil.invalid', DESKCODE_UPDATE_DRYRUN: '1' } })
  const state = await f.api.checkForUpdate({ manual: true })
  assert.equal(state.canAutoInstall, false)
  assert.ok(f.calls.some(x => x[0] === 'fetch' && x[1] === 'https://api.github.com/repos/MQ1313113/deskcode/releases/latest'))
  assert.ok(!f.calls.some(x => String(x[1]).includes('evil.invalid')))
})

test('缺少官方 SHA-256 时停止，不下载、不提取、不进入 ready', async () => {
  const f = updater({ release: rel({ assets: [{ name: 'DeskCode-0.4.3-linux-x64.zip', url: '', browser_download_url: 'https://example.invalid/asset' }] }) })
  await f.api.checkForUpdate({ manual: true }); const state = await f.api.downloadUpdate({ manual: true })
  assert.equal(state.status, 'error'); assert.match(state.error, /SHA-256/)
  assert.equal(f.calls.some(x => x[0] === 'download'), false)
})

test('真实 ZIP 校验、系统解压、dry-run 安装脚本替换和备份均执行', async () => {
  const archive = new JSZip()
  archive.file('DeskCode.app/Contents/MacOS/DeskCode', '#!/bin/sh\necho new\n', { unixPermissions: 0o100755 })
  archive.file('DeskCode.app/Contents/Resources/app.asar', 'new-resources')
  const zip = await archive.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' })
  const hash = crypto.createHash('sha256').update(zip).digest('hex')
  const f = updater({ zip, release: rel({ assets: [{ name: 'DeskCode-0.4.3-linux-x64.zip', digest: 'sha256:' + hash, url: '', browser_download_url: 'https://example.invalid/asset' }] }), env: { DESKCODE_UPDATE_DRYRUN: '1' } })
  // 指向一次性测试目录；安装脚本不打开或退出任何真实应用。
  const target = path.join(f.dir, 'target.app')
  fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'old-sentinel'), 'old')
  // VM process.env is isolated; set target through the captured VM environment in a fresh updater.
  const g = updater({ zip, release: rel({ assets: [{ name: 'DeskCode-0.4.3-linux-x64.zip', digest: 'sha256:' + hash, url: '', browser_download_url: 'https://example.invalid/asset' }] }), env: { DESKCODE_UPDATE_DRYRUN: '1', DESKCODE_UPDATE_TARGET: target } })
  await g.api.checkForUpdate({ manual: true })
  assert.equal((await g.api.downloadUpdate({ manual: true })).status, 'ready')
  assert.equal((await g.api.installUpdate()).ok, true)
  for (let i = 0; i < 100 && !fs.existsSync(path.join(target, 'Contents/MacOS/DeskCode')); i++) await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(fs.existsSync(path.join(target, 'Contents/MacOS/DeskCode')))
  assert.equal(fs.readFileSync(path.join(target + '.old', 'old-sentinel'), 'utf8'), 'old')
  assert.match(fs.readFileSync(path.join(g.dir, 'updates/install.log'), 'utf8'), /新版本已就位/)
})

test('重启检查不删除 pending 中注入的任意旧数据备份路径', async () => {
  const important = path.join(temp, 'important-old-data'); fs.mkdirSync(important); fs.writeFileSync(path.join(important, 'settings'), 'keep')
  const f = updater({ pending: { from: '0.3.7', to: '0.4.2', backup: important } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fs.readFileSync(path.join(important, 'settings'), 'utf8'), 'keep')
  assert.ok(f.calls.some(x => x[0] === 'log' && x[2] === 'update.installed'))
})

test('更新 ZIP 在解压前拒绝路径越界和符号链接写入', async () => {
  const { validateZip } = load('main/stableUpdateZip')
  const limits = { entries: 100, total: 1000000, entry: 100000, symlinks: false }
  for (const name of ['../outside', '/absolute', 'C:/drive', 'folder\\escape']) {
    const zip = new JSZip(); zip.file(name, 'unsafe')
    await assert.rejects(validateZip(await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }), limits))
  }
  const zip = new JSZip(); zip.file('link', '../outside', { unixPermissions: 0o120777 })
  await assert.rejects(validateZip(await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }), limits))
})

test('正式更新UI恢复下载、取消、重启安装和错误反馈；身份非预览', () => {
  const ui = fs.readFileSync(path.join(repo, 'src/renderer/src/components/Update.tsx'), 'utf8')
  for (const action of ['api.update.download()', 'api.update.cancel()', 'api.update.install()', 'api.update.skip()']) assert.ok(ui.includes(action))
  for (const text of ['下载并更新', '重启并更新', '取消下载', '正式稳定版']) assert.ok(ui.includes(text))
  assert.ok(!ui.includes('经典预览版')); assert.ok(!ui.includes('不会后台下载、重启或替换'))
})
