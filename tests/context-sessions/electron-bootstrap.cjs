const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { app, BrowserWindow, ipcMain, session } = require('electron')
const root = process.env.DC_CONTEXT_ROOT, reports = process.env.DC_CONTEXT_REPORTS, build = process.env.DC_CONTEXT_BUILD, phase = process.env.DC_CONTEXT_PHASE
assert.ok(root && reports && build && ['probe', 'primary', 'restart'].includes(phase), 'Launch via run.mjs')
assert.ok(path.resolve(root).startsWith('/tmp/dc0314/sdk/context-sessions-'))
const events = [], event = (kind, extra = {}) => {
  const e = { kind, at: Date.now(), ...extra }; events.push(e)
  const file = path.join(reports, phase + '-events.jsonl')
  if (!fs.existsSync(file) || fs.statSync(file).size < 12 * 1024 * 1024) fs.appendFileSync(file, JSON.stringify(e) + '\n')
  return e
}
const processStatus = fs.readFileSync('/proc/self/status', 'utf8')
assert.notEqual(process.getuid(), 0, 'Official CLI must not inherit root identity')
for (const key of ['CapEff', 'CapAmb', 'CapInh']) assert.match(processStatus, new RegExp('^' + key + ':\\s+0+$', 'm'), 'Electron must not retain ' + key)
assert.match(processStatus, /^NoNewPrivs:\s+1$/m, 'Electron must not regain privileges')
event('isolation-verified', { uid: process.getuid(), networkNamespace: fs.readlinkSync('/proc/self/ns/net'), noNewPrivileges: true, capabilitiesCleared: true })
for (const d of ['chromium', 'logs']) fs.mkdirSync(path.join(root, d), { recursive: true })
app.setPath('userData', process.env.DESKCODE_USERDATA); app.setPath('sessionData', path.join(root, 'chromium')); app.setPath('logs', path.join(root, 'logs'))
app.disableHardwareAcceleration(); app.commandLine.appendSwitch('disable-background-networking'); app.commandLine.appendSwitch('disable-component-update')
function allowed(url) { try { const u = new URL(url); return ['file:', 'data:', 'about:', 'devtools:', 'chrome:', 'dc-file:'].includes(u.protocol) || ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) } catch { return false } }
const attach = s => s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => { if (!allowed(d.url)) event('blocked-chromium-network', { url: d.url }); cb({ cancel: !allowed(d.url) }) })
app.on('session-created', attach); app.whenReady().then(() => attach(session.defaultSession))
// Avoid sourcing the host's login shell configuration. No SDK/CLI substitution.
const cp = require('node:child_process')
for (const name of ['spawn', 'execFile']) { const orig = cp[name]; cp[name] = function (file, ...args) {
  if (['/bin/sh', '/bin/bash', '/bin/zsh'].includes(String(file)) && args[0]?.includes('-ilc')) { file = '/bin/bash'; args[0] = ['--noprofile', '--norc', '-c', args[0].at(-1)] }
  if (String(file) === process.env.DC_CONTEXT_CLI) event('official-cli-spawn', { file: String(file), args: args[0] })
  return orig.call(this, file, ...args)
} }
const native = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => {
  if (channel === 'env:check') return native(channel, async () => ({ ready: true, supported: true, items: [], claudePath: process.env.DC_CONTEXT_CLI }))
  return native(channel, async (e, ...args) => {
    if (channel.startsWith('tasks:') || channel === 'models:list' || channel === 'perm:respond') event('product-ipc', { channel, args })
    const result = await listener(e, ...args)
    if (channel.startsWith('tasks:') || channel === 'perm:respond') event('product-ipc-result', { channel, result })
    return result
  })
}
let finished = false, bridge
function fatal(error) {
  if (finished) return; finished = true
  const e = error?.stack || String(error)
  fs.writeFileSync(path.join(reports, phase + '-summary.json'), JSON.stringify({ failed: 1, error: e, phase, pid: process.pid }, null, 2) + '\n'); console.error(e)
  try { bridge?.productEngine.shutdownAll(); bridge?.productStore.flushStore() } catch {}
  app.exit(1)
}
process.on('uncaughtException', fatal); process.on('unhandledRejection', fatal)
bridge = require(path.join(build, 'main/index.js'))
app.whenReady().then(async () => {
  let win; const end = Date.now() + 45000
  while (Date.now() < end) {
    win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed())
    if (win && !win.webContents.isLoadingMainFrame() && await win.webContents.executeJavaScript('Boolean(window.api && document.querySelector(".sidebar"))')) break
    await new Promise(r => setTimeout(r, 100))
  }
  assert.ok(win && Date.now() < end, 'Production renderer not ready'); assert.ok(win.webContents.getURL().startsWith('file:'))
  const send = win.webContents.send.bind(win.webContents)
  win.webContents.send = (channel, payload, ...rest) => { if (['task:init', 'task:state', 'task:event', 'tasks:changed', 'perm:request', 'perm:resolved'].includes(channel)) event('product-event', { channel, payload }); return send(channel, payload, ...rest) }
  const summary = await require(phase === 'probe' ? './sdk-probe.cjs' : './suite.cjs').runSuite({ win, root, reports, phase, bridge, events, event })
  bridge.productEngine.shutdownAll(); bridge.productStore.flushStore()
  fs.writeFileSync(path.join(reports, phase + '-summary.json'), JSON.stringify(summary, null, 2) + '\n'); finished = true; app.exit(summary.failed ? 1 : 0)
}).catch(fatal)
