const assert = require('node:assert/strict')
const path = require('node:path')
const { syncBuiltinESMExports } = require('node:module')
function install({ root, reports, event, app, ipcMain, session, shell }) {
  let selfTest = true
  function deny(kind, data) {
    event(kind, { selfTest, ...data })
    throw Object.assign(new Error('Connection UI regression blocked external operation'), { code: 'ENETUNREACH' })
  }
  const allowed = url => { try { return ['file:', 'data:', 'about:', 'devtools:', 'chrome:', 'dc-file:', 'dcfile:'].includes(new URL(String(url)).protocol) } catch { return false } }
  function attach(s) { s.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const cancel = !allowed(details.url)
    if (cancel) event('blocked-network', { source: 'chromium', url: details.url, selfTest: false })
    callback({ cancel })
  }) }
  app.on('session-created', attach); app.whenReady().then(() => attach(session.defaultSession))
  for (const mod of ['node:http', 'node:https']) {
    const m = require(mod)
    for (const name of ['request', 'get']) m[name] = (...args) => deny('blocked-network', { source: mod + '.' + name, target: String(args[0]) })
  }
  const net = require('node:net'), connect = net.Socket.prototype.connect
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0]
    if ((first && typeof first === 'object' && typeof first.path === 'string' && path.isAbsolute(first.path)) || (typeof first === 'string' && path.isAbsolute(first))) return connect.apply(this, args)
    return deny('blocked-network', { source: 'node-tcp' })
  }
  require('node:tls').connect = () => deny('blocked-network', { source: 'tls' })
  require('node:dgram').createSocket = () => deny('blocked-network', { source: 'udp' })
  const dns = require('node:dns')
  for (const object of [dns, dns.promises]) for (const name of Object.keys(object)) if (/^(lookup|resolve|reverse)/.test(name) && typeof object[name] === 'function') object[name] = () => deny('blocked-network', { source: 'dns.' + name })
  global.fetch = () => deny('blocked-network', { source: 'fetch' })
  if (global.WebSocket) global.WebSocket = class { constructor() { deny('blocked-network', { source: 'websocket' }) } }
  const electronNet = require('electron').net
  electronNet.request = () => deny('blocked-network', { source: 'electron.net.request' })
  electronNet.fetch = () => deny('blocked-network', { source: 'electron.net.fetch' })
  for (const name of ['openExternal', 'openPath', 'showItemInFolder']) shell[name] = () => deny('blocked-external', { source: 'shell.' + name })
  const cli = path.join(root, 'fake-cli', 'claude'), cp = require('node:child_process')
  function command(file, args, options) {
    file = String(file); args ||= []
    const versionOnly = args.length === 1 && args[0] === '--version'
    if (file === cli && versionOnly) { event('allowed-subprocess', { operation: 'fake-cli-version', file, args }); return { file, args, options } }
    if (['git', '/usr/bin/git', '/bin/git'].includes(file) && versionOnly) { event('allowed-subprocess', { operation: 'git-version', file, args }); return { file: '/usr/bin/git', args, options } }
    if (['/bin/sh', '/bin/bash', '/bin/zsh'].includes(file) && args.length === 2 && args[0] === '-ilc' && args[1] === 'echo __DESKCODE_ENV_BEGIN__; env') {
      event('allowed-subprocess', { operation: 'local-shell-env', file: '/bin/bash', args: ['--noprofile', '--norc', '-c', 'echo __DESKCODE_ENV_BEGIN__; /usr/bin/env'] })
      return { file: '/bin/bash', args: ['--noprofile', '--norc', '-c', 'echo __DESKCODE_ENV_BEGIN__; /usr/bin/env'], options }
    }
    return deny('blocked-subprocess', { file, args, officialExecutable: /claude|anthropic|agent.sdk/i.test([file, ...args].join(' ')) })
  }
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const original = cp[name]
    cp[name] = function (file, args, ...rest) {
      const parsed = command(file, Array.isArray(args) ? args : [], rest[0])
      if (name.endsWith('Sync') && parsed.file === '/bin/bash') return deny('blocked-subprocess', { file, args, reason: 'shell env is asynchronous only' })
      return original.call(this, parsed.file, parsed.args, ...rest)
    }
  }
  for (const name of ['exec', 'execSync', 'fork']) cp[name] = (...args) => deny('blocked-subprocess', { source: name, file: String(args[0]) })
  require('electron').utilityProcess.fork = (...args) => deny('blocked-subprocess', { source: 'utilityProcess.fork', file: String(args[0]) })
  syncBuiltinESMExports()
  // Guard self-tests execute no external action; all attempts are rejected before launch.
  for (const attempt of [() => cp.spawn('/fictional/@anthropic-ai/claude-agent-sdk/cli.js', ['--version']), () => cp.spawn(cli, ['auth', 'login']), () => cp.spawn('/bin/bash', ['-c', 'curl https://example.invalid']), () => cp.spawnSync('/usr/bin/node', ['--version']), () => require('node:https').get('https://example.invalid'), () => global.fetch('https://example.invalid'), () => require('node:dgram').createSocket('udp4')]) assert.throws(attempt, /blocked external operation/)
  event('guard-self-tests', { passed: 7 }); selfTest = false
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, listener) => handle(channel, async (...args) => {
    if (['env:installClaude', 'env:installGit', 'env:login', 'env:openTerminal', 'tasks:create', 'tasks:send'].includes(channel)) return deny('blocked-action-ipc', { channel })
    if (channel === 'settings:set') {
      const patch = args[1] || {}
      event('settings-save', { keys: Object.keys(patch), connectionMode: patch.connectionMode, apiKeyKind: patch.apiKeyKind, hasFakeKeyDraft: !!patch.apiKeyPlain })
    }
    const result = await listener(...args) // Real product listener, including env:check.
    if (channel === 'env:check') event('real-env-check', { cwd: args[1], report: result })
    if (channel === 'env:test') event('real-env-test', { id: result.id, status: result.status, model: result.model, gateway: result.gateway })
    if (channel === 'env:testCancel') event('real-env-test-cancel', { cancelled: result })
    return result
  })
}
module.exports = { install }
