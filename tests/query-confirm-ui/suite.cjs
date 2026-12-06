const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const mock = require('./ipc-fixture.cjs')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const mode = '.composer-left > .pop-wrap > button.chip'
const card = '.stack-card.active'
async function runSuite(win, reports) {
  const wc = win.webContents, tests = [], evidence = [], native = []
  const evaluate = async (fn, ...args) => {
    const result = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  const until = async (fn, message, timeout = 3500) => {
    const end = Date.now() + timeout
    while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(25) }
    throw new Error('Timeout: ' + message)
  }
  const settle = async () => { await sleep(180); await evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))) }
  const text = selector => evaluate(s => document.querySelector(s)?.textContent.trim(), selector)
  const shot = async name => fs.writeFileSync(path.join(reports, name + '.png'), (await wc.capturePage()).toPNG())
  async function click(selector, exactText) {
    const p = await evaluate((selector, exactText) => {
      const el = [...document.querySelectorAll(selector)].find(e => exactText == null || e.textContent.trim() === exactText)
      if (!el) throw new Error('Missing control: ' + selector + ' / ' + exactText)
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (el.disabled || r.width < 4 || r.height < 4 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) throw new Error('Not hittable: ' + selector + ' / ' + exactText + ' ' + JSON.stringify(r.toJSON()))
      window.__queryClick = null; window.__queryTarget = el
      return { x, y }
    }, selector, exactText)
    const z = wc.getZoomFactor(), point = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : { button: 'left', clickCount: 1 }) })
    const observed = await until(() => evaluate(() => window.__queryClick?.trusted && window.__queryClick?.matched && window.__queryClick), 'trusted click: ' + selector)
    native.push({ selector, exactText, ...observed }); await settle()
  }
  const buttons = (selector = card + ' .ask-foot button') => evaluate(s => [...document.querySelectorAll(s)].map(e => e.textContent.trim()), selector)
  const decisions = () => mock.calls().filter(c => c.channel === 'perm:respond').map(c => c.args)
  const ids = () => evaluate(() => window.__taskPanelStore.getState().perms.map(p => p.requestId))
  async function scrollQuestion() {
    const p = await evaluate(() => { const r = document.querySelector('.stack-card.active .ask-body').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })
    wc.sendInputEvent({ type: 'mouseMove', ...p })
    wc.sendInputEvent({ type: 'mouseWheel', ...p, deltaX: 0, deltaY: -260, canScroll: true })
    await until(() => evaluate(() => document.querySelector('.stack-card.active .ask-body').scrollTop > 0), 'native question body scroll'); await settle()
  }
  async function seed() {
    await until(() => evaluate(() => window.__taskPanelStore.getState().ready), 'original store init completed', 15000)
    mock.reset(); wc.setZoomFactor(1); win.setSize(1280, 800)
    await evaluate(async () => {
      const store = window.__taskPanelStore
      if (!window.__queryRecorder) { document.addEventListener('click', e => { window.__queryClick = { trusted: e.isTrusted, matched: !!window.__queryTarget?.contains(e.target) } }, true); window.__queryRecorder = true }
      if (!window.__queryInputs) { window.__queryInputs = []; document.addEventListener('input', e => window.__queryInputs.push({ trusted: e.isTrusted, label: e.target.getAttribute('aria-label'), text: e.target.value }), true) }
      await store.getState().refreshTasks()
      store.setState(s => ({ ready: true, view: 'task', activeId: 'a', timelines: {}, perms: [], loadingHistory: {}, notifs: [], projects: [], info: {}, settingsOpen: false, envOpen: false, updateOpen: false, paletteOpen: false, findOpen: false, rightOpen: false, preview: null, previewFull: false, organize: null, toastMsg: null, settings: { ...s.settings, sidebarWidth: 260 }, proj: { ...s.proj, mine: [], hidden: [], missing: [], pinned: [], order: [] } }))
    })
    await settle()
  }
  function req(id, toolName = 'Write', extra = {}) {
    return { requestId: id, taskId: 'a', toolUseId: 'tool-' + id, toolName, input: { file_path: '/tmp/ui.txt', content: 'UI fixture' }, canAlwaysAllow: true, queryConfirm: true, ...extra }
  }
  async function pending(list) {
    await evaluate(() => window.__taskPanelStore.setState({ perms: [] })); await settle()
    for (const p of list) wc.send('perm:request', p)
    await until(async () => (await ids()).length === list.length, 'product perm:request listener'); await settle()
  }
  async function choose(label) { await click(mode); await click('.composer .pop-item', label + ({ '每次询问': '编辑文件、运行命令前先问你', '查询自动允许，修改前确认': '看代码、查日志不打断；变更和不能确定为只读的操作逐项确认', '自动接受编辑': '文件修改自动通过，命令仍需确认', '计划模式': '只读分析，先给方案再动手', '完全放行': '不再询问任何操作，请谨慎使用' }[label])) }
  const switchTask = async id => { await click(`.task-row[aria-label="任务：UI-${id}"]`); assert.equal(await evaluate(() => window.__taskPanelStore.getState().activeId), id) }
  async function test(name, fn) {
    const start = Date.now()
    try { await seed(); await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log('通过 ' + name) }
    catch (e) {
      const n = String(tests.length + 1).padStart(2, '0'); tests.push({ name, status: 'fail', error: e.stack, durationMs: Date.now() - start }); console.error('失败 ' + name + '\n' + e.stack)
      await shot(n + '-failure'); fs.writeFileSync(path.join(reports, n + '-failure.html'), await evaluate(() => document.documentElement.outerHTML))
    }
  }
  await test('输入框完整新选项、紧凑标签、旧四项；原生选择不修改 settings', async () => {
    const before = await evaluate(() => window.api.settings.get())
    await click(mode)
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.composer .pop-label')].map(e => e.textContent)), ['每次询问', '查询自动允许，修改前确认', '自动接受编辑', '计划模式', '完全放行'])
    await shot('01-mode-menu')
    await click('.composer .pop-item:nth-child(2)'); assert.equal(await text(mode), '查询放行，变更确认')
    assert.deepEqual(await evaluate(() => window.api.settings.get()), before)
    for (const [label, expected] of [['每次询问', '每次询问'], ['自动接受编辑', '自动接受编辑'], ['计划模式', '计划模式']]) { await choose(label); assert.equal(await text(mode), expected) }
    await choose('完全放行'); assert.equal(await text('.modal-title'), '启用「完全放行」？')
    await click('.modal-foot .btn', '取消'); assert.equal(await text(mode), '计划模式')
    await choose('完全放行'); await click('.modal-foot .btn', '我了解风险，启用'); assert.equal(await text(mode), '⚠ 完全放行')
    assert.deepEqual(await evaluate(() => window.api.settings.get()), before)
  })
  await test('真实设置默认权限不暴露新严格模式或危险项，也不写全局', async () => {
    const before = await evaluate(() => window.api.settings.get())
    await click('.side-foot > button[aria-label="设置"]'); await click('.modal .field:nth-of-type(2) .chip')
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.modal .pop-label')].map(e => e.textContent)), ['每次询问', '自动接受编辑', '计划模式'])
    await shot('02-settings'); await click('.modal-head > button'); assert.deepEqual(await evaluate(() => window.api.settings.get()), before)
  })
  await test('真实侧栏任务切换：新模式/旧模式互不污染，异步回包仍归原任务', async () => {
    await choose('查询自动允许，修改前确认')
    for (const [id, label] of [['b', '每次询问'], ['c', '计划模式'], ['d', '⚠ 完全放行'], ['a', '查询放行，变更确认']]) { await switchTask(id); assert.equal(await text(mode), label) }
    mock.nextMode({ delay: 700 }); await choose('自动接受编辑'); await switchTask('b')
    await sleep(800); assert.equal(await text(mode), '每次询问'); await switchTask('a'); assert.equal(await text(mode), '自动接受编辑')
    mock.nextMode({ reject: true }); await choose('查询自动允许，修改前确认'); assert.equal(await text(mode), '自动接受编辑')
    assert.ok((await text('.toast'))?.includes('未能切换权限'))
    evidence.push({ modes: await evaluate(() => window.__taskPanelStore.getState().tasks.map(({ id, permissionMode }) => ({ id, permissionMode }))), modeCalls: mock.calls().filter(c => c.channel === 'tasks:setMode') })
  })
  await test('严格标记与当前任务模式无关：单项一次、无始终允许/批量、拒绝可带原因', async () => {
    await pending([req('strict-1'), req('strict-2', 'Bash', { input: { command: 'echo no-execution' } })])
    assert.equal(await text(mode), '每次询问'); assert.deepEqual(await buttons(), ['允许一次', '拒绝'])
    assert.equal(await text(card + ' .ask-tag'), '仅限本次'); assert.equal(await evaluate(() => document.querySelectorAll('.pending-actions').length), 0)
    await shot('03-strict-cards'); await click(card + ' .ask-foot button', '允许一次')
    assert.deepEqual(decisions(), [['strict-1', { behavior: 'allow' }]]); assert.deepEqual(await ids(), ['strict-2'])
    await click(card + ' .ask-foot button', '拒绝'); await click(card + ' .ask-foot input'); await wc.insertText('请改为只读查询')
    await click(card + ' .ask-foot button', '确认拒绝'); assert.deepEqual(decisions()[1], ['strict-2', { behavior: 'deny', message: '请改为只读查询' }]); assert.deepEqual(await ids(), [])
  })
  await test('混合卡片旧批量仅处理非严格项，严格请求仍独立保留', async () => {
    await pending([req('protected'), req('legacy-1', 'Write', { queryConfirm: false }), req('legacy-2', 'Edit', { queryConfirm: false })])
    assert.deepEqual(await buttons(), ['允许一次', '拒绝'])
    await click('.pending-actions button', '全部允许一次（2）'); assert.deepEqual(decisions(), []); await click('.pending-actions button', '再点一次，确认允许 2 项')
    assert.deepEqual(decisions(), [['legacy-1', { behavior: 'allow' }], ['legacy-2', { behavior: 'allow' }]]); assert.deepEqual(await ids(), ['protected'])
    assert.equal(await evaluate(() => document.querySelectorAll('.pending-actions').length), 0)
  })
  await test('严格服务添加/更新：start:false 不误显示启动且仅原始动作，无 updatedInput', async () => {
    for (const start of [false, true]) for (const replaces of [false, true]) {
      const id = `service-${start}-${replaces}`
      await pending([req(id, 'mcp__deskcode__service_add', { input: { name: 'local-ui', command: 'node server.js', start, ...(replaces ? { replaces: { id: 'old', command: 'node old.js' } } : {}) } })])
      const label = '允许一次：' + (replaces ? '更新' : '添加') + (!start ? '，不启动' : replaces ? '并启动或重启' : '并启动')
      assert.deepEqual(await buttons(), [label, '拒绝']); if (!start) { assert.ok(!label.includes('并启动')); await shot('04-service-' + replaces + '-no-start') }
      await click(card + ' .ask-foot button', label); assert.deepEqual(decisions().at(-1), [id, { behavior: 'allow' }])
    }
  })
  await test('严格计划卡不显示切换模式按钮；拒绝提交失败保留卡片可重试', async () => {
    await pending([req('strict-plan', 'ExitPlanMode', { input: { plan: 'fixture plan' } })])
    assert.deepEqual(await buttons(), ['允许一次', '拒绝']); mock.response(false); await click(card + ' .ask-foot button', '允许一次'); assert.deepEqual(await ids(), ['strict-plan'])
    mock.response(true); await click(card + ' .ask-foot button', '允许一次'); assert.deepEqual(await ids(), []); assert.deepEqual(decisions().at(-1), ['strict-plan', { behavior: 'allow' }])
  })
  await test('严格提问可作答：未完成禁用、单选及多选/自填，回答后仅提交该项', async () => {
    const questions = [{ question: '部署在哪？', options: [{ label: '本地' }, { label: '远端' }] }, { question: '检查哪些？', multiSelect: true, options: [{ label: '代码' }, { label: '日志' }] }]
    await pending([req('question', 'AskUserQuestion', { input: { questions } }), req('question-next')])
    assert.equal(await evaluate(() => document.querySelector('.stack-card.active .ask-foot .primary').disabled), true)
    await click(card + ' .q-block:nth-child(1) .q-opt', '本地'); await click(card + ' .q-block:nth-child(2) .q-opt', '代码')
    await scrollQuestion(); await click(card + ' .q-block:nth-child(2) .q-input'); await wc.insertText('配置'); await settle(); await shot('05-question')
    assert.equal(await evaluate(() => window.__queryInputs.at(-1).trusted), true)
    await click(card + ' .ask-foot button', '提交回答')
    assert.deepEqual(decisions(), [['question', { behavior: 'allow', updatedInput: { questions, answers: { '部署在哪？': '本地', '检查哪些？': '代码, 配置' } } }]])
    assert.deepEqual(await ids(), ['question-next'])
  })
  await test('旧档：始终允许、批量拒绝、服务双选项与计划批准模式均保留', async () => {
    await pending([req('old-always', 'Write', { queryConfirm: false })]); assert.deepEqual(await buttons(), ['允许一次', '本会话内始终允许', '拒绝'])
    await click(card + ' .ask-foot button', '本会话内始终允许'); assert.deepEqual(decisions().at(-1), ['old-always', { behavior: 'allow', always: true }])
    await pending([req('old-batch-1', 'Write', { queryConfirm: false }), req('old-batch-2', 'Bash', { queryConfirm: false })]); await click('.pending-actions button', '全部拒绝'); assert.deepEqual(decisions().slice(-2), [['old-batch-1', { behavior: 'deny' }], ['old-batch-2', { behavior: 'deny' }]])
    for (const [i, label, start] of [[1, '添加并启动', true], [2, '只添加，不启动', false]]) {
      const input = { name: 'legacy', command: 'node unused.js', start: false }
      await pending([req('old-svc-' + i, 'mcp__deskcode__service_add', { queryConfirm: false, input })]); assert.deepEqual(await buttons(), ['添加并启动', '只添加，不启动', '拒绝'])
      await click(card + ' .ask-foot button', label); assert.deepEqual(decisions().at(-1), ['old-svc-' + i, { behavior: 'allow', updatedInput: { ...input, start } }])
    }
    for (const [i, label, switchMode] of [[1, '批准并开始（自动接受编辑）', 'acceptEdits'], [2, '批准（逐项确认）', 'default']]) {
      await pending([req('old-plan-' + i, 'ExitPlanMode', { queryConfirm: false, input: { plan: '旧计划仍可确认' } })]); assert.deepEqual(await buttons(), ['批准并开始（自动接受编辑）', '批准（逐项确认）', '继续修改'])
      await click(card + ' .ask-foot button', label); assert.deepEqual(decisions().at(-1), ['old-plan-' + i, { behavior: 'allow', switchMode }])
    }
  })
  fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(native, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'native-text-input.json'), JSON.stringify(await evaluate(() => window.__queryInputs), null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  return { electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Real product renderer/preload/main/CSS; mock task/mode/permission IPC, real settings IPC; trusted Chromium native clicks; NOT engine e2e or native macOS/Windows acceptance', nativeClicks: native.length, passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests }
}
module.exports = { runSuite }
