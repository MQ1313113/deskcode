const assert = require('node:assert/strict')
const path = require('node:path')
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const { completeHistoryPage } = require('../task-state-ui/ipc-fixture.cjs')
function makeFixture({ root, version, userData }) {
  const f = { calls: [], tasks: [], histories: {}, wc: null, historyGates: new Map() }
  f.cwd = path.join(root, 'trusted-offline-project')
  f.task = (id, extra = {}) => ({ id, cwd: f.cwd, home: f.cwd, group: f.cwd, title: '离线历史任务 ' + id, permissionMode: 'default', model: '', state: 'idle', pendingCount: 0, source: 'desk', pinned: false, archived: false, unread: false, createdAt: 1734000000000, updatedAt: 1734000000000, activeSessionId: id, sessions: [{ id, kind: 'original', at: 1734000000000 }], memory: 'project', ...extra })
  f.settings = { theme: 'dark', defaultPermissionMode: 'default', defaultModel: '', claudePath: '', connectionMode: 'follow', proxy: '', apiBaseUrl: '', apiKeyEnc: '', apiKeyKind: 'apiKey', extraEnv: '', notifyOS: false, notifySound: false, setupDone: true, sidebarWidth: 288, autoCheckUpdate: false, updateMode: 'manual', updateRepo: '', updateTokenEnc: '', updateMirror: false, updateAutoMirror: false, skippedVersion: '', servicesOnQuit: 'keep' }
  const log = (channel, args) => f.calls.push({ channel, args: clone(args), at: Date.now() })
  f.holdHistory = (id = 'a', channel = 'tasks:history') => {
    assert.ok(['tasks:history', 'tasks:historyPage'].includes(channel))
    assert.ok(!f.historyGates.has(id), '每个任务只允许一个未释放的 controlled history')
    let resolve, reject
    const promise = new Promise((a, b) => { resolve = a; reject = b })
    // gate 只会在 IPC 确认进入后拒绝，避免未消费 promise。
    const gate = { id, channel, promise, resolve, reject, entered: false, released: false }
    f.historyGates.set(id, gate); return gate
  }
  f.releaseHistory = (id = 'a', rows) => {
    const gate = f.historyGates.get(id)
    assert.ok(gate?.entered, '仅在真实 history IPC 进入后释放：' + id)
    gate.released = true; f.historyGates.delete(id)
    log('control:history:resolve', [id]); gate.resolve(clone(rows === undefined ? gate.snapshot : rows))
  }
  f.rejectHistory = (id = 'a', message = 'offline history read rejected') => {
    const gate = f.historyGates.get(id)
    assert.ok(gate?.entered, '仅在真实 history IPC 进入后拒绝：' + id)
    gate.released = true; f.historyGates.delete(id)
    log('control:history:reject', [id, message]); gate.reject(new Error(message))
  }
  f.clear = () => {
    for (const gate of f.historyGates.values()) gate.resolve(clone(gate.snapshot || []))
    f.historyGates.clear()
  }
  f.reset = (options = {}) => {
    f.clear(); f.calls = []
    f.tasks = [f.task('a', options.a), f.task('b', options.b)]
    f.histories = clone(options.histories || { a: [], b: [] })
  }
  f.emitState = (id, state, pendingCount = 0) => {
    const task = f.tasks.find(t => t.id === id); if (task) Object.assign(task, { state, pendingCount })
    log('event:task:state', [id, state, pendingCount]); f.wc.send('task:state', { taskId: id, state, pendingCount })
  }
  f.emitEvent = (id, msg) => { log('event:task:event', [id, msg]); f.wc.send('task:event', { taskId: id, msg: clone(msg) }) }
  const historyRows = async (id, channel) => {
    const snapshot = clone(f.histories[id] || []), gate = f.historyGates.get(id)
    if (gate && !gate.entered) {
      assert.equal(channel, gate.channel, 'controlled gate 必须由预期真实 IPC 消费')
      gate.entered = true; gate.snapshot = snapshot; return gate.promise
    }
    return snapshot
  }
  const handlers = {
    'app:info': () => ({ version, platform: process.platform, arch: process.arch, userData, home: root }),
    'settings:get': () => clone(f.settings), 'settings:set': patch => clone(Object.assign(f.settings, patch)),
    'env:check': () => ({ ready: true, supported: true, items: [], claudePath: null }),
    'update:state': () => null, 'update:seen': () => undefined,
    'tasks:list': () => clone(f.tasks),
    'tasks:history': id => historyRows(id, 'tasks:history'),
    'tasks:historyPage': async (id, request = {}) => completeHistoryPage(id, await historyRows(id, 'tasks:historyPage'), request),
    'tasks:runDir': id => f.tasks.find(t => t.id === id)?.cwd || null,
    'tasks:context': () => null, 'tasks:pending': () => [], 'tasks:commands': () => [],
    'ui:activeTask': id => { const t = f.tasks.find(t => t.id === id); if (t) t.unread = false },
    'projects:recent': () => [{ path: f.cwd, name: 'trusted-offline-project', trusted: true, exists: true, lastUsed: 1734000000000 }],
    'projects:state': () => ({ mine: [{ path: f.cwd, name: 'trusted-offline-project', exists: true, lastUsed: 1734000000000 }], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false }),
    'projects:isTrusted': p => p === f.cwd, 'projects:dirOptions': () => ({ worktree: { ok: false } }),
    'organize:state': () => ({ projects: [], sig: 'offline', dismissed: true }),
    'models:list': () => ({ source: 'fallback', updatedAt: 0, models: [{ value: '', label: '离线默认模型', short: '离线', hint: '静态UI fixture；无模型调用', supportsEffort: false }] }),
    'outputs:list': () => [], 'git:info': () => null, 'memory:info': () => null,
    'notify:list': () => [], 'services:list': () => ({ services: [], bg: [] }),
    'services:watch': () => undefined, 'services:logs': () => ({ lines: [] }), 'oplog:list': () => [], 'fs:search': () => []
  }
  f.handlers = Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, (...args) => { log(channel, args); return handler(...args) }]))
  f.reset(); return f
}
module.exports = { makeFixture }
