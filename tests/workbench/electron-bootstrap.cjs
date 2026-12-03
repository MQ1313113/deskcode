const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, dialog, ipcMain, session } = require('electron')
const root = process.env.DC_WORKBENCH_ROOT
assert.ok(root && root.startsWith('/tmp/deskcode040-qa/runs/'), 'Use run.mjs; isolated /tmp fixture is required')
assert.equal(process.env.HOME, path.join(root, 'home'))
assert.equal(process.env.DESKCODE_USERDATA, path.join(root, 'userData'))
const phase = process.argv.at(-1)
assert.ok(['initial', 'reopen'].includes(phase))
const reports = path.join(root, 'reports')
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'fixture.json')))
const audit = { events: [], cp: [], ipc: [], legacyReads: [], modelLoads: [] }
const event = (kind, data = {}) => {
  const entry = { kind, phase, at: Date.now(), ...data }
  audit.events.push(entry)
  fs.appendFileSync(path.join(reports, `${phase}-events.jsonl`), JSON.stringify(entry) + '\n')
}
app.setPath('userData', process.env.DESKCODE_USERDATA)
app.setPath('sessionData', path.join(root, 'chromium'))
app.setPath('logs', path.join(root, 'logs'))
app.disableHardwareAcceleration()
for (const name of ['disable-background-networking', 'disable-component-update', 'disable-sync']) app.commandLine.appendSwitch(name)
// Defense in depth. The network namespace, not this callback, also covers shell/native children.
function protect(s) {
  s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const cancel = /^(?:https?|wss?|ftp):/i.test(details.url)
    if (cancel) event('blocked-network', { url: details.url })
    callback({ cancel })
  })
}
app.on('session-created', protect)
app.whenReady().then(() => protect(session.defaultSession))

let picks = [fixture.projectA, fixture.projectB]
function options(args) { return args.find((item) => item && typeof item === 'object' && !item.webContents) || {} }
// Only native directory/file selections and confirmation choices are fixtures.
// IPC handlers, PTY driver, input/output subscriptions and actual UI are untouched.
dialog.showOpenDialog = async (...args) => {
  const opts = options(args)
  const isFile = opts.properties?.includes('openFile') && !opts.properties?.includes('openDirectory')
  const chosen = isFile ? path.join(fixture.projectA, '文件 中文 $ [1] \' &.txt') : picks.shift()
  event('fixture-open-dialog', { title: opts.title, chosen })
  if (!chosen) throw new Error('Unexpected extra native directory selection; update the fixture explicitly')
  return { canceled: false, filePaths: [chosen] }
}
dialog.showMessageBox = async (...args) => {
  const opts = options(args)
  const buttons = opts.buttons || []
  // Do NOT opt into importing old metadata or model history.
  const keep = buttons.findIndex((text) => /仅保留旧数据/.test(text))
  const stop = buttons.findIndex((text) => /停止.*退出|停止.*终端|确认|继续/.test(text))
  const response = keep >= 0 ? keep : stop >= 0 ? stop : opts.defaultId ?? 0
  event('fixture-confirm-dialog', { title: opts.title, message: opts.message, buttons, response })
  return { response, checkboxChecked: false }
}
const originalHandle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => originalHandle(channel, function (e, ...args) {
  const entry = { channel, args, at: Date.now() }
  audit.ipc.push(entry)
  event('ipc-observed', entry)
  return listener.call(this, e, ...args)
})
const cp = require('node:child_process')
for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
  const original = cp[method]
  cp[method] = function (...args) {
    const entry = { method, file: String(args[0]), args: Array.isArray(args[1]) ? args[1] : undefined, at: Date.now() }
    audit.cp.push(entry)
    event('process-observed', entry)
    return original.apply(this, args)
  }
}
const Module = require('node:module')
const originalLoad = Module._load
Module._load = function (request, ...args) {
  if (/anthropic|claude-agent|codex|gemini/i.test(String(request))) {
    audit.modelLoads.push(String(request))
    event('model-module-load', { request: String(request) })
  }
  return originalLoad.call(this, request, ...args)
}
// Observe filesystem access to seeded fake model/account files (never read real accounts).
const modelRoots = ['.claude', '.codex', '.gemini', '.claude.json'].map((name) => path.join(root, 'home', name))
const oldSettings = path.join(root, 'userData/data/settings.json')
for (const method of ['readFileSync', 'readFile', 'openSync', 'open', 'readdirSync', 'readdir', 'accessSync', 'access', 'statSync', 'lstatSync']) {
  const original = fs[method]
  fs[method] = function (file, ...args) {
    if (typeof file === 'string' && (file === oldSettings || modelRoots.some((directory) => file === directory || file.startsWith(directory + path.sep)))) {
      const entry = { method, file, at: Date.now() }
      audit.legacyReads.push(entry)
      event('legacy-access', entry)
    }
    return original.call(this, file, ...args)
  }
}
let done = false
function fatal(error) {
  if (done) return
  done = true
  const message = error.stack || String(error)
  event('harness-error', { error: message })
  fs.writeFileSync(path.join(reports, `${phase}-summary.json`), JSON.stringify({ phase, failed: 1, tests: [{ name: '测试引导或先决条件', status: 'fail', error: message }] }, null, 2) + '\n')
  console.error(message)
  app.exit(1)
}
process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)
// This exact built product module registers all real handlers, creates the real window,
// installs the real preload and loads the real built renderer. No alternate terminal.
require(path.join(root, 'app/out/main/index.js'))
app.whenReady().then(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const end = Date.now() + 15_000
  let win
  while (Date.now() < end) {
    win = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
    if (win && !win.webContents.isLoadingMainFrame() && await win.webContents.executeJavaScript('Boolean(window.desk && document.querySelector(".app"))')) break
    await sleep(50)
  }
  assert.ok(win && Date.now() < end, 'New window.desk renderer must become ready; old out/window.api is not a substitute')
  assert.ok(win.webContents.getURL().startsWith('file:'), 'A real built renderer is required, never a dev server')
  assert.equal(app.getVersion(), '0.4.0')
  assert.equal(app.getPath('userData'), path.join(root, 'userData'))
  assert.ok(!fs.existsSync('/home/ubuntu/deskcode'), 'Real /home/ubuntu must be hidden in this mount namespace')
  win.setContentSize(1360, 880)
  win.show(); win.focus(); win.webContents.focus()
  event('started', { electron: process.versions.electron, chromium: process.versions.chrome, url: win.webContents.getURL(), home: process.env.HOME, userData: app.getPath('userData') })
  const { runSuite } = require('./suite.cjs')
  const summary = await runSuite(win, { root, reports, fixture, audit, event, phase })
  fs.writeFileSync(path.join(reports, `${phase}-summary.json`), JSON.stringify(summary, null, 2) + '\n')
  done = true
  if (summary.failed) { app.exit(1); return }
  // Exercise real orderly shutdown. A fallback is a failure, not a passed persistence test.
  const watchdog = setTimeout(() => { console.error('Product did not quit after tests'); app.exit(1) }, 5_000)
  watchdog.unref()
  app.quit()
}).catch(fatal)
