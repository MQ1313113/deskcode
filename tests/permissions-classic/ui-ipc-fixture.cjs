// Main-process IPC data only; all renderer/store/preload handlers are original.
const assert = require('node:assert/strict')
let tasks = [], calls = [], rules = {}, trusted = true
const cwd = () => process.env.DC_LAYOUT_ROOT + '/project'
function reset() {
  tasks = [['a', 'default'], ['b', 'acceptEdits'], ['c', 'plan'], ['d', 'bypassPermissions'], ['legacy', 'queryConfirm']].map(([id, permissionMode], i) => ({ id, permissionMode, cwd: cwd(), home: cwd(), group: cwd(), title: `UI-${id}`, model: '', state: 'idle', pendingCount: 0, pinned: false, archived: false, unread: false, source: 'desk', createdAt: 1, updatedAt: 100 - i }))
  calls = []; rules = {}; trusted = true
}
function handlers(event) {
  const record = (channel, args) => { const call = { channel, args: structuredClone(args) }; calls.push(call); event('mock-ipc', call) }
  async function apply(channel, args, normal) {
    record(channel, args)
    const rule = rules[channel]; delete rules[channel]
    if (rule?.delay) await new Promise(r => setTimeout(r, rule.delay))
    if (rule?.reject) throw new Error('UI fixture: IPC rejected')
    if (rule && Object.hasOwn(rule, 'value')) return structuredClone(rule.value)
    return normal()
  }
  return {
    'tasks:list': () => structuredClone(tasks),
    'tasks:history': (_e, id) => id === 'legacy' ? [{ type: 'user', uuid: 'retained-user', message: { role: 'user', content: '历史消息保持不变' } }] : [],
    'tasks:pending': () => [],
    'tasks:runDir': () => cwd(),
    'tasks:setMode': (_e, id, mode) => apply('tasks:setMode', [id, mode], () => { const task = tasks.find(t => t.id === id); assert.ok(task); task.permissionMode = mode }),
    'tasks:send': (_e, ...args) => apply('tasks:send', args, () => ({ ok: true })),
    'tasks:create': (_e, p) => apply('tasks:create', [p], () => { const task = { ...tasks[0], ...p, title: p.text, state: 'running' }; tasks.unshift(task); return { ok: true, task } }),
    'perm:respond': (_e, ...args) => apply('perm:respond', args, () => true),
    'projects:isTrusted': () => trusted,
    'projects:trust': () => { trusted = true },
    'fs:pickAttachments': () => [{ path: cwd() + '/retain.txt', name: 'retain.txt', size: 7, isDir: false }],
    'ui:activeTask': (_e, id) => { record('ui:activeTask', [id]) },
    'outputs:list': () => [],
    'git:info': () => null
  }
}
module.exports = { reset, handlers, calls: () => structuredClone(calls), next: (channel, rule) => { rules[channel] = rule }, trusted: value => { trusted = value } }
