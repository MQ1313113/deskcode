const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const head = name => `.group-head[aria-label="项目：${name}"]`
const row = title => `.task-row[aria-label="任务：${title}"]`
const search = '.sidebar input[aria-label="筛选任务，按 Enter 搜索全部对话历史"]'
async function runSuite(win, reports, { root }) {
  const wc = win.webContents, tests = [], inputs = [], snapshots = [], errors = []
  wc.on('console-message', (_event, ...args) => { if (args.some(a => /Uncaught|Maximum update depth|Invalid hook/.test(String(a)))) errors.push(args.map(String)) })
  async function evaluate(fn, ...args) {
    const r = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!r.ok) throw Error(r.error)
    return r.value
  }
  async function until(fn, label, timeout = 5000) {
    const end = Date.now() + timeout
    while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(25) }
    throw Error('Timeout: ' + label)
  }
  const settle = async () => { await sleep(100); await evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))) }
  async function record() {
    await until(() => evaluate(() => window.__taskPanelStore?.getState().ready), 'real store init', 20000)
    await evaluate(() => {
      if (window.__sidebarRecorder) return
      document.addEventListener('click', e => { window.__sidebarClick = { trusted: e.isTrusted, matched: !!window.__sidebarTarget?.contains(e.target), modifiers: { shift: e.shiftKey, control: e.ctrlKey } } }, true)
      document.addEventListener('keydown', e => { window.__sidebarKey = { trusted: e.isTrusted, key: e.key, target: e.target.getAttribute('aria-label') } }, true)
      document.addEventListener('input', e => { window.__sidebarInput = { trusted: e.isTrusted, value: e.target.value } }, true)
      window.__sidebarRecorder = true
    })
    await settle()
  }
  async function reload() { wc.reload(); await record() }
  async function click(selector, modifiers = []) {
    const p = await evaluate(s => {
      const e = document.querySelector(s); if (!e) throw Error('Missing native target: ' + s)
      e.scrollIntoView({ block: 'nearest' })
      const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !e.contains(document.elementFromPoint(x, y))) throw Error('Target not hittable: ' + s + ' ' + JSON.stringify(r.toJSON()))
      window.__sidebarTarget = e; window.__sidebarClick = null
      return { x, y }
    }, selector)
    const z = wc.getZoomFactor(), point = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, modifiers, ...(type === 'mouseMove' ? {} : { button: 'left', clickCount: 1 }) })
    const e = await until(() => evaluate(() => window.__sidebarClick?.trusted && window.__sidebarClick?.matched && window.__sidebarClick), 'trusted click ' + selector)
    inputs.push({ type: 'click', selector, ...e }); await settle()
  }
  async function key(keyCode, modifiers = []) {
    await evaluate(() => { window.__sidebarKey = null })
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
    else if (keyCode === 'Space') wc.sendInputEvent({ type: 'char', keyCode: ' ', modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    const e = await until(() => evaluate(() => window.__sidebarKey?.trusted && window.__sidebarKey), 'trusted key ' + keyCode)
    inputs.push({ type: 'key', ...e }); await settle()
  }
  async function query(text) {
    await click(search); await key('a', ['control']); await key('Backspace')
    if (text) {
      await wc.insertText(text); await settle()
      const e = await evaluate(() => window.__sidebarInput)
      assert.equal(e.trusted, true); assert.equal(e.value, text); inputs.push({ type: 'input', ...e })
    }
  }
  async function expanded(name, value) {
    assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), head(name)), String(value), name + ' expansion')
  }
  async function snap(tag) {
    snapshots.push({ tag, value: await evaluate(() => ({ activeId: window.__taskPanelStore.getState().activeId, projects: [...document.querySelectorAll('.group-head[aria-label^="项目："]')].map(e => ({ label: e.getAttribute('aria-label'), expanded: e.getAttribute('aria-expanded'), rows: [...e.parentElement.querySelectorAll('.task-row')].map(r => r.getAttribute('aria-label')) })), selected: [...document.querySelectorAll('.task-row.sel')].map(e => e.getAttribute('aria-label')) })) })
  }
  async function test(name, fn) {
    const start = Date.now()
    try { await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log('通过 ' + name) }
    catch (e) {
      tests.push({ name, status: 'fail', durationMs: Date.now() - start, error: e.stack }); console.error('失败 ' + name + '\n' + e.stack)
      fs.writeFileSync(path.join(reports, 'failure-' + tests.length + '.png'), (await wc.capturePage()).toPNG())
      fs.writeFileSync(path.join(reports, 'failure-' + tests.length + '.html'), await evaluate(() => document.documentElement.outerHTML))
    }
  }
  await record()
  await test('首次打开：磁盘历史/四个项目含空项目全部保留，任务列表默认收起', async () => {
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().tasks.length), 12, 'real tasks:list must load persisted metadata')
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.group-head[aria-label^="项目："]')].map(e => e.getAttribute('aria-label'))), ['项目：alpha', '项目：middle', '项目：omega', '项目：empty'])
    for (const name of ['alpha', 'middle', 'omega', 'empty']) await expanded(name, false)
    assert.equal(await evaluate(() => document.querySelectorAll('.sidebar .task-row, .sidebar .proj-empty').length), 0)
    assert.ok(await evaluate(() => document.querySelector('.sidebar').getBoundingClientRect().width >= 220))
    await snap('initial'); fs.writeFileSync(path.join(reports, 'initial.png'), (await wc.capturePage()).toPNG())
  })
  await test('单击、Enter、Space 可独立展开/收起两个组，不自动切任务', async () => {
    await reload(); const id = await evaluate(() => window.__taskPanelStore.getState().activeId)
    await click(head('alpha')); await expanded('alpha', true); await expanded('middle', false)
    assert.equal(await evaluate(() => document.querySelectorAll('.sidebar .task-row').length), 8)
    await click(head('middle')); await expanded('alpha', true); await expanded('middle', true)
    await key('Enter'); await expanded('middle', false); await expanded('alpha', true)
    await key('Space'); await expanded('middle', true); await expanded('alpha', true)
    await click(head('alpha')); await expanded('alpha', false); await expanded('middle', true)
    await key('Enter'); await expanded('alpha', true)
    await key('Space'); await expanded('alpha', false); await expanded('middle', true)
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().activeId), id)
    await snap('independent-native')
  })
  await test('任务刷新/推送/原生切任务保持手动状态；真实新增项目和异步新组默认收起', async () => {
    await reload(); await click(head('alpha')); await click(head('omega')); await click(row('Alpha task 1'))
    await until(() => evaluate(() => window.__taskPanelStore.getState().activeId === 'a1'), 'native open a1')
    await evaluate(async () => window.__taskPanelStore.getState().refreshTasks())
    wc.send('tasks:changed', null); await settle(); await expanded('alpha', true); await expanded('middle', false); await expanded('omega', true)
    await click(row('Omega unread task')); await until(() => evaluate(() => window.__taskPanelStore.getState().activeId === 'c1'), 'native open c1')
    await expanded('alpha', true); await expanded('omega', true); await expanded('middle', false)
    await click(head('alpha')); await evaluate(async () => window.__taskPanelStore.getState().refreshTasks()); await settle(); await expanded('alpha', false)
    await click('.sidebar [aria-label="新建或添加项目"]')
    await click('.proj-dialog input[placeholder="例如：my-app"]'); await wc.insertText('new-project'); await settle()
    assert.equal(await evaluate(() => window.__sidebarInput.trusted), true)
    // Creating a project in the product dialog calls projectReady after real IPC.
    // Do not skip that user flow by calling create IPC in isolation.
    await until(() => evaluate(() => !document.querySelector('.proj-dialog .modal-foot .primary').disabled), 'real project name validation')
    await click('.proj-dialog .modal-foot .primary')
    await until(() => evaluate(s => !!document.querySelector(s), head('new-project')), 'real added project')
    await expanded('new-project', false); await expanded('omega', true); await expanded('alpha', false)
    await evaluate(root => { const store = window.__taskPanelStore; store.setState(s => ({ tasks: [...s.tasks, { ...s.tasks[0], id: 'late-normal', cwd: root + '/late-normal', home: root + '/late-normal', group: root + '/late-normal', title: 'Late normal task' }] })) }, root)
    await settle(); await expanded('late-normal', false); await snap('refresh-switch-new')
  })
  await test('搜索临时展开匹配组、可手动收起、刷新不跳；换关键词重置；清空恢复普通状态', async () => {
    await reload(); await click(head('alpha')); await query('task')
    for (const name of ['alpha', 'middle', 'omega']) await expanded(name, true)
    await click(head('alpha')); await expanded('alpha', false)
    await evaluate(async () => window.__taskPanelStore.getState().refreshTasks()); await settle(); await expanded('alpha', false)
    await expanded('middle', true); await query('Alpha'); await expanded('alpha', true)
    await click(head('alpha')); await expanded('alpha', false)
    await evaluate(root => window.__taskPanelStore.setState(s => ({ tasks: [...s.tasks, { ...s.tasks[0], id: 'late-search', cwd: root + '/late-search', home: root + '/late-search', group: root + '/late-search', title: 'Alpha async task' }] })), root)
    await settle(); await expanded('late-search', true); await expanded('alpha', false)
    await query(''); await expanded('alpha', true); await expanded('middle', false); await expanded('omega', false)
    await expanded('late-search', false)
    await snap('search-restored')
  })
  await test('进行中/待我处理临时展开，手动折叠保留，切筛选重置；异步匹配新组也展开', async () => {
    await reload(); await click(head('alpha'))
    await evaluate(() => window.__taskPanelStore.setState(s => ({ tasks: s.tasks.map(t => ({ ...t, state: t.id === 'b1' ? 'running' : t.id === 'c1' ? 'waiting' : 'idle' })) })))
    await click('.filters button:nth-child(2)'); await expanded('middle', true); await expanded('omega', true)
    await click(head('middle')); await expanded('middle', false)
    await evaluate(() => window.__taskPanelStore.setState(s => ({ tasks: s.tasks.map(t => ({ ...t, updatedAt: t.updatedAt + 1 })) }))); await settle(); await expanded('middle', false)
    await click('.filters button:nth-child(3)'); await expanded('omega', true)
    await click(head('omega')); await expanded('omega', false)
    await click('.filters button:nth-child(2)'); await expanded('middle', true); await expanded('omega', true)
    await evaluate(root => window.__taskPanelStore.setState(s => ({ tasks: [...s.tasks, { ...s.tasks[0], id: 'late-active', cwd: root + '/late-active', home: root + '/late-active', group: root + '/late-active', title: 'Late active', state: 'running' }] })), root)
    await settle(); await expanded('late-active', true)
    await click('.filters button:nth-child(1)'); await expanded('alpha', true); await expanded('middle', false); await expanded('omega', false); await expanded('late-active', false)
    await snap('filters-restored')
  })
  await test('Shift 范围选择只包括可见行：跳过收起中间组和显示更多之外的任务', async () => {
    await reload(); await click(head('alpha')); await click(head('omega'))
    await click(row('Alpha task 1')); await click(row('Omega unread task'), ['shift'])
    const selected = await evaluate(() => [...document.querySelectorAll('.task-row.sel')].map(e => e.getAttribute('aria-label')))
    assert.deepEqual(selected, [...Array.from({ length: 8 }, (_, i) => '任务：Alpha task ' + (i + 1)), '任务：Omega unread task'])
    assert.equal(await evaluate(() => document.querySelector('.sel-count').textContent), '已选 9 个')
    await snap('shift-visible-only'); await key('Escape')
    await click('.group:has([aria-label="项目：alpha"]) .more-btn')
    assert.ok(await evaluate(s => !!document.querySelector(s), row('Alpha task 10')), 'existing show more remains usable')
  })
  await test('收起不隐藏提醒或全局历史搜索：原生入口仍可打开隐藏组内任务', async () => {
    await reload(); await expanded('middle', false)
    await click('.side-foot [aria-label="站内信"]')
    await until(() => evaluate(() => document.querySelector('.notif-main')?.textContent.includes('Middle completion reminder')), 'saved real notification')
    await click('.notif-act button:not(.notif-remove-trigger)')
    await until(() => evaluate(() => window.__taskPanelStore.getState().activeId === 'b1'), 'notification task navigation')
    await expanded('middle', false)
    await click('.sidebar [aria-label="打开全局历史搜索"]')
    await until(() => evaluate(() => !!document.querySelector('.sp-input input')), 'real search palette')
    const selector = await evaluate(() => { const e = [...document.querySelectorAll('.sp-row')].find(e => e.textContent.includes('Alpha task 1')); if (!e) throw Error('Missing recent task in actual search'); e.dataset.sidebarSearchPick = 'true'; return '[data-sidebar-search-pick="true"]' })
    await click(selector); await until(() => evaluate(() => window.__taskPanelStore.getState().activeId === 'a1'), 'search task navigation'); await expanded('alpha', false)
    await snap('entrypoints')
  })
  await test('重载重新进入初始全部收起，已存历史/新增项目仍在，无渲染异常', async () => {
    await reload(); await click(head('alpha')); await click(head('middle')); await query('task'); await reload()
    assert.equal(await evaluate(s => document.querySelector(s).value, search), '')
    assert.equal(await evaluate(() => document.querySelector('.filters button:nth-child(1)').getAttribute('aria-pressed')), 'true')
    for (const name of ['alpha', 'middle', 'omega', 'empty', 'new-project']) await expanded(name, false)
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().tasks.length), 12)
    assert.equal(await evaluate(() => document.querySelectorAll('.sidebar .task-row').length), 0)
    assert.deepEqual(errors, []); await snap('reload-initial')
  })
  await require('./follow.cjs').run({ test, evaluate, reload, wc, reports, click, until, settle, key })
  await require('./outputs.cjs')({ test, evaluate, reload, wc, reports, click, until, settle, root })
  await require('./activity.cjs')({ test, evaluate, reload, wc, reports, click, until, settle, expanded, head, row, root })
  assert.deepEqual(errors, [])
  fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(inputs, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
  return { electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Real product main/preload/renderer/CSS; disk history/project/notification fixtures and real IPC; controlled async task state only; native trusted clicks/keys; renderer reload, not separate OS restart.', nativeInputs: inputs.length, passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests }
}
module.exports = { runSuite }
