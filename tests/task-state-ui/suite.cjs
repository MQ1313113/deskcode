const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { native } = require('./native.cjs')
const LABEL = { idle: '空闲', running: '运行中', waiting: '等待你确认', error: '出错' }
const TA = 'textarea[aria-label="任务消息"]'
async function runSuite(win, reports, { fixture: f, events }) {
  const n = native(win, reports)
  const { wc, evaluate, until, settle, reload, click, wheel, key, text, append, clickText, shot, sleep } = n
  const snapshots = [], audits = []
  const calls = channel => f.calls.filter(c => c.channel === channel)
  const test = (name, fn) => n.test(name, async () => {
    try { await fn() }
    finally {
      audits.push({ name, calls: JSON.parse(JSON.stringify(f.calls)) })
      f.clear(); await settle()
    }
  })
  async function seed(options = {}) {
    wc.setZoomFactor(1); win.setSize(1280, 800); f.reset(options)
    await reload()
    await evaluate(async () => { await window.__taskStateStore.getState().openTask('a') })
    await until(() => evaluate(() => window.__taskStateStore.getState().historyPaging.a?.ready && !window.__taskStateStore.getState().historyPaging.a.loading), '真实单页 historyPage 完成')
    // 本用例明确读取并保留全部140条长历史；完整缓存不代表全量DOM挂载。
    if (options.long) await evaluate(async () => { await window.__taskStateStore.getState().reloadHistory('a') })
    await until(() => evaluate(() => !!document.querySelector('.task-h')), '真实TaskView已打开')
    const head = '.group-head[aria-label="项目：trusted-offline-project"]'
    if (await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded') === 'false', head)) await click(head)
    await until(() => evaluate(() => !!document.querySelector('.task-row[aria-label="任务：离线状态任务 a"]')), '真实侧栏任务行可见')
    await settle()
    assert.equal(await evaluate(() => window.__taskStateStore.getState().trustPrompt), null, 'fixture提前信任，不点击信任弹窗')
    assert.equal(calls('tasks:send').length, 0, '打开fixture不能自动发送')
    assert.equal(await evaluate(() => window.api.tasks.send === undefined), false, '保留原始preload API')
    f.calls = []
  }
  async function observe(id = 'a') {
    return evaluate(id => {
      const s = window.__taskStateStore.getState(), task = s.tasks.find(t => t.id === id)
      const row = [...document.querySelectorAll('.task-row')].find(el => el.getAttribute('aria-label') === '任务：离线状态任务 ' + id)
      const head = [...document.querySelectorAll('.group-head')].find(el => el.getAttribute('aria-label') === '项目：trusted-offline-project')
      const chip = document.querySelector('.task-view .state-chip'), button = document.querySelector('.composer .send'), ta = document.querySelector('textarea[aria-label="任务消息"]'), scroll = document.querySelector('.task-view .scroller')
      const mark = row?.querySelector('.st')
      return { activeId: s.activeId, view: s.view, task, chip: chip && { text: chip.textContent.trim(), label: chip.getAttribute('aria-label'), classes: [...chip.classList] }, row: row && { classes: [...row.classList], mark: mark && [...mark.classList], label: mark?.getAttribute('aria-label'), pendingText: row.querySelector('.need')?.textContent || '' }, project: head && { description: head.getAttribute('aria-description') || '', executingDot: !!head.querySelector('.sidebar-executing-dot'), serviceDot: !!head.querySelector('.sidebar-service-dot') }, button: button && { label: button.getAttribute('aria-label'), stop: button.classList.contains('stop'), disabled: button.disabled, tip: button.getAttribute('data-tip') }, text: ta?.value, followSendSeq: s.followSendSeq, jump: !!document.querySelector('.task-view .jump'), scroll: scroll && { top: scroll.scrollTop, height: scroll.scrollHeight, client: scroll.clientHeight, distance: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight }, userTexts: (s.timelines[id] || []).filter(t => t.kind === 'user').map(t => t.text), perms: s.perms.filter(p => p.taskId === id).length, working: !!document.querySelector('.task-view .working') }
    }, id)
  }
  async function consistent(state, pendingCount = 0, tag = state, options = {}) {
    await until(() => evaluate((state, count) => { const t = window.__taskStateStore.getState().tasks.find(t => t.id === 'a'); return t?.state === state && t.pendingCount === count }, state, pendingCount), 'store最终状态 ' + tag)
    await settle()
    const s = await observe(); snapshots.push({ tag, at: Date.now(), ...s })
    fs.writeFileSync(path.join(reports, 'state-snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
    assert.equal(s.task.state, state, tag + ': store状态')
    assert.equal(s.task.pendingCount, pendingCount, tag + ': pendingCount')
    assert.equal(s.chip?.text, LABEL[state], tag + ': 顶部文本')
    assert.equal(s.chip?.label, '任务状态：' + LABEL[state], tag + ': 顶部无障碍文本')
    assert.ok(s.chip?.classes.includes(state), tag + ': 顶部CSS状态')
    const mark = state === 'idle' ? 'none' : state
    assert.ok(s.row?.mark.includes(mark), tag + ': 侧栏状态标记 ' + JSON.stringify(s.row))
    assert.equal(s.row?.classes.includes('waiting'), state === 'waiting', tag + ': 侧栏待确认样式')
    assert.equal(s.row?.pendingText, state === 'waiting' ? '待确认' : '', tag + ': 侧栏待确认文字')
    assert.equal(s.project?.executingDot, state === 'running', tag + ': 项目蓝色执行点')
    assert.equal(s.project?.serviceDot, false, '没有服务fixture，不能混淆服务点和执行蓝点')
    if (state === 'running') assert.match(s.project.description, /1 个任务正在执行/)
    else assert.doesNotMatch(s.project?.description || '', /任务正在执行/)
    const busy = state === 'running' || state === 'waiting', hasText = !!s.text?.trim()
    assert.equal(s.button?.stop, busy && !hasText, tag + ': 发送/停止类型')
    assert.equal(s.button?.label, busy && !hasText ? '停止当前任务' : busy ? '发送消息并排队' : '发送消息', tag + ': 发送/停止无障碍名称')
    if (!busy && !hasText) assert.equal(s.button?.disabled, true, tag + ': 空输入不能发送')
    if (hasText && options.readyToSend) assert.equal(s.button?.disabled, false, tag + ': 输入后恢复发送')
    if (!busy) assert.equal(s.working, false, tag + ': 不残留工作动画')
    return s
  }
  async function push(state, pendingCount = 0, tag = state) { f.emitState('a', state, pendingCount); return consistent(state, pendingCount, tag) }
  async function directSend(value) {
    await evaluate(value => {
      window.__stateUISendDone = false; window.__stateUISendError = null
      void window.__taskStateStore.getState().sendMessage(value, [], []).then(ok => { window.__stateUISendResult = ok; window.__stateUISendDone = true }, e => { window.__stateUISendError = String(e); window.__stateUISendDone = true })
    }, value)
  }
  async function waitSend(gate) { await until(() => gate.entered, '进入受控tasks:send IPC') }
  async function finishDirect() {
    await until(() => evaluate(() => window.__stateUISendDone), '生产sendMessage已完成')
    assert.equal(await evaluate(() => window.__stateUISendError), null)
    assert.equal(await evaluate(() => window.__stateUISendResult), true)
  }
  async function refreshControlled() {
    await evaluate(() => { window.__stateUIListDone = false; void window.__taskStateStore.getState().refreshTasks().then(() => { window.__stateUIListDone = true }) })
    await until(() => f.listGate?.entered, '进入受控tasks:list IPC')
  }
  await test('原始preload/store初始化；idle顶部、侧栏、执行蓝点和发送停止一致', async () => {
    await seed(); await consistent('idle', 0, 'startup-idle'); await shot('startup-idle')
    assert.deepEqual(await evaluate(() => ['sendMessage', 'refreshTasks', 'interrupt', 'respondPerm'].map(k => typeof window.__taskStateStore.getState()[k])), ['function', 'function', 'function', 'function'])
  })
  await test('真实task:state运行→等待审批→空闲；真实审批卡片点击只进入mock IPC', async () => {
    await seed(); await push('running', 0, 'approval-running')
    f.emitPermission(); await push('waiting', 1, 'approval-waiting')
    await until(() => evaluate(() => !!document.querySelector('.ask-card.perm')), '真实审批卡片')
    await shot('approval-waiting')
    await clickText('.ask-card.perm .ask-foot button', '^\\s*允许一次\\s*$')
    assert.equal(calls('perm:respond').length, 1)
    assert.deepEqual(calls('perm:respond')[0].args, ['offline-permission', { behavior: 'allow' }])
    await until(() => evaluate(() => window.__taskStateStore.getState().perms.length === 0), 'mock perm:resolved移除真实审批卡片')
    // Explicit simulated backend state: accepting permission is not SDK completion.
    await push('idle', 0, 'approval-idle'); assert.equal(calls('tasks:send').length, 0); await shot('approval-idle')
  })
  for (const terminal of ['idle', 'waiting', 'error']) await test(`生产sendMessage未回执时收到${terminal}事件；迟到ok不能覆盖实时状态`, async () => {
    await seed(); const gate = f.hold('send'); await directSend('迟到回执 ' + terminal); await waitSend(gate)
    await push('running', 0, terminal + '-before-terminal')
    const count = terminal === 'waiting' ? 2 : 0
    await push(terminal, count, terminal + '-before-ack')
    f.release('send'); await finishDirect()
    await consistent(terminal, count, terminal + '-after-late-ack')
    const s = await observe(); assert.equal(s.userTexts.filter(t => t === '迟到回执 ' + terminal).length, 1, '回执仍发布唯一用户消息')
    await sleep(220); await consistent(terminal, count, terminal + '-stable'); await shot('late-ack-' + terminal)
  })
  for (const latest of ['idle', 'waiting', 'error']) await test(`延迟tasks:list捕获running旧快照；${latest}推送后回包不能回滚状态`, async () => {
    await seed(); await push('running')
    f.hold('list'); await refreshControlled()
    const count = latest === 'waiting' ? 3 : 0
    await push(latest, count, 'list-' + latest + '-before-release')
    f.release('list'); await until(() => evaluate(() => window.__stateUIListDone), '生产refreshTasks完成')
    await consistent(latest, count, 'list-' + latest + '-after-stale-response')
  })
  await test('同一轮send/list都迟到：idle保持，后台B状态不污染A', async () => {
    await seed(); await push('running'); const send = f.hold('send'); await directSend('双回包竞态'); await waitSend(send)
    f.hold('list'); await refreshControlled(); await push('idle', 0, 'both-idle-before')
    f.emitState('b', 'waiting', 1)
    f.release('send'); await finishDirect(); await consistent('idle', 0, 'both-send-first')
    f.release('list'); await until(() => evaluate(() => window.__stateUIListDone), '迟到list结束'); await consistent('idle', 0, 'both-list-second')
    const b = await observe('b'); assert.equal(b.task.state, 'waiting'); assert.equal(b.task.pendingCount, 1); assert.equal(b.activeId, 'a')
  })
  await test('native发送期间继续输入不会丢稿或自动发送；回执后Enter连续发送正常', async () => {
    await seed(); const first = f.hold('send')
    await text(TA, '第一条用户输入'); await click('.composer .send'); await waitSend(first)
    await text(TA, '第二条继续输入'); await append('，保留后续草稿')
    await key('Enter'); assert.equal(calls('tasks:send').length, 1, '等待同一回执时不重复提交')
    await push('running'); await push('idle', 0, 'continuous-idle-before-ack')
    f.release('send'); await until(() => evaluate(() => !document.querySelector('.composer .send').disabled), '回执后第二条草稿可发送')
    const expected = '第二条继续输入，保留后续草稿'
    assert.equal((await observe()).text, expected)
    await consistent('idle', 0, 'continuous-first-ack', { readyToSend: true })
    const second = f.hold('send'); await click(TA); await key('Enter'); await waitSend(second)
    assert.deepEqual(calls('tasks:send').map(c => c.args[1]), ['第一条用户输入', expected])
    f.emitState('a', 'running'); f.release('send')
    await until(() => evaluate(() => document.querySelector('textarea[aria-label="任务消息"]').value === ''), '仅清空成功提交的第二条')
    await consistent('running', 0, 'continuous-second-ack'); await push('idle')
    await text(TA, '第三条继续发送'); await key('Enter')
    await until(() => calls('tasks:send').length === 3, '第三条正常发送')
    await until(() => evaluate(() => document.querySelector('textarea[aria-label="任务消息"]').value === ''), '第三条成功清空')
    await push('idle', 0, 'continuous-third-complete')
    const s = await observe(); for (const t of ['第一条用户输入', expected, '第三条继续发送']) assert.equal(s.userTexts.filter(x => x === t).length, 1)
    assert.equal(await evaluate(() => window.__taskStateStore.getState().trustPrompt), null)
    await shot('continuous-input-idle')
  })
  await test('运行中与等待审批时可补充输入；空草稿停止按钮经生产interrupt和task:state归闲', async () => {
    for (const state of ['running', 'waiting']) {
      await seed(); await push(state, state === 'waiting' ? 1 : 0)
      await text(TA, '可继续补充'); await consistent(state, state === 'waiting' ? 1 : 0, state + '-draft', { readyToSend: true })
      await click(TA); await key('a', [process.platform === 'darwin' ? 'meta' : 'control']); await key('Backspace')
      await consistent(state, state === 'waiting' ? 1 : 0, state + '-empty')
      await click('.composer .send.stop'); await until(() => calls('tasks:interrupt').length === 1, '真实interrupt进入mock')
      assert.deepEqual(calls('tasks:interrupt')[0].args, ['a']); await consistent('idle', 0, state + '-stopped')
    }
  })
  await test('发送失败不虚构running，不清空草稿；明确重试仍可发送', async () => {
    await seed(); const gate = f.hold('send')
    await text(TA, '失败后保留原草稿'); await click('.composer .send'); await waitSend(gate)
    f.release('send', { ok: false, error: '离线fixture拒绝发送' })
    await until(() => evaluate(() => !document.querySelector('.composer .send').disabled), '失败后解除提交锁')
    await consistent('idle', 0, 'rejected-send', { readyToSend: true })
    assert.equal((await observe()).text, '失败后保留原草稿'); assert.deepEqual((await observe()).userTexts, [])
    await click('.composer .send'); await until(() => calls('tasks:send').length === 2, '用户明确重试')
    await until(() => evaluate(() => document.querySelector('textarea[aria-label="任务消息"]').value === ''), '重试提交成功')
    await push('idle', 0, 'retry-idle')
  })
  await test('上翻真实长历史后发送仍回到底部；迟到idle回执不破坏回底和连续发送', async () => {
    await seed({ long: true })
    await until(async () => { const s = await observe(); return s.scroll?.distance <= 3 && !s.jump && await evaluate(() => !window.__taskStateStore.getState().loadingHistory.a && window.__taskStateStore.getState().timelines.a.length === 140) }, '真实140条历史加载完成且生产跟随已到底')
    const before = await observe()
    assert.ok(before.scroll.height > before.scroll.client + 1000, '真实TimelineList长历史，不注入假滚动DOM')
    assert.equal(await evaluate(() => document.querySelectorAll('.task-view .scroller .timeline > [data-tid]').length), 60, '完整reload缓存140条但只挂载最近30对用户和助手节点')
    assert.equal(before.userTexts.length, 70, '旧用户原文仍全部保留，不以减少缓存换取分页通过')
    // sendInputEvent uses the native (positive-up) sign, not DOM WheelEvent's positive-down sign.
    const input = await wheel('.task-view .scroller', 1400)
    assert.ok(input.deltaY < 0, '可信DOM wheel确实向上翻历史')
    assert.ok(input.after.top < input.before.top, '原生上翻真实降低scrollTop')
    await until(async () => { const s = await observe(); return s.jump && s.scroll.distance > 150 && s.scroll.top < before.scroll.top - 150 }, 'Chromium原生滚轮上翻触发回底按钮')
    await consistent('idle', 0, 'scroll-native-up'); await shot('native-history-scrolled-up')
    const seq = (await observe()).followSendSeq, gate = f.hold('send')
    await text(TA, '上翻后发送第一条'); await click('.composer .send'); await waitSend(gate)
    const pending = await observe()
    assert.ok(pending.jump && pending.scroll.distance > 150, '编辑和提交未回执时仍保持真实上翻位置')
    assert.equal(pending.followSendSeq, seq, '成功回执前尚未触发生产发送跟随')
    snapshots.push({ tag: 'scroll-before-ack', at: Date.now(), ...pending })
    f.emitState('a', 'running'); f.emitState('a', 'idle'); f.release('send')
    await until(async () => { const s = await observe(); return s.text === '' && s.followSendSeq > seq && s.scroll.distance <= 3 && !s.jump }, '生产followSendSeq成功回底并清空已发送内容')
    await consistent('idle', 0, 'scroll-after-late-ack'); await text(TA, '回底后第二条')
    await key('Enter'); await until(() => calls('tasks:send').length === 2, '回底后连续发送')
    await until(async () => { const s = await observe(); return s.text === '' && s.scroll.distance <= 3 && !s.jump }, '第二次发送仍跟随底部')
    await push('idle', 0, 'scroll-second-idle'); await shot('send-follows-bottom')
  })
  await test('最终交付区只展示两个bin和说明，40个散列txt与过程预览不混入；全部文件仍可查', async () => {
    await seed({ delivery: true })
    await until(() => evaluate(() => document.querySelectorAll('.outputs .fchip-name').length === 3), '三个真实交付卡片挂载')
    const names = await evaluate(() => [...document.querySelectorAll('.outputs .fchip-name')].map(e => e.textContent))
    assert.deepEqual(names.sort(), ['a_board_care.bin', 'a_board_private.bin', '打包说明.md'].sort())
    assert.equal(await evaluate(() => document.querySelector('.outputs .fchip.more') !== null), false)
    await shot('delivery-three-files')
    await evaluate(() => window.__taskStateStore.getState().toggleRight('files'))
    await until(() => evaluate(() => document.querySelectorAll('.ftab .frow').length === 3), '默认最终交付列表三个文件')
    await clickText('.ftab .file-scope button', '^全部文件$')
    await until(() => evaluate(() => document.querySelectorAll('.ftab .frow').length === 44), '全部文件保留40个扫描txt、预览和三个交付')
    await clickText('.ftab .file-scope button', '^交付文件$')
    await until(() => evaluate(() => document.querySelectorAll('.ftab .frow').length === 3), '切回最终交付没有过程文件')
    await shot('delivery-final-tab')
  })
  await test('成功的空交付清单替换前清单；底部不恢复三个旧成品，默认文件页不拿过程文件补数', async () => {
    await seed({ delivery: 'empty' })
    await until(() => evaluate(() => !window.__taskStateStore.getState().historyPaging.a?.loading), '空清单分页历史加载完成')
    assert.equal(await evaluate(() => document.querySelectorAll('.outputs').length), 0)
    await evaluate(() => window.__taskStateStore.getState().toggleRight('files'))
    await until(() => evaluate(() => !!document.querySelector('.ftab .panel-empty')), '默认最终交付空态')
    assert.equal(await evaluate(() => document.querySelectorAll('.ftab .frow').length), 0)
    await shot('delivery-empty-list')
  })
  await test('没有生产SDK/CLI/网络尝试，所有界面输入可信且renderer没有异常', async () => {
    assert.deepEqual(events.filter(e => e.kind === 'forbidden-operation'), [])
    assert.deepEqual(n.errors, [])
    assert.ok(n.inputs.filter(i => i.trusted && i.type === 'click').length >= 10)
    assert.ok(n.inputs.filter(i => i.trusted && i.type === 'input').length >= 5)
    assert.ok(n.inputs.filter(i => i.trusted && i.type === 'keydown').length >= 5)
    assert.ok(n.inputs.some(i => i.type === 'wheel' && i.trusted && i.matched && i.deltaY < 0 && i.after.top < i.before.top), '保留可信原生滚轮上翻证据')
  })
  fs.writeFileSync(path.join(reports, 'ipc-audit-by-test.json'), JSON.stringify(audits, null, 2) + '\n')
  return n.finish({ version: process.env.DC_STATE_UI_VERSION, caveat: 'Renderer/store IPC-order regression only. Offline custom main does not import production main, engine, SDK or CLI. Permission completion and interrupt state are explicit mock events, not backend execution acceptance. Native OS titlebar, real provider/SDK, persistence/restart and full backend task-state machine are outside scope.' })
}
module.exports = { runSuite }
