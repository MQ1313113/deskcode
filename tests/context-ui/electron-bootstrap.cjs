// 仅供测试的主进程封套；直接加载已有产品产物，不改产物或源码。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, ipcMain, session, shell } = require('electron')
const root = process.env.DC_CONTEXT_UI_ROOT
const reports = process.env.DC_CONTEXT_UI_REPORT_DIR
const build = process.env.DC_CONTEXT_UI_BUILD_DIR
assert.ok(root && reports && build && process.env.DESKCODE_USERDATA, '请用 run.mjs；必须设置隔离路径')
assert.ok(path.resolve(process.env.DESKCODE_USERDATA).startsWith(path.resolve(root) + path.sep))
const event = (kind, data = {}) => fs.appendFileSync(path.join(reports, 'events.jsonl'), JSON.stringify({ kind, at: Date.now(), ...data }) + '\n')
for (const directory of ['chromium', 'logs']) fs.mkdirSync(path.join(root, directory), { recursive: true })
app.setPath('userData', process.env.DESKCODE_USERDATA)
app.setPath('sessionData', path.join(root, 'chromium'))
app.setPath('logs', path.join(root, 'logs'))
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-component-update')

// 默认拒绝所有网络访问；允许 file/data 及产品本地文件协议。
const allowed = (url) => { try { return ['file:', 'data:', 'about:', 'devtools:', 'chrome:', 'dc-file:', 'dcfile:'].includes(new URL(url).protocol) } catch { return false } }
function attach(s) {
  s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const cancel = !allowed(details.url)
    if (cancel) event('blocked-network', { source: 'chromium', url: details.url })
    callback({ cancel })
  })
}
app.on('session-created', attach)
app.whenReady().then(() => attach(session.defaultSession))
function denied(source, target) {
  event('blocked-network', { source, target: String(target) })
  const error = new Error(`布局回归禁止外部操作：${source} ${target}`)
  error.code = 'ENETUNREACH'
  throw error
}
const net = require('node:net')
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  // 仅允许本地 Unix socket / named pipe；禁止 TCP，包括 loopback。
  if ((first && typeof first === 'object' && first.path) || (typeof first === 'string' && !/^\w+:\/\//.test(first))) return originalConnect.apply(this, args)
  return denied('node-tcp', first?.host || first)
}
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveSrv', 'reverse']) require('node:dns')[name] = (host) => denied('dns', host)
const originalFetch = global.fetch
if (originalFetch) global.fetch = (url, options) => allowed(String(url?.url || url)) ? originalFetch(url, options) : denied('fetch', url)
shell.openExternal = async (url) => denied('shell.openExternal', url)

// 受测 UI 为真实产品。这两个启动 IPC 夹具避免环境向导、认证和动态模型 CLI；
// 不替换任何 tooltip、点击或 Escape 处理器。
const fixture = require('./ipc-fixture.cjs').makeFixture()
const registered = new Set()
const originalHandle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => {
  registered.add(channel)
  if (fixture.handlers[channel]) return originalHandle(channel, (_event, ...args) => fixture.handlers[channel](...args))
  if (channel === 'env:check') return originalHandle(channel, async () => ({ ready: true, supported: true, items: [], claudePath: null }))
  if (channel === 'models:list') return originalHandle(channel, async () => ({ models: [{ value: '', label: '默认模型', short: '默认', hint: 'UI 回归启动夹具' }], source: 'fallback', updatedAt: 0 }))
  return originalHandle(channel, listener)
}
// 产品独立预热可能探测 bundled/global CLI；禁止运行，避免触及真实账号。
// 产品常规探测会自行处理 ENOENT。
const cp = require('node:child_process')
const originalSpawn = cp.spawn
cp.spawn = function (file, args, ...rest) {
  if (/claude/i.test(String(file)) || (args || []).some((arg) => /claude.*\.(?:js|mjs|cjs|exe)$/i.test(String(arg)))) {
    event('blocked-cli-probe', { file: String(file) })
    throw Object.assign(new Error('CLI disabled in layout regression'), { code: 'ENOENT' })
  }
  return originalSpawn.call(this, file, args, ...rest)
}
const originalExecFile = cp.execFile
cp.execFile = function (file, ...args) {
  if (/claude/i.test(String(file))) {
    event('blocked-cli-probe', { file: String(file) })
    const error = Object.assign(new Error('CLI disabled in layout regression'), { code: 'ENOENT' })
    const callback = args.at(-1)
    if (typeof callback === 'function') { queueMicrotask(() => callback(error, '', '')); return { kill() {}, on() { return this } } }
    throw error
  }
  // 不读取机器真实登录配置；这里只需执行 env。
  if (['/bin/sh', '/bin/bash', '/bin/zsh'].includes(String(file)) && Array.isArray(args[0]) && args[0].includes('-ilc')) {
    file = '/bin/bash'
    args[0] = ['--noprofile', '--norc', '-c', args[0].at(-1)]
  }
  return originalExecFile.call(this, file, ...args)
}

let finished = false
function fatal(error) {
  if (finished) return
  finished = true
  const message = error?.stack || String(error)
  event('harness-error', { error: message })
  fs.writeFileSync(path.join(reports, 'summary.json'), JSON.stringify({ failed: 1, tests: [], error: message }, null, 2) + '\n')
  console.error(message)
  app.exit(1)
}
process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)

require(path.join(build, 'main/index.js'))
app.whenReady().then(() => {
  for (const [channel, handler] of Object.entries(fixture.handlers)) {
    if (!registered.has(channel)) originalHandle(channel, (_event, ...args) => handler(...args))
  }
})
app.whenReady().then(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  let win
  const end = Date.now() + 45_000
  while (Date.now() < end) {
    win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (win && !win.webContents.isLoadingMainFrame() && await win.webContents.executeJavaScript('Boolean(window.api && window.__contextStore && document.querySelector(".sidebar"))')) break
    await sleep(100)
  }
  assert.ok(win && Date.now() < end, 'Existing application renderer/preload did not become ready')
  assert.ok(win.webContents.getURL().startsWith('file:'), 'Must load existing built renderer, not a dev server')
  win.setSize(1280, 800)
  win.show()
  win.focus()
  win.webContents.focus()
  win.webContents.on('console-message', (_event, ...args) => event('renderer-console', { details: args.map(String) }))
  event('started', { electron: process.versions.electron, chromium: process.versions.chrome, url: win.webContents.getURL(), userData: app.getPath('userData') })
  const { runSuite } = require('./suite.cjs')
  const summary = await runSuite(win, reports, { root, fixture })
  fs.writeFileSync(path.join(reports, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  finished = true
  // 有限时 UI 回归：退出本测试 Electron，不等待产品退出协调弹窗。
  app.exit(summary.failed ? 1 : 0)
}).catch(fatal)
