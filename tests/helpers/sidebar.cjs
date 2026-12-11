const assert = require('node:assert/strict')

// Open only the owning project, using the suite's existing native/trusted click.
// Never manufacture a task row or replace the product toggle handler.
async function expandProjectForTask({ evaluate, click, taskId, storeKey }) {
  const target = await evaluate(async (id, key) => {
    const state = key && window[key]?.getState()
    const tasks = state?.tasks || await window.api.tasks.list()
    const task = tasks.find(t => t.id === id)
    if (!task) throw Error('Missing fixture task: ' + id)
    if (task.pinned || task.archived) throw Error('Expected ordinary project task: ' + id)
    const cwd = task.group || task.cwd
    const name = state?.proj?.names?.[cwd] || cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    const header = [...document.querySelectorAll('.group-head[role="button"]')].find(e => e.getAttribute('aria-label') === '项目：' + name)
    if (!header) throw Error('Missing project header: ' + name)
    document.querySelectorAll('[data-test-expand-project]').forEach(e => e.removeAttribute('data-test-expand-project'))
    header.setAttribute('data-test-expand-project', 'target')
    return { expanded: header.getAttribute('aria-expanded'), label: header.getAttribute('aria-label') }
  }, taskId, storeKey)
  assert.ok(['true', 'false'].includes(target.expanded), 'Project must expose expansion state')
  const selector = '[data-test-expand-project="target"]'
  if (target.expanded === 'false') {
    await click(selector)
    const end = Date.now() + 2500
    while (Date.now() < end && await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), selector) !== 'true') await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), selector), 'true', target.label + ' must be expanded before finding its task')
}

module.exports = { expandProjectForTask }
