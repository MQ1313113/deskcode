const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const mock = require('./ui-ipc-fixture.cjs')
const { expandProjectForTask } = require('../helpers/sidebar.cjs')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const mode = '.composer-left > .pop-wrap > button.chip', card = '.stack-card.active'
const labels = ['每次询问', '自动接受编辑', '计划模式', '完全放行']
const hints = ['编辑文件、运行命令前先问你', '文件修改自动通过，命令仍需确认', '只读分析，先给方案再动手', '不再询问任何操作，请谨慎使用']
async function runSuite(win, reports) {
  const wc = win.webContents, tests = [], evidence = [], native = []
  const evaluate = async (fn, ...args) => {
    const r = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!r.ok) throw new Error(r.error)
    return r.value
  }
  const until = async (fn, message, timeout = 5000) => {
    const end = Date.now() + timeout
    while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(25) }
    throw new Error('Timeout: ' + message)
  }
  const settle = async () => { await sleep(160); await evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))) }
  const text = selector => evaluate(s => document.querySelector(s)?.textContent.trim(), selector)
  const shot = async name => fs.writeFileSync(path.join(reports, name + '.png'), (await wc.capturePage()).toPNG())
  async function click(selector, exactText) {
    const p = await evaluate((selector, exactText) => {
      const el = [...document.querySelectorAll(selector)].find(e => exactText == null || e.textContent.trim() === exactText)
      if (!el) throw new Error('Missing control: ' + selector + ' / ' + exactText)
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (el.disabled || r.width < 4 || r.height < 4 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) throw new Error('Not hittable: ' + selector + ' / ' + exactText + ' ' + JSON.stringify(r.toJSON()))
      window.__classicClick = null; window.__classicTarget = el
      return { x, y }
    }, selector, exactText)
    const z = wc.getZoomFactor(), point = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : { button: 'left', clickCount: 1 }) })
    const observed = await until(() => evaluate(() => window.__classicClick?.trusted && window.__classicClick?.matched && window.__classicClick), 'trusted click: ' + selector)
    native.push({ selector, exactText, ...observed }); await settle()
  }
  const buttons = (selector = card + ' .ask-foot button') => evaluate(s => [...document.querySelectorAll(s)].map(e => e.textContent.trim()), selector)
  const calls = channel => mock.calls().filter(c => c.channel === channel).map(c => c.args)
  const decisions = () => calls('perm:respond')
  const ids = () => evaluate(() => window.__taskPanelStore.getState().perms.map(p => p.requestId))
  const draftText = () => evaluate(() => document.querySelector('.composer textarea').value)
  async function type(value) { await click('.composer textarea'); await wc.insertText(value); await settle() }
  async function seed() {
    await until(() => evaluate(() => window.__taskPanelStore.getState().ready), 'original store init', 15000)
    mock.reset(); wc.setZoomFactor(1); win.setSize(1280, 800)
    await evaluate(async () => {
      const store = window.__taskPanelStore
      if (!window.__classicRecorder) {
        document.addEventListener('click', e => { window.__classicClick = { trusted: e.isTrusted, matched: !!window.__classicTarget?.contains(e.target) } }, true)
        window.__classicInputs = []
        document.addEventListener('input', e => window.__classicInputs.push({ trusted: e.isTrusted, label: e.target.getAttribute('aria-label'), text: e.target.value }), true)
        window.__classicRecorder = true
      }
      await store.getState().saveSettings({ defaultPermissionMode: 'default' })
      await store.getState().refreshTasks()
      store.setState(s => ({ ready: true, view: 'task', activeId: null, timelines: {}, perms: [], loadingHistory: {}, notifs: [], projects: [], info: {}, settingsOpen: false, envOpen: false, updateOpen: false, paletteOpen: false, findOpen: false, rightOpen: false, preview: null, previewFull: false, trustPrompt: null, organize: null, toastMsg: null, settings: { ...s.settings, sidebarWidth: 260 }, proj: { ...s.proj, mine: [], hidden: [], missing: [], pinned: [], order: [] } }))
    })
    await settle()
    await evaluate(() => window.__taskPanelStore.setState({ activeId: 'a' })); await settle()
    // Empty previous successful/failed drafts using native text editing, not a replaced composer.
    await click('.composer textarea'); wc.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] }); wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' }); await settle()
  }
  function req(id, toolName = 'Write', extra = {}) { return { requestId: id, taskId: 'a', toolUseId: 'tool-' + id, toolName, input: { file_path: '/tmp/ui.txt', content: 'UI fixture' }, canAlwaysAllow: true, ...extra } }
  async function pending(list) {
    await evaluate(() => window.__taskPanelStore.setState({ perms: [] })); await settle()
    for (const p of list) wc.send('perm:request', p)
    await until(async () => (await ids()).length === list.length, 'product permission event'); await settle()
  }
  async function choose(label) { await click(mode); await click('.composer .pop-item', label + hints[labels.indexOf(label)]) }
  const switchTask = async id => {
    await expandProjectForTask({ evaluate, click, taskId: id, storeKey: '__taskPanelStore' })
    await click(`.task-row[aria-label="任务：UI-${id}"]`)
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().activeId), id)
  }
  async function test(name, fn) {
    const start = Date.now()
    try { await seed(); await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log('通过 ' + name) }
    catch (e) {
      const n = String(tests.length + 1).padStart(2, '0'); tests.push({ name, status: 'fail', error: e.stack, durationMs: Date.now() - start }); console.error('失败 ' + name + '\n' + e.stack)
      await shot(n + '-failure'); fs.writeFileSync(path.join(reports, n + '-failure.html'), await evaluate(() => document.documentElement.outerHTML))
    }
  }
  await test('旧任务只有经典四档，完全放行取消不切换、确认才启用，绝不改全局设置', async () => {
    const before = await evaluate(() => window.api.settings.get())
    await click(mode); assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.composer .pop-label')].map(e => e.textContent)), labels); await shot('01-classic-menu')
    await click('.composer .pop-item:first-child')
    for (const label of labels.slice(0, 3)) { await choose(label); assert.equal(await text(mode), label) }
    const n = calls('tasks:setMode').length
    await choose('完全放行'); assert.equal(await text('.modal-title'), '启用「完全放行」？'); assert.equal(calls('tasks:setMode').length, n)
    await click('.modal-foot .btn', '取消'); assert.equal(await text(mode), '计划模式'); assert.equal(calls('tasks:setMode').length, n)
    await choose('完全放行'); await shot('02-bypass-risk'); await click('.modal-foot .btn', '我了解风险，启用'); assert.equal(await text(mode), '⚠ 完全放行')
    assert.deepEqual(await evaluate(() => window.api.settings.get()), before)
    assert.equal(await evaluate(() => /查询自动允许|查询放行，变更确认|仅限本次/.test(document.body.innerText)), false)
  })
  await test('新任务也是经典四档且完全放行需要风险确认，返回新任务重置默认', async () => {
    await click('.new-btn')
    await click(mode); assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.composer .pop-label')].map(e => e.textContent)), labels)
    await click('.composer .pop-item:first-child'); await choose('完全放行'); await click('.modal-foot .btn', '取消'); assert.equal(await text(mode), '每次询问')
    await choose('完全放行'); await click('.modal-foot .btn', '我了解风险，启用'); assert.equal(await text(mode), '⚠ 完全放行')
    await switchTask('a'); await click('.new-btn'); assert.equal(await text(mode), '每次询问'); assert.deepEqual(calls('tasks:setMode'), [])
  })
  await test('设置仅安全三档，实际设置 IPC 持久化并只影响新任务', async () => {
    await click('.side-foot > button[aria-label="设置"]'); await click('.modal .field:nth-of-type(2) .chip')
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.modal .pop-label')].map(e => e.textContent)), labels.slice(0, 3)); await shot('03-settings')
    await click('.modal .pop-item', labels[2] + hints[2]); assert.equal((await evaluate(() => window.api.settings.get())).defaultPermissionMode, 'plan')
    await until(() => JSON.parse(fs.readFileSync(path.join(process.env.DESKCODE_USERDATA, 'data/settings.json'), 'utf8')).defaultPermissionMode === 'plan', 'real settings debounced disk write')
    const disk = JSON.parse(fs.readFileSync(path.join(process.env.DESKCODE_USERDATA, 'data/settings.json'), 'utf8')); assert.equal(disk.defaultPermissionMode, 'plan')
    await click('.modal-head > button'); assert.equal(await text(mode), '每次询问'); await click('.new-btn'); assert.equal(await text(mode), '计划模式')
    evidence.push({ settingsDiskDefault: disk.defaultPermissionMode })
  })
  await test('四档热切换互不污染，慢回包仍归原任务，失败回包不提前改变显示', async () => {
    for (const [id, label] of [['b', '自动接受编辑'], ['c', '计划模式'], ['d', '⚠ 完全放行'], ['a', '每次询问']]) { await switchTask(id); assert.equal(await text(mode), label) }
    mock.next('tasks:setMode', { delay: 1000 }); await choose('计划模式'); assert.equal(await text(mode), '每次询问'); await switchTask('b')
    await sleep(1100); assert.equal(await text(mode), '自动接受编辑'); await switchTask('a'); assert.equal(await text(mode), '计划模式')
    mock.next('tasks:setMode', { reject: true }); await choose('自动接受编辑'); assert.equal(await text(mode), '计划模式'); assert.ok((await text('.toast')).includes('未能切换权限'))
    evidence.push({ modeCalls: calls('tasks:setMode') })
  })
  await test('遗留任务在全局 bypass 下显示 default、历史保留且不主动批准，渲染层旧值也规范化', async () => {
    await evaluate(async () => { await window.__taskPanelStore.getState().saveSettings({ defaultPermissionMode: 'bypassPermissions' }); await window.__taskPanelStore.getState().refreshTasks() })
    await switchTask('legacy'); assert.equal(await text(mode), '每次询问'); assert.ok((await text('.scroller')).includes('历史消息保持不变'))
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().tasks.find(t => t.id === 'legacy').permissionMode), 'default')
    assert.deepEqual(decisions(), []); assert.deepEqual(calls('tasks:setMode'), [])
    await evaluate(async () => { await window.__taskPanelStore.getState().setMode('queryConfirm') }); assert.deepEqual(calls('tasks:setMode'), [['legacy', 'default']]); assert.equal(await text(mode), '每次询问')
    await evaluate(() => window.__taskPanelStore.getState().patchDraft({ mode: 'queryConfirm' })); assert.equal(await evaluate(() => window.__taskPanelStore.getState().draft.mode), 'default')
  })
  await test('经典单项允许/始终允许/带理由拒绝，旧 queryConfirm 标记不能恢复专属卡片', async () => {
    await pending([req('allow', 'Write', { queryConfirm: true }), req('deny', 'Bash', { input: { command: 'echo no-execution' } })])
    assert.deepEqual(await buttons(), ['允许一次', '本会话内始终允许', '拒绝']); assert.equal(await text(card + ' .ask-tag'), '需要你确认')
    await click(card + ' .ask-foot button', '本会话内始终允许'); assert.deepEqual(decisions(), [['allow', { behavior: 'allow', always: true }]])
    await click(card + ' .ask-foot button', '拒绝'); await click(card + ' .ask-foot input'); await wc.insertText('请不要执行'); await click(card + ' .ask-foot button', '确认拒绝')
    assert.deepEqual(decisions().at(-1), ['deny', { behavior: 'deny', message: '请不要执行' }]); assert.deepEqual(await ids(), [])
  })
  await test('经典批量两次确认才允许且不含提问/计划/服务，批量拒绝仍可用', async () => {
    await pending([req('one', 'Write', { queryConfirm: true }), req('two', 'Bash'), req('q', 'AskUserQuestion', { input: { questions: [] } }), req('plan', 'ExitPlanMode'), req('svc', 'mcp__deskcode__service_add')])
    await click('.pending-actions button', '全部允许一次（2）'); assert.deepEqual(decisions(), []); await click('.pending-actions button', '再点一次，确认允许 2 项')
    assert.deepEqual(decisions(), [['one', { behavior: 'allow' }], ['two', { behavior: 'allow' }]]); assert.deepEqual(await ids(), ['q', 'plan', 'svc'])
    await pending([req('deny-one'), req('deny-two')]); await click('.pending-actions button', '全部拒绝'); assert.deepEqual(decisions().slice(-2), [['deny-one', { behavior: 'deny' }], ['deny-two', { behavior: 'deny' }]])
  })
  await test('经典服务双选项和计划两种批准档位保留，陈旧标记不改变行为', async () => {
    for (const [id, label, start] of [['svc-start', '添加并启动', true], ['svc-only', '只添加，不启动', false]]) {
      const input = { name: 'classic', command: 'node unused.js', start: false }
      await pending([req(id, 'mcp__deskcode__service_add', { queryConfirm: true, input })]); assert.deepEqual(await buttons(), ['添加并启动', '只添加，不启动', '拒绝'])
      await click(card + ' .ask-foot button', label); assert.deepEqual(decisions().at(-1), [id, { behavior: 'allow', updatedInput: { ...input, start } }])
    }
    for (const [id, label, switchMode] of [['plan-edit', '批准并开始（自动接受编辑）', 'acceptEdits'], ['plan-default', '批准（逐项确认）', 'default']]) {
      await pending([req(id, 'ExitPlanMode', { queryConfirm: true, input: { plan: '经典计划仍需用户确认' } })]); assert.deepEqual(await buttons(), ['批准并开始（自动接受编辑）', '批准（逐项确认）', '继续修改'])
      await click(card + ' .ask-foot button', label); assert.deepEqual(decisions().at(-1), [id, { behavior: 'allow', switchMode }])
    }
  })
  await test('经典提问未回答禁止提交，原生选择后提交答案，跳过和计划修改仍可拒绝', async () => {
    const questions = [{ question: '部署在哪里？', options: [{ label: '本地' }, { label: '远端' }] }]
    await pending([req('question', 'AskUserQuestion', { input: { questions } })])
    assert.equal(await evaluate(() => document.querySelector('.stack-card.active .ask-foot .primary').disabled), true)
    await click(card + ' .q-opt', '本地'); await click(card + ' .ask-foot button', '提交回答')
    assert.deepEqual(decisions().at(-1), ['question', { behavior: 'allow', updatedInput: { questions, answers: { '部署在哪里？': '本地' } } }])
    await pending([req('skip', 'AskUserQuestion', { input: { questions } })]); await click(card + ' .ask-foot button', '跳过'); assert.equal(decisions().at(-1)[1].behavior, 'deny')
    await pending([req('revise', 'ExitPlanMode', { input: { plan: '先删除整个目录' } })]); await click(card + ' .ask-foot button', '继续修改')
    await click(card + ' .ask-foot input'); await wc.insertText('请先备份'); await click(card + ' .ask-foot button', '发送修改意见')
    assert.deepEqual(decisions().at(-1), ['revise', { behavior: 'deny', message: '请修改计划：请先备份' }])
  })
  await test('权限提交慢/false/throw 均不提前消失，重复点击单次 IPC、可继续重试', async () => {
    await pending([req('retain')]); mock.next('perm:respond', { delay: 900, value: false })
    await click(card + ' .ask-foot button', '允许一次'); assert.deepEqual(await ids(), ['retain']); await click(card + ' .ask-foot button', '允许一次'); assert.equal(decisions().length, 1)
    await sleep(950); assert.deepEqual(await ids(), ['retain']); mock.next('perm:respond', { reject: true }); await click(card + ' .ask-foot button', '允许一次'); assert.deepEqual(await ids(), ['retain'])
    await shot('04-failed-permission-retained'); await click(card + ' .ask-foot button', '允许一次'); assert.deepEqual(await ids(), []); assert.equal(decisions().length, 3)
  })
  await test('旧任务文字和附件发送慢/false/throw 不清空，成功才清除且失败不产生伪用户消息', async () => {
    await type('保留失败的消息'); await click('.composer [aria-label="添加文件附件"]'); assert.equal(await evaluate(() => document.querySelectorAll('.achip').length), 1)
    mock.next('tasks:send', { delay: 900, value: { ok: false, error: '可重试失败' } }); await click('.composer .send'); assert.equal(await draftText(), '保留失败的消息'); assert.equal(await evaluate(() => document.querySelector('.composer .send').disabled), true)
    await sleep(950); assert.equal(await draftText(), '保留失败的消息'); assert.equal(await evaluate(() => document.querySelectorAll('.achip').length), 1)
    mock.next('tasks:send', { reject: true }); await click('.composer .send'); assert.equal(await draftText(), '保留失败的消息'); assert.equal(await evaluate(() => document.querySelectorAll('.msg-user').length), 0)
    await shot('05-failed-message-retained'); await click('.composer .send'); assert.equal(await draftText(), ''); assert.equal(await evaluate(() => document.querySelectorAll('.achip').length), 0)
    assert.equal(calls('tasks:send').length, 3); assert.equal(calls('tasks:send').at(-1)[3][0].name, 'retain.txt'); assert.equal(await evaluate(() => document.querySelectorAll('.msg-user').length), 1)
    evidence.push({ sendCalls: calls('tasks:send') })
  })
  await test('发送等待时新输入不会因成功回包被清掉', async () => {
    await type('已提交内容'); mock.next('tasks:send', { delay: 900 }); await click('.composer .send'); await type(' 后续草稿'); await sleep(1000)
    assert.equal(await draftText(), '已提交内容 后续草稿'); assert.equal(calls('tasks:send')[0][1], '已提交内容')
  })
  await test('新任务创建 false/throw 保持输入和附件且不产生幽灵任务，重试成功再切任务', async () => {
    await click('.new-btn')
    // Actual fixture directory comes from the loaded tasks; no product command is run.
    await evaluate(() => window.__taskPanelStore.getState().patchDraft({ cwd: window.__taskPanelStore.getState().tasks[0].cwd }))
    await type('创建失败时保留'); await click('.composer [aria-label="添加文件附件"]')
    mock.next('tasks:create', { value: { ok: false, error: 'fixture create failure' } }); await click('.composer .send'); assert.equal(await draftText(), '创建失败时保留'); assert.equal(await evaluate(() => window.__taskPanelStore.getState().view), 'new'); assert.equal(await evaluate(() => window.__taskPanelStore.getState().tasks.length), 5)
    mock.next('tasks:create', { reject: true }); await click('.composer .send'); assert.equal(await draftText(), '创建失败时保留'); assert.equal(await evaluate(() => document.querySelectorAll('.achip').length), 1)
    await click('.composer .send'); assert.equal(await evaluate(() => window.__taskPanelStore.getState().view), 'task'); assert.equal(calls('tasks:create').at(-1)[0].files[0].name, 'retain.txt')
  })
  await test('信任取消保留消息且不发送，确认信任后才提交并清空', async () => {
    mock.trusted(false); await type('等待目录信任'); await click('.composer .send'); assert.ok((await text('.modal-title')).includes('要信任这个文件夹吗')); assert.equal(await draftText(), '等待目录信任'); assert.deepEqual(calls('tasks:send'), [])
    await click('.modal-foot .btn', '取消'); assert.equal(await draftText(), '等待目录信任'); assert.equal(await evaluate(() => document.querySelector('.composer .send').disabled), false)
    await click('.composer .send'); await click('.modal-foot .btn', '信任并继续'); assert.equal(await draftText(), ''); assert.equal(calls('tasks:send').length, 1)
  })
  fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(native, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'native-text-input.json'), JSON.stringify(await evaluate(() => window.__classicInputs), null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  return { electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Original product renderer/preload/main/CSS; mocked tasks and permission IPC, real settings IPC/disk; trusted native clicks and input. Not SDK e2e; not native Windows/macOS acceptance.', nativeClicks: native.length, passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests }
}
module.exports = { runSuite }
