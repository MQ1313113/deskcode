'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const output = require('./compile.cjs')
const { WORKBENCH_CHANNELS: CORE } = require(path.join(output, 'shared/terminal.js'))
const { CHAT_CHANNELS: CHAT } = require(path.join(output, 'shared/chat.js'))
const { ChatStore } = require(path.join(output, 'main/chatStore.js'))
const source = fs.readFileSync(path.join(output, 'main/workbench.js'), 'utf8')
const sleep = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-claude-workbench-'))
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  const calls = [], handlers = new Map(), adapters = [], logins = []
  let beginGate = Promise.resolve(), discoveryGate = Promise.resolve(), finishGate = Promise.resolve()
  let authGate = Promise.resolve(), authState = 'logged-out'
  let decision = 0, destroyed = false, url = 'file:///desk/index.html', onboardingGate = Promise.resolve()
  let adapterConstructor, sendHook, discoveryFailure
  class Store {
    tasks = ids.map((id) => ({ id, projectId: 'p', title: id, cwd: path.join(directory, id), terminalState: 'ready' }))
    constructor() { for (const task of this.tasks) fs.mkdirSync(task.cwd) }
    async onboarding() { await onboardingGate }
    list() { return { projects: [{ id: 'p', path: directory }], tasks: this.tasks, version: 'test' } }
    getTask(id) { const task = this.tasks.find((item) => item.id === id); if (!task) throw Error('任务不存在'); return task }
    taskDirectory(id) { return this.getTask(id).cwd }
    getProject() { return { path: directory } }
    markStarted(id) { this.getTask(id).terminalState = 'stopped'; calls.push(['markStarted', id]) }
    removeTask(id) { this.getTask(id); this.tasks = this.tasks.filter((item) => item.id !== id); calls.push(['removeTask', id]) }
    quickTask(title) { calls.push(['quickTask', title]); return { id: ids[2] } }
  }
  class Artifacts {
    async begin(id, cwd) { calls.push(['begin', id, cwd]); await beginGate; calls.push(['baseline-ready', id]) }
    async finish(id) { calls.push(['finish', id]); await finishGate; calls.push(['finished', id]) }
    async remove(id) { calls.push(['removeArtifacts', id]) }
    async dispose() { calls.push(['disposeArtifacts']) }
  }
  class Adapter {
    constructor(options) { this.options = options; adapters.push(this); calls.push(['adapter', options.cwd, options.program, options.env]); adapterConstructor?.(this) }
    send(text) { calls.push(['send', this.options.cwd, text]); if (this.closed) throw Error('closed'); sendHook?.(this, text) }
    decide(id, allow) { calls.push(['decide', this.options.cwd, id, allow]); this.options.onPermissionEnd(id) }
    stop() { calls.push(['stopAdapter', this.options.cwd]); if (!this.ignoreStop) queueMicrotask(() => this.exit(0)) }
    exit(code = 0) { if (this.closed) return; this.closed = true; this.options.onExit(code) }
    text(text) { this.options.onText(text) }
    end() { this.options.onTurnEnd() }
    permission(id = 'permission-one', detail = 'PRIVATE_TOOL_ARGUMENT') { this.options.onPermission({ id, tool: 'Bash', detail }) }
    cancel(id = 'permission-one') { this.options.onPermissionEnd(id) }
    login(message = 'https://auth.example/oauth?code=PRIVATE_OAUTH_CODE&state=PRIVATE_OAUTH_STATE') { this.options.onLogin(message) }
    notice(text) { this.options.onNotice(text) }
  }
  const pageUrl = url, mainFrame = { url }
  const webContents = { mainFrame, getURL: () => url, send: (...args) => calls.push(['emit', ...args]) }
  const window = { webContents, isDestroyed: () => destroyed, isMinimized: () => false, show() {}, restore() {} }
  const exports = {}
  vm.runInNewContext(source, {
    exports, Buffer, console, setTimeout, clearTimeout, queueMicrotask,
    require(name) {
      if (name === 'electron') return {
        app: { getPath: () => directory, quit: () => calls.push(['quit']) },
        dialog: { showMessageBox: async () => ({ response: decision }) }, shell: {},
        ipcMain: { removeHandler: (channel) => handlers.delete(channel), handle: (channel, handler) => handlers.set(channel, handler) }
      }
      if (name === './workbenchStore') return { WorkbenchStore: Store, assertId: (id) => id }
      if (name === './artifactTracker') return { ArtifactTracker: Artifacts }
      if (name === './claudeAdapter') return { ClaudeAdapter: Adapter }
      if (name === './claudeDiscovery') return {
        async discoverClaude() { calls.push(['discover']); await discoveryGate; if (discoveryFailure) throw discoveryFailure; return { executable: '/installed/claude', args: [] } },
        claudeEnvironment(executable, cwd) { calls.push(['claudeEnvironment', executable, cwd]); return { PATH: '/trusted/bin', SAFE_ENV: 'filtered' } },
        async detectClaude() { calls.push(['detect']); return { available: true, message: 'verified' } }
      }
      if (name === './claudeLogin') return {
        async getClaudeAuthStatus(program, cwd) { calls.push(['authStatus', cwd, program]); await authGate; return { state: authState, message: `safe auth status: ${authState}` } },
        startClaudeLogin(program, cwd, done) {
          calls.push(['startLogin', cwd, program])
          const login = { done, stop() { calls.push(['stopLogin', cwd]); done(false, 'PRIVATE_CANCELED_OAUTH_DIAGNOSTIC') } }
          logins.push(login); return login
        }
      }
      if (name === './terminalPty') return {
        openPty() { calls.push(['shell']); throw Error('forbidden fallback shell') },
        openProgramPty() { calls.push(['pty']); throw Error('unexpected legacy PTY') }
      }
      if (name === './oplog') return { oplog: (...args) => calls.push(['oplog', ...args]) }
      if (name.startsWith('./chat') || name.startsWith('../shared/')) return require(path.join(output, 'main', name + '.js'))
      return require(name)
    }
  })
  const wb = new exports.Workbench(window, pageUrl)
  const event = { sender: webContents, senderFrame: mainFrame }
  const invoke = (channel, ...args) => handlers.get(channel)(event, ...args)
  return {
    directory, ids, calls, adapters, logins, wb, exports, invoke, event,
    invokeWith: (otherEvent, channel, ...args) => handlers.get(channel)(otherEvent, ...args),
    gate: (kind, promise) => { if (kind === 'begin') beginGate = promise; if (kind === 'discover') discoveryGate = promise; if (kind === 'finish') finishGate = promise; if (kind === 'onboarding') onboardingGate = promise; if (kind === 'auth') authGate = promise },
    authState: (value) => { authState = value },
    decision: (value) => { decision = value }, failDiscovery: (error) => { discoveryFailure = error },
    constructorHook: (fn) => { adapterConstructor = fn }, sendHook: (fn) => { sendHook = fn },
    navigate: (value) => { url = value; mainFrame.url = value }, destroy: () => { destroyed = true },
    disk: () => fs.existsSync(path.join(directory, 'chat-v1.json')) ? fs.readFileSync(path.join(directory, 'chat-v1.json'), 'utf8') : '',
    stored: (id) => new ChatStore(directory).entries(id),
    async close() { await wb.shutdown(); fs.rmSync(directory, { recursive: true, force: true }) }
  }
}
module.exports = { fixture, deferred, sleep, CORE, CHAT }
