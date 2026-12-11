const fs = require('node:fs')
const path = require('node:path')
function seed(root, userData) {
  const dirs = ['alpha', 'middle', 'omega', 'empty'].map(name => path.join(root, name))
  dirs.forEach(dir => fs.mkdirSync(dir, { recursive: true }))
  const tasks = {}
  function task(id, cwd, title, updatedAt, extra = {}) {
    tasks[id] = { id, cwd, title, source: 'desk', permissionMode: 'default', model: '', memory: 'off', pinned: false, archived: false, unread: false, createdAt: 1, updatedAt, ...extra }
  }
  for (let i = 1; i <= 10; i++) task('a' + i, dirs[0], 'Alpha task ' + i, 200 - i)
  task('b1', dirs[1], 'Middle unread task', 100, { unread: true })
  task('c1', dirs[2], 'Omega unread task', 90, { unread: true })
  const data = path.join(userData, 'data')
  fs.writeFileSync(path.join(data, 'tasks.json'), JSON.stringify(tasks) + '\n')
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ mine: dirs.map(p => ({ path: p, addedAt: 1 })), recent: dirs.map(p => ({ path: p, lastUsed: 1 })), trusted: dirs, hidden: [], names: {}, pinned: [], order: dirs, lastParent: root }) + '\n')
  fs.writeFileSync(path.join(data, 'notifications.json'), JSON.stringify([{ id: 'sidebar-note', ts: 1, kind: 'done', level: 'normal', taskId: 'b1', title: 'Middle completion reminder', body: 'Saved reminder must remain reachable while the project is collapsed.', read: false }]) + '\n')
}
module.exports = { seed }
