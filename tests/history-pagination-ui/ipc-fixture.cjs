const assert = require('node:assert/strict')
const path = require('node:path')
const { readContract, validateRequest, validatePage } = require('./contract.cjs')
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
const user = (uuid, text, id = 'a') => ({ type: 'user', uuid, session_id: id, timestamp: '2024-12-12T12:00:00.000Z', message: { role: 'user', content: text } })
const assistant = (uuid, text, id = 'a') => ({ type: 'assistant', uuid, session_id: id, message: { id: 'msg-' + uuid, role: 'assistant', content: [{ type: 'text', text }] } })
const visibleInput = m => m.type === 'user' && !m.parent_tool_use_id && (typeof m.message?.content === 'string' ? !!m.message.content.trim() : Array.isArray(m.message?.content) && m.message.content.some(p => p.type === 'image' || (p.type === 'text' && p.text?.trim())))
function historyRows(id = 'a', turns = 120, { long = false } = {}) {
  const rows = []
  for (let i = 1; i <= turns; i++) {
    const number = String(i).padStart(3, '0')
    rows.push(user(`${id}-u-${number}`, `${id.toUpperCase()} 第 ${number} 轮用户原文：唯一离线分页标记 ${id}-needle-${number}。` + (long ? '\n长文本应完整保留，不使用模型。'.repeat(120) : ''), id))
    rows.push(assistant(`${id}-ai-${number}`, `${id.toUpperCase()} 第 ${number} 轮助手原文：完整回复 ${id}-answer-${number}。` + (long ? '\n离线长回复包含中文与 ASCII 1234567890。'.repeat(180) : ''), id))
  }
  return rows
}
function makeFixture({ root, version, userData }) {
  const protocol = readContract()
  const f = { calls: [], tasks: [], histories: {}, warnings: {}, wc: null, historyGates: new Map(), pageGates: [], revisions: new Map(), currentRevision: new Map(), revisionSeq: 0, pageTurns: 30, protocol }
  f.cwd = path.join(root, 'trusted-offline-project')
  f.task = (id, extra = {}) => ({ id, cwd: f.cwd, home: f.cwd, group: f.cwd, title: '离线分页任务 ' + id, permissionMode: 'default', model: '', state: 'idle', pendingCount: 0, source: 'desk', pinned: false, archived: false, unread: false, createdAt: 1734000000000, updatedAt: 1734000000000, activeSessionId: id, sessions: [{ id, kind: 'original', at: 1734000000000 }], memory: 'project', ...extra })
  f.settings = { theme: 'dark', defaultPermissionMode: 'default', defaultModel: '', claudePath: '', connectionMode: 'follow', proxy: '', apiBaseUrl: '', apiKeyEnc: '', apiKeyKind: 'apiKey', extraEnv: '', notifyOS: false, notifySound: false, setupDone: true, sidebarWidth: 288, autoCheckUpdate: false, updateMode: 'manual', updateRepo: '', updateTokenEnc: '', updateMirror: false, updateAutoMirror: false, skippedVersion: '', servicesOnQuit: 'keep' }
  const log = (channel, args) => f.calls.push({ channel, args: clone(args), at: Date.now() })
  function revision(id, refresh) {
    let key = f.currentRevision.get(id)
    if (!key || refresh) {
      key = 'offline-revision-' + (++f.revisionSeq)
      const rows = clone(f.histories[id] || []), starts = rows.map((m, i) => visibleInput(m) ? i : -1).filter(i => i >= 0)
      const users = starts.map(i => {
        const m = rows[i], content = m.message?.content, parts = Array.isArray(content) ? content : []
        return { kind: 'user', id: m.uuid, text: (typeof content === 'string' ? content : parts.filter(p => p.type === 'text').map(p => p.text).join('\n')).slice(0, 240), images: parts.filter(p => p.type === 'image').length, files: 0, ts: Date.parse(m.timestamp || '') || 1734000000000, sessionId: m.session_id || id }
      })
      f.revisions.set(key, { id, key, rows, starts, users, warnings: clone(f.warnings[id] || []) }); f.currentRevision.set(id, key)
    }
    return f.revisions.get(key)
  }
  function cursor(snap, end) { return Buffer.from(JSON.stringify({ revision: snap.key, id: snap.id, end })).toString('base64url') }
  f.page = (id, request) => {
    request = validateRequest(request || {}, protocol)
    let snap, end, found
    if (request.before) {
      let c; try { c = JSON.parse(Buffer.from(request.before, 'base64url').toString('utf8')) } catch { throw new Error(protocol.expired) }
      snap = f.revisions.get(c.revision)
      if (!snap || snap.id !== id || c.id !== id || !Number.isInteger(c.end) || c.end < 0 || c.end > snap.rows.length) throw new Error(protocol.expired)
      end = c.end
    } else {
      snap = revision(id, request.refresh)
      end = snap.rows.length
      if (request.target) {
        const t = request.target, tokens = (t.q || '').toLowerCase().split(/\s+/).filter(Boolean)
        const index = snap.rows.findIndex(m => t.id ? m.uuid === t.id || t.id.startsWith(m.uuid + ':') : tokens.length && tokens.every(token => JSON.stringify(m.message?.content || '').toLowerCase().includes(token)))
        found = index >= 0
        if (found) {
          const turn = Math.max(0, snap.starts.findLastIndex(start => start <= index)), pageStartTurn = Math.floor(turn / f.pageTurns) * f.pageTurns
          end = snap.starts[pageStartTurn + f.pageTurns] ?? snap.rows.length
        }
      }
    }
    const eligible = snap.starts.filter(start => start < end), start = eligible[Math.max(0, eligible.length - f.pageTurns)] ?? 0
    const page = { messages: clone(snap.rows.slice(start, end)), before: start > 0 ? cursor(snap, start) : null, hasMore: start > 0, revision: snap.key, users: clone(snap.users), warnings: clone(snap.warnings), start, end, total: snap.rows.length, ...(found === undefined ? {} : { targetFound: found }) }
    return validatePage(page, protocol)
  }
  // A gate matches exactly one real page IPC and captures its immutable response at entry.
  f.holdPage = (id = 'a', match = {}) => {
    assert.ok(!f.pageGates.some(g => g.id === id && JSON.stringify(g.match) === JSON.stringify(match)), '重复 controlled page gate')
    let resolve, reject
    const promise = new Promise((a, b) => { resolve = a; reject = b })
    const gate = { id, match: clone(match), entered: false, released: false, promise, resolve, reject }
    f.pageGates.push(gate); return gate
  }
  const matching = (gate, request) => Object.entries(gate.match).every(([k, v]) => v === true && ['before', 'target'].includes(k) ? !!request[k] : JSON.stringify(request[k]) === JSON.stringify(v))
  f.releasePage = (gate, override) => {
    assert.ok(gate?.entered && !gate.released, '只能在真实 page IPC 进入后释放')
    const result = validatePage(clone(override === undefined ? gate.snapshot : override), protocol)
    gate.released = true; f.pageGates.splice(f.pageGates.indexOf(gate), 1); log('control:page:resolve', [gate.id, gate.request]); gate.resolve(result)
  }
  f.rejectPage = (gate, message = '离线受控页读取失败') => {
    assert.ok(gate?.entered && !gate.released, '只能在真实 page IPC 进入后拒绝')
    gate.released = true; f.pageGates.splice(f.pageGates.indexOf(gate), 1); log('control:page:reject', [gate.id, gate.request, message]); gate.reject(new Error(message))
  }
  f.expireRevision = key => f.revisions.delete(key)
  f.holdHistory = (id = 'a') => {
    assert.ok(!f.historyGates.has(id)); let resolve, reject
    const promise = new Promise((a, b) => { resolve = a; reject = b }), gate = { id, promise, resolve, reject, entered: false }
    f.historyGates.set(id, gate); return gate
  }
  f.releaseHistory = (id, rows) => { const g = f.historyGates.get(id); assert.ok(g?.entered); f.historyGates.delete(id); g.resolve(clone(rows === undefined ? g.snapshot : rows)) }
  f.rejectHistory = (id, message) => { const g = f.historyGates.get(id); assert.ok(g?.entered); f.historyGates.delete(id); g.reject(new Error(message)) }
  f.clear = () => {
    for (const gate of f.pageGates) gate.resolve(clone(gate.snapshot || f.page(gate.id)))
    f.pageGates = []
    for (const gate of f.historyGates.values()) gate.resolve(clone(gate.snapshot || []))
    f.historyGates.clear()
  }
  f.reset = (options = {}) => {
    f.clear(); f.calls = []; f.revisions.clear(); f.currentRevision.clear()
    f.tasks = [f.task('a', options.a), f.task('b', options.b)]
    f.histories = clone(options.histories || { a: historyRows(), b: historyRows('b', 8) }); f.warnings = clone(options.warnings || {})
  }
  f.emitState = (id, state, pendingCount = 0) => { const task = f.tasks.find(t => t.id === id); if (task) Object.assign(task, { state, pendingCount }); log('event:task:state', [id, state, pendingCount]); f.wc.send('task:state', { taskId: id, state, pendingCount }) }
  f.emitEvent = (id, msg) => { log('event:task:event', [id, msg]); f.wc.send('task:event', { taskId: id, msg: clone(msg) }) }
  const handlers = {
    'app:info': () => ({ version, platform: process.platform, arch: process.arch, userData, home: root }),
    'settings:get': () => clone(f.settings), 'settings:set': patch => clone(Object.assign(f.settings, patch)),
    'env:check': () => ({ ready: true, supported: true, items: [], claudePath: null }), 'update:state': () => null, 'update:seen': () => undefined,
    'tasks:list': () => clone(f.tasks),
    'tasks:historyPage': async (id, request = {}) => {
      const snapshot = f.page(id, request), gate = f.pageGates.find(g => g.id === id && !g.entered && matching(g, request))
      if (gate) { gate.entered = true; gate.request = clone(request); gate.snapshot = snapshot; return gate.promise }
      return snapshot
    },
    'tasks:history': async id => { const snapshot = clone(f.histories[id] || []), gate = f.historyGates.get(id); if (gate && !gate.entered) { gate.entered = true; gate.snapshot = snapshot; return gate.promise }; return snapshot },
    // 明确静态回执，仅驱动真实renderer的本地输入条目；不执行生产main或模型。
    'tasks:send': () => ({ ok: true }),
    'tasks:runDir': id => f.tasks.find(t => t.id === id)?.cwd || null, 'tasks:context': () => null, 'tasks:pending': () => [], 'tasks:commands': () => [],
    'ui:activeTask': id => { const t = f.tasks.find(t => t.id === id); if (t) t.unread = false },
    'projects:recent': () => [{ path: f.cwd, name: 'trusted-offline-project', trusted: true, exists: true, lastUsed: 1734000000000 }],
    'projects:state': () => ({ mine: [{ path: f.cwd, name: 'trusted-offline-project', exists: true, lastUsed: 1734000000000 }], hidden: [], names: {}, missing: [], pinned: [], order: [], prefs: {}, defaultParent: '', gitAvailable: false }),
    'projects:isTrusted': p => p === f.cwd, 'projects:dirOptions': () => ({ worktree: { ok: false } }), 'organize:state': () => ({ projects: [], sig: 'offline', dismissed: true }),
    'models:list': () => ({ source: 'fallback', updatedAt: 0, models: [{ value: '', label: '离线默认模型', short: '离线', hint: '静态 UI 夹具，绝不调用模型', supportsEffort: false }] }),
    'outputs:list': () => [], 'git:info': () => null, 'memory:info': () => null, 'notify:list': () => [], 'services:list': () => ({ services: [], bg: [] }),
    'services:watch': () => undefined, 'services:logs': () => ({ lines: [] }), 'oplog:list': () => [], 'fs:search': () => [],
    'search:stats': () => ({ sessions: f.tasks.length, messages: Object.values(f.histories).reduce((n, rows) => n + rows.length, 0), indexing: false }),
    'search:query': query => {
      const q = query.q.trim().toLowerCase(), hits = []
      for (const task of f.tasks) for (const row of f.histories[task.id] || []) {
        const text = typeof row.message?.content === 'string' ? row.message.content : (row.message?.content || []).filter(p => p.type === 'text').map(p => p.text).join('\n')
        if (!q.split(/\s+/).every(t => text.toLowerCase().includes(t))) continue
        const kind = row.type === 'user' ? 'u' : 'a'
        if (query.kind && !['all', kind].includes(query.kind)) continue
        if (query.cwd && query.cwd !== task.cwd) continue
        hits.push({ kind, sid: task.id, id: row.uuid, title: task.title, cwd: task.cwd, snippet: text.slice(0, 400), ts: 1734000000000 })
      }
      const counts = { task: 0, u: 0, a: 0, c: 0, f: 0 }; for (const h of hits) counts[h.kind]++
      return { hits, counts, sessions: f.tasks.length, indexing: false, ms: 0 }
    }
  }
  f.handlers = Object.fromEntries(Object.entries(handlers).map(([channel, handler]) => [channel, (...args) => { log(channel, args); return handler(...args) }]))
  f.reset(); return f
}
module.exports = { makeFixture, historyRows, user, assistant }
