const assert = require('node:assert/strict')
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
function makeFixture({ root, version, userData }) {
  const f = { calls: [], tasks: [], histories: {}, perms: [], wc: null, sendGate: null, listGate: null }
  f.cwd = require('node:path').join(root, 'trusted-offline-project')
  f.task = (id, extra = {}) => ({ id, cwd: f.cwd, home: f.cwd, group: f.cwd, title: '离线状态任务 ' + id, permissionMode: 'default', model: '', state: 'idle', pendingCount: 0, source: 'desk', pinned: false, archived: false, unread: false, createdAt: 1734000000000, updatedAt: 1734000000000, activeSessionId: id, sessions: [{ id, kind: 'original', at: 1734000000000 }], memory: 'project', ...extra })
  f.settings = { theme: 'dark', defaultPermissionMode: 'default', defaultModel: '', claudePath: '', connectionMode: 'follow', proxy: '', apiBaseUrl: '', apiKeyEnc: '', apiKeyKind: 'apiKey', extraEnv: '', notifyOS: false, notifySound: false, setupDone: true, sidebarWidth: 288, autoCheckUpdate: false, updateMode: 'manual', updateRepo: '', updateTokenEnc: '', updateMirror: '', updateAutoMirror: false, skippedVersion: '', servicesOnQuit: 'keep' }
  const log = (channel, args) => { f.calls.push({ channel, args: clone(args), at: Date.now() }) }
  f.hold = kind => {
    assert.ok(['send', 'list'].includes(kind)); assert.equal(f[kind + 'Gate'], null, 'only one controlled ' + kind + ' at a time')
    let resolve
    const promise = new Promise(r => { resolve = r })
    const gate = { promise, resolve, entered: false, released: false }
    f[kind + 'Gate'] = gate
    return gate
  }
  f.release = (kind, result) => {
    const gate = f[kind + 'Gate']; assert.ok(gate?.entered, 'release only after IPC entered: ' + kind)
    gate.released = true; f[kind + 'Gate'] = null; gate.resolve(result === undefined ? gate.snapshot : clone(result))
  }
  f.clear = () => {
    for (const kind of ['send', 'list']) if (f[kind + 'Gate']) { f[kind + 'Gate'].resolve(kind === 'send' ? { ok: false, error: 'fixture reset' } : clone(f.tasks)); f[kind + 'Gate'] = null }
  }
  f.reset = (options = {}) => {
    f.clear(); f.calls = []; f.perms = []
    f.tasks = [f.task('a', options.a), f.task('b')]
    f.histories = { a: [], b: [] }
    if (options.long) for (let i = 0; i < 70; i++) {
      f.histories.a.push({ type: 'user', uuid: 'history-user-' + i, message: { role: 'user', content: '离线历史用户消息 ' + i } }, { type: 'assistant', uuid: 'history-ai-' + i, message: { id: 'history-ai-' + i, role: 'assistant', content: [{ type: 'text', text: '离线历史回复 ' + i + '\n' + '用于真实滚动回归的本地文本。'.repeat(6) }] } })
    }
  }
  f.emitState = (id, state, pendingCount = 0) => {
    const task = f.tasks.find(t => t.id === id); if (task) Object.assign(task, { state, pendingCount })
    log('event:task:state', [id, state, pendingCount]); f.wc.send('task:state', { taskId: id, state, pendingCount })
  }
  f.emitPermission = (id = 'a') => {
    const p = { requestId: 'offline-permission', taskId: id, toolName: 'Bash', toolUseId: 'offline-tool', input: { command: 'echo mock-only-never-executed' }, canAlwaysAllow: false, createdAt: Date.now() }
    f.perms.push(p); log('event:perm:request', [p]); f.wc.send('perm:request', clone(p)); return p
  }
  const handlers = {
    'app:info': () => ({ version, platform: process.platform, arch: process.arch, userData, home: root }),
    'settings:get': () => clone(f.settings),
    'settings:set': patch => clone(Object.assign(f.settings, patch)),
    'env:check': () => ({ ready: true, supported: true, items: [], claudePath: null }),
    'update:state': () => null, 'update:seen': () => undefined,
    'tasks:list': async () => {
      const snapshot = clone(f.tasks), gate = f.listGate
      if (gate && !gate.entered) { gate.entered = true; gate.snapshot = snapshot; return gate.promise }
      return snapshot
    },
    'tasks:send': async () => {
      const gate = f.sendGate
      if (gate && !gate.entered) { gate.entered = true; gate.snapshot = { ok: true }; return gate.promise }
      return { ok: true }
    },
    'tasks:runDir': id => f.tasks.find(t => t.id === id)?.cwd || null,
    'tasks:history': id => clone(f.histories[id] || []),
    'tasks:context': () => null,
    'tasks:pending': () => clone(f.perms), 'tasks:commands': () => [],
    'tasks:interrupt': id => { f.perms = f.perms.filter(p => { if (p.taskId !== id) return true; f.wc.send('perm:resolved', { taskId: id, requestId: p.requestId }); return false }); f.emitState(id, 'idle'); return undefined },
    'ui:activeTask': id => { const t = f.tasks.find(t => t.id === id); if (t) t.unread = false },
    'perm:respond': requestId => { const p = f.perms.find(p => p.requestId === requestId); if (!p) return false; f.perms = f.perms.filter(x => x !== p); f.wc.send('perm:resolved', { taskId: p.taskId, requestId }); return true },
    'projects:recent': () => [{ path: f.cwd, name: 'trusted-offline-project', trusted: true, exists: true, lastUsed: 1734000000000 }],
    'projects:state': () => ({ mine: [{ path: f.cwd, name: 'trusted-offline-project', exists: true, lastUsed: 1734000000000 }], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false }),
    'projects:isTrusted': p => p === f.cwd,
    'projects:dirOptions': () => ({ worktree: { ok: false } }),
    'organize:state': () => ({ projects: [], sig: 'offline', dismissed: true }),
    'models:list': () => ({ source: 'fallback', updatedAt: 0, models: [{ value: '', label: '离线默认模型', short: '离线', hint: '静态UI fixture；无模型调用', supportsEffort: false }] }),
    'outputs:list': () => [], 'git:info': () => null, 'memory:info': () => null,
    'notify:list': () => [], 'services:list': () => ({ services: [], bg: [] }),
    'services:watch': () => undefined, 'services:logs': () => ({ lines: [] }), 'oplog:list': () => [], 'fs:search': () => []
  }
  f.handlers = Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, (...args) => { log(channel, args); return handler(...args) }]))
  f.reset()
  return f
}
module.exports = { makeFixture }
