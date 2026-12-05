const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, ipcMain, session, shell } = require('electron')
const root = process.env.DC_INBOX_ROOT
const reports = process.env.DC_INBOX_REPORT_DIR
const build = process.env.DC_INBOX_BUILD_DIR
const phase = process.env.DC_INBOX_PHASE
assert.ok(root && reports && build && ['primary', 'restart'].includes(phase), '必须用 run.mjs 启动')
assert.ok(path.resolve(process.env.DESKCODE_USERDATA).startsWith(path.resolve(root) + path.sep))
const events = []
const event = (kind, extra = {}) => {
  const e = { kind, at: Date.now(), ...extra }; events.push(e)
  fs.appendFileSync(path.join(reports, `${phase}-events.jsonl`), JSON.stringify(e) + '\n')
}
for (const name of ['chromium', 'logs']) fs.mkdirSync(path.join(root, name), { recursive: true })
app.setPath('userData', process.env.DESKCODE_USERDATA)
app.setPath('sessionData', path.join(root, 'chromium'))
app.setPath('logs', path.join(root, 'logs'))
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-component-update')
const allowed = (url) => { try { return ['file:', 'data:', 'about:', 'devtools:', 'chrome:', 'dc-file:'].includes(new URL(url).protocol) } catch { return false } }
function attach(s) {
  s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    if (!allowed(details.url)) event('blocked-network', { source: 'chromium', url: details.url })
    callback({ cancel: !allowed(details.url) })
  })
}
app.on('session-created', attach)
app.whenReady().then(() => attach(session.defaultSession))
function denied(source, target) {
  event('blocked-external-operation', { source, target: String(target) })
  throw Object.assign(new Error(`inbox test forbids external operation: ${source} ${target}`), { code: 'ENETUNREACH' })
}
const net = require('node:net')
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  if ((first && typeof first === 'object' && first.path) || (typeof first === 'string' && !/^\w+:\/\//.test(first))) return connect.apply(this, args)
  return denied('node-tcp', first?.host || first)
}
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveSrv', 'reverse']) require('node:dns')[name] = (host) => denied('dns', host)
const fetchOriginal = global.fetch
if (fetchOriginal) global.fetch = (url, options) => allowed(String(url?.url || url)) ? fetchOriginal(url, options) : denied('fetch', url)
shell.openExternal = async (url) => denied('shell.openExternal', url)
const cp = require('node:child_process')
for (const name of ['spawn', 'execFile']) {
  const original = cp[name]
  cp[name] = function (file, ...args) {
    if (/claude/i.test(String(file)) || (Array.isArray(args[0]) && args[0].some((a) => /claude.*\.(?:js|mjs|cjs|exe)$/i.test(String(a))))) {
      event('blocked-cli', { file: String(file) })
      const error = Object.assign(new Error('CLI disabled for local notification test'), { code: 'ENOENT' })
      const callback = args.at(-1)
      if (typeof callback === 'function') { queueMicrotask(() => callback(error, '', '')); return { kill() {}, on() { return this } } }
      throw error
    }
    if (['/bin/sh', '/bin/bash', '/bin/zsh'].includes(String(file)) && Array.isArray(args[0]) && args[0].includes('-ilc')) {
      file = '/bin/bash'; args[0] = ['--noprofile', '--norc', '-c', args[0].at(-1)]
    }
    return original.call(this, file, ...args)
  }
}
const fault = { mode: null, listDelay: 0 }
const nativeHandle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => {
  if (channel === 'env:check') return nativeHandle(channel, async () => ({ ready: true, supported: true, items: [], claudePath: null }))
  if (channel === 'models:list') return nativeHandle(channel, async () => ({ models: [{ value: '', label: '本地测试', short: '本地', hint: '不启动模型' }], source: 'fallback', updatedAt: 0 }))
  return nativeHandle(channel, async (e, ...args) => {
    if (channel === 'notify:remove') {
      event('remove-ipc', { id: args[0], fault: fault.mode })
      if (fault.mode === 'reject') throw new Error('INBOX_TEST_REMOVE_REJECT')
      if (fault.mode === 'false') return false
      if (fault.mode === 'delay') await new Promise((resolve) => setTimeout(resolve, 350))
    }
    const result = await listener(e, ...args)
    if (channel === 'notify:list' && fault.listDelay) await new Promise((resolve) => setTimeout(resolve, fault.listDelay))
    return result
  })
}
let finished = false
function fatal(error) {
  if (finished) return
  finished = true
  const message = error?.stack || String(error)
  event('harness-error', { error: message })
  fs.writeFileSync(path.join(reports, `${phase}-summary.json`), JSON.stringify({ failed: 1, tests: [], error: message }, null, 2) + '\n')
  console.error(message); app.exit(1)
}
process.on('uncaughtException', fatal)
process.on('unhandledRejection', fatal)
const bridge = require(path.join(build, 'main/index.js'))
app.whenReady().then(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  let win
  const end = Date.now() + 45000
  while (Date.now() < end) {
    win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (win && !win.webContents.isLoadingMainFrame() && await win.webContents.executeJavaScript('Boolean(window.api && document.querySelector(".sidebar"))')) break
    await sleep(100)
  }
  assert.ok(win && Date.now() < end, '真实 renderer/preload 未就绪')
  assert.ok(win.webContents.getURL().startsWith('file:'), '不得连接开发服务器')
  assert.equal(app.getPath('userData'), process.env.DESKCODE_USERDATA)
  win.setContentSize(1180, 820); win.show(); win.focus(); win.webContents.focus()
  win.webContents.on('console-message', (_event, ...args) => event('renderer-console', { details: args.map(String) }))
  event('started', { electron: process.versions.electron, chromium: process.versions.chrome, url: win.webContents.getURL() })
  const { runSuite } = require('./suite.cjs')
  const summary = await runSuite({ win, reports, phase, root, bridge, fault, events, event })
  fs.writeFileSync(path.join(reports, `${phase}-summary.json`), JSON.stringify(summary, null, 2) + '\n')
  finished = true
  app.exit(summary.failed ? 1 : 0)
}).catch(fatal)
