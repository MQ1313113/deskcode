const ABUSE_403 = 'Failed to authenticate. API Error: 403 您的请求疑似不合理，偏离了正常客户端的请求行为，已触发我们的反滥用机制，如有疑问，请联系管理员。(request_ori_id: 11111111-2222-4333-8444-555555555555) (request id: 2026010100000000000000000000DemoRequest)'
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function makeFixture() {
  const f = { tasks: [], calls: [], contexts: {}, histories: {}, contextDelay: {}, contextError: {}, perms: [], compactDelay: 0, recoverDelay: 0, compactError: '', recoverError: '', cwd: '/tmp/dc0314/uitest/context-ui/offline-project', serial: 0 }
  f.task = (id, extra = {}) => ({ id, cwd: f.cwd, home: f.cwd, group: f.cwd, title: '上下文任务 ' + id, effort: 'high', model: 'capable', permissionMode: 'default', state: 'idle', source: 'desk', pinned: false, archived: false, unread: false, pendingCount: 0, createdAt: 1734000000000, updatedAt: 1734000000000, activeSessionId: id + '-original', sessions: [{ id: id + '-original', kind: 'original', at: 1734000000000 }], sessionPending: false, ...extra })
  f.info = (id, extra = {}) => ({ used: 124000, max: 200000, percent: 62, model: 'capable', auto: true, threshold: 80, categories: [{ name: '系统提示', tokens: 8000 }, { name: '工具定义', tokens: 16000 }, { name: '对话消息', tokens: 100000 }], count: 17, at: 1734000000010, estimated: true, sessionId: f.tasks.find(t => t.id === id)?.activeSessionId || id + '-original', ...extra })
  f.models = cwd => ({ cwd, source: 'cli', updatedAt: 1734000000000, models: [{ value: '', label: '默认模型', short: '默认', displayName: '默认模型', description: '', hint: '离线能力夹具', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }, { value: 'capable', label: '测试模型', short: '测试模型', displayName: '测试模型', description: '', hint: '离线能力夹具', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }] })
  f.user = (text, id = 'user-history') => ({ type: 'user', uuid: id, message: { role: 'user', content: text } })
  f.assistant = (text, id = 'assistant-history') => ({ type: 'assistant', uuid: id, message: { id, role: 'assistant', content: [{ type: 'text', text }] } })
  f.error = text => ({ type: 'deskcode_error', error: text })
  f.reset = () => {
    Object.assign(f, { calls: [], contextDelay: {}, contextError: {}, perms: [], compactDelay: 0, recoverDelay: 0, compactError: '', recoverError: '', serial: 0 })
    f.tasks = [f.task('a'), f.task('b')]
    f.contexts = { a: f.info('a'), b: f.info('b', { used: 42000, percent: 21, auto: false, threshold: undefined, categories: [{ name: '对话消息', tokens: 42000 }], count: 3 }) }
    f.histories = { a: [f.user('A 原始用户历史', 'a-user'), f.assistant('A 原始助手历史', 'a-assistant')], b: [f.user('B 历史，仅属于 B', 'b-user')] }
  }
  const log = (channel, args) => { const call = { channel, args: clone(args), at: Date.now() }; f.calls.push(call); return call }
  f.handlers = {
    'tasks:list': () => clone(f.tasks),
    'tasks:history': id => { log('tasks:history', [id]); return clone(f.histories[id] || []) },
    'tasks:context': async (id, full) => { log('tasks:context', [id, full]); const result = clone(f.contexts[id] ?? null), error = f.contextError[id]; await sleep(f.contextDelay[id] || 0); if (error) throw Error(error); return result },
    'tasks:compact': async (id, focus) => {
      log('tasks:compact', [id, focus]); await sleep(f.compactDelay)
      if (f.compactError) return { ok: false, error: f.compactError }
      const task = f.tasks.find(t => t.id === id)
      if (!task || task.state === 'running' || task.state === 'waiting') return { ok: false, error: '任务正在运行，请先停止' }
      if (f.contexts[id]) f.contexts[id] = { ...f.contexts[id], used: 20000, percent: 10, at: Date.now(), count: f.contexts[id].count + 1 }
      return { ok: true }
    },
    'tasks:recover': async (id, kind, expectedSessionId) => {
      log('tasks:recover', [id, kind, expectedSessionId]); await sleep(f.recoverDelay)
      if (f.recoverError) return { ok: false, error: f.recoverError }
      const task = f.tasks.find(t => t.id === id)
      if (!task || (task.activeSessionId || task.id) !== expectedSessionId) return { ok: false, error: '会话已变化，请重新确认' }
      if (task.state === 'running' || task.state === 'waiting') return { ok: false, error: '任务正在运行，请先停止' }
      const sessionId = id + '-' + kind + '-' + (++f.serial), at = Date.now()
      task.activeSessionId = sessionId; task.sessions.push({ id: sessionId, kind, at }); task.sessionPending = true; task.state = 'idle'; delete task.lastError
      f.histories[id].push({ type: 'desk_session', kind, at, sessionId })
      f.contexts[id] = kind === 'fork' && f.contexts[id] ? { ...f.contexts[id], sessionId, at } : null
      return { ok: true }
    },
    'tasks:send': (id, text, images, files) => { log('tasks:send', [id, text, images, files]); return { ok: true } },
    'tasks:create': p => { log('tasks:create', [p]); const task = f.task(p.id, { model: p.model, title: p.text }); f.tasks.unshift(task); return { ok: true, task } },
    'tasks:interrupt': id => { log('tasks:interrupt', [id]); return undefined },
    'tasks:setEffort': (id, effort) => { log('tasks:setEffort', [id, effort]); const task = f.tasks.find(t => t.id === id); if (task) task.effort = effort; return { ok: true, effort } },
    'tasks:setModel': (id, model) => { log('tasks:setModel', [id, model]); const task = f.tasks.find(t => t.id === id); if (task) task.model = model },
    'tasks:pending': () => clone(f.perms),
    'tasks:commands': () => [],
    'tasks:runDir': () => f.cwd,
    'models:list': cwd => f.models(cwd),
    'projects:recent': () => [{ path: f.cwd, name: 'offline-project', trusted: true, exists: true, lastUsed: 1734000000000 }],
    'projects:isTrusted': () => true,
    'projects:dirOptions': () => ({ worktree: { ok: false } }),
    'outputs:list': () => [],
    'git:info': () => null,
    'memory:info': () => null,
    'notify:list': () => [],
    'services:list': () => ({ services: [], bg: [] }),
    'services:logs': () => ({ lines: [] }),
    'oplog:list': () => [],
    'fs:search': () => [],
    'env:openTerminal': (...args) => { log('env:openTerminal', args); return { ok: true } }
  }
  f.reset()
  return f
}
module.exports = { makeFixture, ABUSE_403 }
