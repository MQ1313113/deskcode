const assert = require('node:assert/strict')
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
// 旧套件使用单页完整 fixture，不模拟生产分页器；warnings 不混入 messages。
function completeHistoryPage(id, rows, request = {}) {
  assert.equal(request.before, undefined, '单页 fixture 没有更旧游标')
  const messages = clone(rows.filter(row => row?.type !== 'deskcode_history_warning'))
  const warnings = clone(rows.filter(row => row?.type === 'deskcode_history_warning'))
  const users = messages.flatMap((row, index) => {
    if (row.type !== 'user' || row.parent_tool_use_id || row.parent_agent_id || row.isSidechain || row.isMeta) return []
    const content = row.message?.content
    const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(b => b.type === 'text').map(b => b.text || '').join('\n') : ''
    const images = Array.isArray(content) ? content.filter(b => b.type === 'image' && b.source?.type === 'base64').length : 0
    if (!text.trim() && !images) return []
    return [{ kind: 'user', id: row.uuid || `history-user:${row.session_id || id}:${index}`, text: text.trim().slice(0, 300), images, ts: typeof row.timestamp === 'string' ? Date.parse(row.timestamp) || 0 : 0, sessionId: row.session_id || id }]
  })
  const revision = require('node:crypto').createHash('sha256').update(JSON.stringify([id, rows])).digest('hex')
  const targetFound = request.target ? messages.some(row => request.target.id ? row.uuid === request.target.id : typeof row.message?.content === 'string' && row.message.content.includes(request.target.q || '')) : undefined
  return { messages, warnings, users, before: null, hasMore: false, revision, start: 0, end: messages.length, total: messages.length, ...(request.target ? { targetFound } : {}) }
}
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
    f.outputs = []
    if (options.delivery) {
      const path = require('node:path')
      const files = ['build_out/a_board_care.bin', 'build_out/a_board_private.bin', '打包说明.md']
      const tool = (id, name, input) => [{ type: 'assistant', uuid: id + '-ai', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '离线夹具已登记', is_error: false }] } }]
      f.histories.a = [{ type: 'user', uuid: 'delivery-turn', message: { role: 'user', content: '请交付两个固件和打包说明。' } }, ...tool('preview-only', 'mcp__deskcode__show_file', { path: '过程预览.txt' }), ...tool('delivery-call', 'mcp__deskcode__publish_files', { paths: files })]
      if (options.delivery === 'empty') f.histories.a.push(...tool('delivery-empty', 'mcp__deskcode__publish_files', { paths: [] }))
      f.histories.a.push({ type: 'assistant', uuid: 'final-delivery', message: { role: 'assistant', content: [{ type: 'text', text: options.delivery === 'empty' ? '本轮不交付文件。' : '打包已完成，交付两个固件和打包说明。' }] } }, { type: 'result', subtype: 'success', uuid: 'delivery-result', is_error: false })
      f.outputs = Array.from({ length: 40 }, (_, i) => ({ path: path.join(f.cwd, i.toString(16).padStart(40, '0') + '.txt'), ts: Date.now(), src: 'scan' }))
      f.outputs.push(...(options.delivery === 'empty' ? [''] : files).map(p => ({ path: p ? path.join(f.cwd, p) : '', ts: Date.now(), src: 'deliver', turnId: 'delivery-turn', toolUseId: options.delivery === 'empty' ? 'delivery-empty' : 'delivery-call' })))
    }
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
    'tasks:historyPage': (id, request = {}) => completeHistoryPage(id, f.histories[id] || [], request),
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
    'outputs:list': () => clone(f.outputs),
    'files:stat': paths => paths.map(p => ({ path: p, name: require('node:path').basename(p), ext: p.split('.').at(-1), kind: p.endsWith('.md') ? 'markdown' : p.endsWith('.txt') ? 'text' : 'other', exists: !!p && p.startsWith(f.cwd + require('node:path').sep), isDir: false, size: 130000, mtime: Date.now() })),
    'git:info': () => null, 'memory:info': () => null,
    'notify:list': () => [], 'services:list': () => ({ services: [], bg: [] }),
    'services:watch': () => undefined, 'services:logs': () => ({ lines: [] }), 'oplog:list': () => [], 'fs:search': () => []
  }
  f.handlers = Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, (...args) => { log(channel, args); return handler(...args) }]))
  f.reset()
  return f
}
module.exports = { makeFixture, completeHistoryPage }
