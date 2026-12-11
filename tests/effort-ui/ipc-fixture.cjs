const allLevels = ['low', 'medium', 'high', 'xhigh', 'max']
function makeFixture() {
  const f = { tasks: [], calls: [], delay: 0, failure: '', modelDelay: {}, cwd: '/tmp/effort-project-a' }
  const model = (value, extra = {}) => ({ value, short: value || '默认模型', label: value || '默认模型', displayName: value, description: '', hint: '离线 SDK 能力夹具', ...extra })
  f.models = (cwd) => ({ cwd, source: 'cli', updatedAt: Date.now(), models: [model('', { supportsEffort: true, supportedEffortLevels: allLevels }), model('capable', { resolved: 'gateway-exact-id', supportsEffort: true, supportedEffortLevels: cwd?.endsWith('-b') ? ['low'] : allLevels }), model('unsupported', { supportsEffort: false }), model('unknown'), model('long-model-name-' + 'x'.repeat(90), { supportsEffort: true, supportedEffortLevels: allLevels })] })
  f.task = (id, cwd = f.cwd, effort = '') => ({ id, cwd, home: cwd, group: cwd, title: '测试任务 ' + id, effort, model: 'capable', permissionMode: 'default', state: 'idle', source: 'desk', pinned: false, archived: false, unread: false, pendingCount: 0, createdAt: Date.now(), updatedAt: Date.now() })
  f.handlers = {
    'tasks:list': () => f.tasks,
    'tasks:history': () => [],
    'tasks:pending': () => [],
    'tasks:commands': () => [],
    'tasks:runDir': (id) => f.tasks.find((t) => t.id === id)?.cwd,
    'tasks:setEffort': async (id, effort) => { f.calls.push({ channel: 'setEffort', id, effort }); await new Promise((r) => setTimeout(r, f.delay)); if (f.failure) return { ok: false, error: f.failure }; const t = f.tasks.find((t) => t.id === id); if (!t) return { ok: false, error: '不存在' }; t.effort = effort; return { ok: true, effort } },
    'tasks:setModel': (id, value) => { f.calls.push({ channel: 'setModel', id, value }); const t = f.tasks.find((t) => t.id === id); t.model = value; if (!f.models(t.cwd).models.find((m) => m.value === value)?.supportedEffortLevels?.includes(t.effort)) t.effort = '' },
    'tasks:create': (p) => { f.calls.push({ channel: 'create', ...p }); const task = { ...f.task(p.id, p.cwd, p.effort), model: p.model, title: p.text }; f.tasks.unshift(task); return { ok: true, task } },
    'tasks:send': (id, text, images, files) => { f.calls.push({ channel: 'send', id, text, images, files }); return { ok: true } },
    'tasks:interrupt': () => {},
    'models:list': async (cwd) => { const list = f.models(cwd); await new Promise((r) => setTimeout(r, f.modelDelay[cwd] || 0)); return list },
    'projects:recent': () => [{ path: f.cwd, name: '强度测试项目', trusted: true, lastUsed: Date.now(), exists: true }],
    'projects:isTrusted': () => true,
    'projects:dirOptions': () => ({ worktree: { ok: false } }),
    'outputs:list': () => [],
    'git:info': () => null,
    'memory:info': () => null,
    'fs:search': () => [],
    'oplog:list': () => [],
    'services:logs': () => ({ lines: [] })
  }
  return f
}
module.exports = { makeFixture }
