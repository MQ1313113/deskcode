// Test-only main-process IPC data. Product preload, renderer/store/actions are unchanged.
const assert = require('node:assert/strict')
let tasks = [], calls = [], nextMode = null, response = true
function reset() {
  const cwd = process.env.DC_LAYOUT_ROOT + '/project'
  tasks = [['a', 'default'], ['b', 'default'], ['c', 'plan'], ['d', 'bypassPermissions']].map(([id, permissionMode], i) => ({ id, permissionMode, cwd, home: cwd, group: cwd, title: `UI-${id}`, model: '', state: 'idle', pendingCount: 0, pinned: false, archived: false, unread: false, source: 'desk', createdAt: 1, updatedAt: 100 - i }))
  calls = []; nextMode = null; response = true
  return structuredClone(tasks)
}
function handlers(event) {
  const record = (channel, args) => { const call = { channel, args: structuredClone(args) }; calls.push(call); event('mock-ipc', call) }
  return {
    'tasks:list': () => structuredClone(tasks),
    'tasks:history': () => [],
    'tasks:setMode': async (_event, id, mode) => {
      record('tasks:setMode', [id, mode]); const rule = nextMode; nextMode = null
      if (rule?.delay) await new Promise(r => setTimeout(r, rule.delay))
      if (rule?.reject) throw new Error('UI fixture: mode switch denied')
      const task = tasks.find(t => t.id === id); assert.ok(task, 'Unknown UI fixture task'); task.permissionMode = mode
    },
    'perm:respond': (_event, id, decision) => { record('perm:respond', [id, decision]); return response },
    'ui:activeTask': (_event, id) => { record('ui:activeTask', [id]) },
    'outputs:list': () => [],
    'git:info': () => null
  }
}
module.exports = { reset, handlers, calls: () => structuredClone(calls), nextMode: rule => { nextMode = rule }, response: value => { response = value } }
