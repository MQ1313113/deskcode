// Offline-only Electron host. Never imports production main/engine/SDK/CLI.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, ipcMain, session, shell } = require('electron')
const root = process.env.DC_PAGINATION_UI_ROOT
const reports = process.env.DC_PAGINATION_UI_REPORT_DIR
const build = process.env.DC_PAGINATION_UI_BUILD_DIR
assert.ok(root && reports && build && process.env.DESKCODE_USERDATA, '请用 run.mjs；要求独立构建与临时profile')
assert.ok(path.resolve(process.env.DESKCODE_USERDATA).startsWith(path.resolve(root) + path.sep))
const events = []
const event = (kind, data = {}) => { const entry = { kind, at: Date.now(), ...data }; events.push(entry); fs.appendFileSync(path.join(reports, 'events.jsonl'), JSON.stringify(entry) + '\n') }
for (const dir of ['chromium', 'logs']) fs.mkdirSync(path.join(root, dir), { recursive: true })
app.setPath('userData', process.env.DESKCODE_USERDATA)
app.setPath('sessionData', path.join(root, 'chromium'))
app.setPath('logs', path.join(root, 'logs'))
app.disableHardwareAcceleration()
for (const key of ['disable-background-networking', 'disable-component-update', 'disable-sync']) app.commandLine.appendSwitch(key)
const allowed = value => { try { return ['file:', 'data:', 'blob:', 'about:', 'devtools:', 'chrome:'].includes(new URL(value).protocol) } catch { return false } }
function denied(source, target) {
  event('forbidden-operation', { source, target: String(target) })
  throw Object.assign(new Error('离线状态回归禁止外部操作：' + source), { code: 'ENETUNREACH' })
}
const net = require('node:net'), originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  if ((first && typeof first === 'object' && first.path) || typeof first === 'string' && !/^\w+:\/\//.test(first)) return originalConnect.apply(this, args)
  return denied('node-tcp', first?.host || first)
}
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveSrv', 'reverse']) require('node:dns')[name] = target => denied('dns', target)
if (global.fetch) { const fetch = global.fetch; global.fetch = (url, opts) => allowed(String(url?.url || url)) ? fetch(url, opts) : denied('fetch', url) }
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) require('node:child_process')[name] = file => denied('child_process.' + name, file)
for (const name of ['openExternal', 'openPath', 'showItemInFolder']) shell[name] = target => denied('shell.' + name, target)
function attach(s) {
  s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, done) => {
    const cancel = !allowed(details.url)
    if (cancel) event('forbidden-operation', { source: 'chromium', target: details.url })
    done({ cancel })
  })
}
app.on('session-created', attach)
let finished = false
function fatal(error) {
  if (finished) return
  finished = true
  const message = error?.stack || String(error)
  event('harness-error', { error: message })
  fs.writeFileSync(path.join(reports, 'summary.json'), JSON.stringify({ passed: 0, failed: 1, tests: [], error: message }, null, 2) + '\n')
  console.error(message); app.exit(1)
}
process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)
app.whenReady().then(async () => {
  attach(session.defaultSession)
  const version = process.env.DC_PAGINATION_UI_VERSION
  const fixture = require('./ipc-fixture.cjs').makeFixture({ root, version, userData: app.getPath('userData') })
  fs.mkdirSync(fixture.cwd, { recursive: true })
  for (const [channel, handler] of Object.entries(fixture.handlers)) ipcMain.handle(channel, (_e, ...args) => handler(...args))
  // All known preload invoke channels outside the explicit fixture fail closed.
  const preloadSource = fs.readFileSync(path.resolve(__dirname, '../../src/preload/index.ts'), 'utf8')
  for (const match of preloadSource.matchAll(/invoke\('([^']+)'/g)) {
    const channel = match[1]
    if (!fixture.handlers[channel]) ipcMain.handle(channel, (_e, ...args) => denied('unmocked-ipc:' + channel, JSON.stringify(args)))
  }
  const win = new BrowserWindow({ width: 1280, height: 800, minWidth: 980, minHeight: 620, show: false, backgroundColor: '#101014', titleBarStyle: 'hidden', webPreferences: { preload: path.join(build, 'preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: false, webSecurity: true } })
  fixture.wc = win.webContents
  win.webContents.setWindowOpenHandler(({ url }) => { event('forbidden-operation', { source: 'window-open', target: url }); return { action: 'deny' } })
  win.webContents.on('will-navigate', (e, url) => { if (!allowed(url)) { e.preventDefault(); event('forbidden-operation', { source: 'navigate', target: url }) } })
  win.webContents.on('console-message', (_e, ...args) => event('renderer-console', { details: args.map(String) }))
  win.webContents.on('render-process-gone', (_e, details) => fatal(Error('renderer process gone: ' + JSON.stringify(details))))
  await win.loadFile(path.join(build, 'renderer/index.html'))
  assert.ok(win.webContents.getURL().startsWith('file:'))
  win.show(); win.focus(); win.webContents.focus()
  event('started', { electron: process.versions.electron, chromium: process.versions.chrome, version, url: win.webContents.getURL(), root, userData: app.getPath('userData'), offlineMain: true })
  const summary = await require('./suite.cjs').runSuite(win, reports, { fixture, events })
  fixture.clear()
  fs.writeFileSync(path.join(reports, 'ipc-calls.json'), JSON.stringify(fixture.calls, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
  finished = true; app.exit(summary.failed ? 1 : 0)
}).catch(fatal)
