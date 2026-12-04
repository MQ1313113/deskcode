const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, dialog, ipcMain, session } = require('electron')
const root = process.env.DC_CHAT_PREVIEW_ROOT
assert.ok(root && /^\/tmp\/deskcode-\d+\.\d+\.\d+-preview\.\d+-chat-qa\/runs\/run-[a-zA-Z0-9]+$/.test(root), 'Run the isolated harness')
assert.equal(process.env.HOME, path.join(root, 'home'))
const phase = process.argv.at(-1)
assert.ok(['initial', 'reopen'].includes(phase))
const reports = path.join(root, 'reports')
const fixture = JSON.parse(fs.readFileSync(path.join(root, 'fixture.json')))
const audit = { ipc: [], cp: [], modelLoads: [], legacyReads: [], dialogs: [], allowQuit: false }
const event = (kind, fields = {}) => fs.appendFileSync(path.join(reports, `${phase}-events.jsonl`), JSON.stringify({ kind, at: Date.now(), phase, ...fields }) + '\n')
app.setPath('userData', path.join(root, 'userData'))
app.setPath('sessionData', path.join(root, 'chromium'))
app.setPath('logs', path.join(root, 'logs'))
app.disableHardwareAcceleration()
for (const name of ['disable-background-networking', 'disable-component-update', 'disable-sync']) app.commandLine.appendSwitch(name)
function protect(s) {
  s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const cancel = /^(?:https?|wss?|ftp):/i.test(details.url)
    if (cancel) event('blocked-network', { url: details.url })
    callback({ cancel })
  })
}
app.on('session-created', protect)
app.whenReady().then(() => protect(session.defaultSession))
const picks = [fixture.projectA, fixture.projectB]
function options(args) { return args.find((item) => item && typeof item === 'object' && !item.webContents) || {} }
dialog.showOpenDialog = async (...args) => {
  const opts = options(args)
  assert.ok(opts.properties?.includes('openDirectory'), 'Only explicit project-directory selection is fixtured')
  const chosen = picks.shift()
  assert.ok(chosen, 'Unexpected additional native directory picker')
  event('fixture-directory-picker', { title: opts.title, chosen })
  return { canceled: false, filePaths: [chosen] }
}
dialog.showMessageBox = async (...args) => {
  const opts = options(args)
  const buttons = opts.buttons || []
  const keep = buttons.findIndex((text) => /仅保留旧数据/.test(text))
  const quit = buttons.findIndex((text) => /停止.*(?:关闭|退出)/.test(text))
  // Never approve a program/tool/write request. The final quit confirmation is
  // separately authorized by the suite after manual native-interaction tests.
  const response = keep >= 0 ? keep : audit.allowQuit && quit >= 0 ? quit : opts.cancelId ?? 0
  const entry = { title: opts.title, message: opts.message, buttons, response, allowQuit: audit.allowQuit }
  audit.dialogs.push(entry); event('fixture-message-dialog', entry)
  return { response, checkboxChecked: false }
}
const originalHandle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => originalHandle(channel, function (e, ...args) {
  const entry = { channel, args, at: Date.now() }; audit.ipc.push(entry); event('ipc-observed', entry)
  return listener.call(this, e, ...args)
})
const cp = require('node:child_process')
for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
  const original = cp[method]
  cp[method] = function (...args) {
    const entry = { method, file: String(args[0]), args: Array.isArray(args[1]) ? args[1] : undefined, at: Date.now() }
    audit.cp.push(entry); event('process-observed', entry)
    return original.apply(this, args)
  }
}
const Module = require('node:module')
const originalLoad = Module._load
Module._load = function (request, ...args) {
  if (/anthropic|claude-agent|codex|gemini|openai(?:\/|$)/i.test(String(request))) {
    audit.modelLoads.push(String(request)); event('model-module-load', { request: String(request) })
  }
  return originalLoad.call(this, request, ...args)
}
const modelRoots = ['.claude', '.codex', '.gemini', '.claude.json'].map((name) => path.join(root, 'home', name))
for (const method of ['readFileSync', 'readFile', 'openSync', 'open', 'readdirSync', 'readdir', 'accessSync', 'access', 'statSync', 'lstatSync']) {
  const original = fs[method]
  fs[method] = function (file, ...args) {
    if (typeof file === 'string' && modelRoots.some((directory) => file === directory || file.startsWith(directory + path.sep))) {
      const entry = { method, file, at: Date.now() }; audit.legacyReads.push(entry); event('legacy-access', entry)
    }
    return original.call(this, file, ...args)
  }
}
let done = false
function fatal(error) {
  if (done) return
  done = true
  const text = error.stack || String(error)
  fs.writeFileSync(path.join(reports, `${phase}-summary.json`), JSON.stringify({ phase, failed: 1, tests: [{ name: '真实应用引导或前提', status: 'fail', error: text }] }, null, 2) + '\n')
  console.error(text); app.exit(1)
}
process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)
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
  assert.ok(win && Date.now() < end, 'Actual built product window must load')
  assert.ok(win.webContents.getURL().startsWith('file:'), 'Never use a dev page or substitute UI')
  assert.equal(app.getVersion(), fixture.version)
  assert.equal(app.getPath('userData'), path.join(root, 'userData'))
  assert.ok(!fs.existsSync('/home/ubuntu/deskcode'), 'Real HOME must be hidden')
  assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1, 'No network routes permitted')
  win.setContentSize(1500, 960); win.show(); win.focus(); win.webContents.focus()
  event('started', { electron: process.versions.electron, chromium: process.versions.chrome, url: win.webContents.getURL(), home: process.env.HOME })
  const { runSuite } = require('./suite.cjs')
  const summary = await runSuite(win, { root, reports, fixture, audit, event, phase })
  fs.writeFileSync(path.join(reports, `${phase}-summary.json`), JSON.stringify(summary, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, `${phase}-audit.json`), JSON.stringify(audit, null, 2) + '\n')
  done = true
  if (summary.failed) { app.exit(1); return }
  audit.allowQuit = true
  event('explicit-final-quit-authorized')
  const watchdog = setTimeout(() => { console.error('Product failed to quit normally'); app.exit(1) }, 7_000)
  watchdog.unref()
  app.quit()
}).catch(fatal)
