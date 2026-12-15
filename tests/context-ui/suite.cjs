const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { clipboard } = require('electron')
const { native } = require('./native.cjs')
const { ABUSE_403 } = require('./ipc-fixture.cjs')
const { expandProjectForTask } = require('../helpers/sidebar.cjs')
async function runSuite(win, reports, { fixture: f }) {
  const n = native(win, reports)
  const { wc, evaluate, until, settle, reload, click, key, text, clickText, shot, sleep } = n
  const ipcAudits = []
  const test = (name, fn) => n.test(name, async () => { try { await fn() } finally { ipcAudits.push({ name, calls: JSON.parse(JSON.stringify(f.calls)) }) } })
  // Selectors target production components only. Test attributes only identify existing nodes.
  const ui = { trigger: '.context-chip', pop: '.context-modal', custom: '.modal:has(.compact-focus)', risk: '.risk-card', compact: '.compact-card', session: '.session-boundary', recover: '.session-modal' }
  const calls = channel => f.calls.filter(c => c.channel === channel)
  const noMessage = () => { assert.equal(calls('tasks:send').length, 0, 'must not automatically send'); assert.equal(calls('tasks:create').length, 0, 'must not automatically create/message') }
  const state = () => evaluate(() => { const s = window.__contextStore.getState(); return { activeId: s.activeId, view: s.view, tasks: s.tasks, context: s.context, contextFull: s.contextFull, taskOperation: s.taskOperation, recoverPrompt: s.recoverPrompt, timelines: s.timelines } })
  const body = () => evaluate(() => document.body.innerText)
  const content = s => evaluate(s => document.querySelector(s)?.textContent || '', s)
  async function seed(options = {}) {
    wc.setZoomFactor(1); win.setSize(1280, 800); f.reset()
    if (options.setup) options.setup(f)
    await reload()
    await evaluate((platform) => { const store = window.__contextStore; store.setState(s => ({ app: { ...s.app, platform }, settings: { ...s.settings, theme: 'dark', sidebarWidth: 288 }, context: {}, contextFull: {}, contextBusy: {}, contextError: {}, taskOperation: {}, recoverPrompt: null, sessionJump: null, rightOpen: false, rightTab: 'changes', preview: null, previewFull: false, settingsOpen: false, envOpen: false, findOpen: false, toastMsg: null, update: null })); document.documentElement.dataset.platform = platform }, options.platform || 'win32')
    await open(options.id || 'a')
    await until(() => evaluate(s => !!document.querySelector(s), ui.trigger), 'production context control')
    await settle(); f.calls = []
  }
  async function open(id) {
    await expandProjectForTask({ evaluate, click, taskId: id, storeKey: '__contextStore' })
    await click(`.task-row[aria-label="任务：上下文任务 ${id}"]`)
    await until(async () => (await state()).activeId === id, 'open task ' + id)
    await settle()
  }
  async function menu() { if (!await evaluate(s => !!document.querySelector(s), ui.pop)) await click(ui.trigger); await until(() => evaluate(s => !!document.querySelector(s), ui.pop), 'context modal') }
  async function detail() { await menu(); await clickText(ui.pop + ' button', '查询完整详情'); await settle() }
  async function now() {
    await menu(); await clickText(ui.pop + ' button', '立即压缩'); assert.equal(calls('tasks:compact').length, 0, 'immediate compact also requires confirmation')
    await clickText('.modal .modal-foot button', '^确认压缩$'); await settle()
  }
  async function custom() { await menu(); await clickText(ui.pop + ' button', '自定义压缩'); await until(() => evaluate(s => !!document.querySelector(s), ui.custom), 'custom compression dialog') }
  async function recoveryMenu(kind) {
    await expandProjectForTask({ evaluate, click, taskId: 'a', storeKey: '__contextStore' })
    await click('.task-row[aria-label="任务：上下文任务 a"]', 'right')
    await clickText('.pop.ctx:not(.sub) button', kind === 'fork' ? '复制会话继续' : '全新会话')
    await until(() => evaluate(s => !!document.querySelector(s), ui.recover), 'recovery confirmation')
  }
  async function confirmRecovery() { await clickText(ui.recover + ' .modal-foot button', '确认|复制并|切换|继续|全新'); await settle() }
  async function emitError(value = ABUSE_403, taskId = 'a') { wc.send('task:event', { taskId, msg: f.error(value) }); await settle() }
  function push(id, info) { f.contexts[id] = info; wc.send('task:context', { taskId: id, info }) }
  await test('生产 preload 暴露约定 IPC；环形百分比紧邻模型推理强度且真实可点击', async () => {
    await seed()
    assert.deepEqual(await evaluate(() => ['context', 'compact', 'recover'].map(k => typeof window.api.tasks[k])), ['function', 'function', 'function'])
    assert.match(await content(ui.trigger), /62\s*%/)
    const geometry = await evaluate(s => { const e = document.querySelector(s), effort = document.querySelector('.effort-select'); const a = e.getBoundingClientRect(), b = effort.getBoundingClientRect(); return { ring: !!e.querySelector('svg, .context-ring'), withinComposer: !!e.closest('.composer-left'), deltaY: Math.abs(a.y - b.y), width: a.width, height: a.height } }, ui.trigger)
    assert.ok(geometry.ring, 'visible ring, not only a text label'); assert.equal(geometry.withinComposer, true); assert.ok(geometry.deltaY < 15); assert.ok(geometry.width > 20)
    await menu(); await shot('context-ring-menu'); await key('Escape'); noMessage()
  })
  await test('打开任务仅查询已有上下文，不暗中请求 full 分类；详情由用户主动触发', async () => {
    await seed(); await open('b'); await open('a')
    assert.ok(calls('tasks:context').length >= 2); assert.ok(calls('tasks:context').every(c => !c.args[1]))
    f.calls = []; await detail()
    assert.equal(calls('tasks:context').filter(c => c.args[0] === 'a' && c.args[1] === true).length, 1)
    const t = await body(); for (const name of ['系统提示', '工具定义', '对话消息']) assert.ok(t.includes(name), 'category ' + name)
    assert.match(t, /124[,.\s]?000|124\s*[kK]/); assert.match(t, /200[,.\s]?000|200\s*[kK]/); assert.match(t, /17/)
    await shot('context-details'); noMessage()
  })
  await test('自动压缩与阈值来自 ContextInfo，不将任务 B 的关闭状态串给 A', async () => {
    await seed(); await menu(); let t = await content(ui.pop); assert.match(t, /自动/); assert.match(t, /80\s*%/); await key('Escape')
    await open('b'); assert.match(await content(ui.trigger), /21\s*%/); await menu(); t = await content(ui.pop); assert.match(t, /关闭|未开启|未启用/); assert.doesNotMatch(t, /80\s*%/); await key('Escape')
    await open('a'); assert.match(await content(ui.trigger), /62\s*%/); await menu(); assert.match(await content(ui.pop), /80\s*%/); noMessage()
  })
  await test('自动压缩开关为只读实际状态，不伪造可修改的本地配置；阈值预警随推送变化', async () => {
    await seed(); await menu()
    assert.deepEqual(await evaluate(() => { const e = document.querySelector('.context-modal [role="switch"]'); return [e?.getAttribute('aria-checked'), e?.getAttribute('aria-readonly')] }), ['true', 'true'])
    await key('Escape'); push('a', f.info('a', { percent: 80, used: 160000, threshold: 80 })); await settle(); assert.equal(await evaluate(s => document.querySelector(s).classList.contains('near'), ui.trigger), true)
    push('a', f.info('a', { percent: 79, used: 158000, threshold: 80 })); await settle(); assert.equal(await evaluate(s => document.querySelector(s).classList.contains('near'), ui.trigger), false); noMessage()
  })
  await test('主动查询失败显示明确错误并解除忙态，保留已有实测用量，不伪造新详情', async () => {
    await seed(); f.contextError.a = '离线夹具：原生详情查询失败'; await detail(); assert.match(await body(), /原生详情查询失败/)
    assert.equal(await evaluate(() => window.__contextStore.getState().contextBusy.a), false); assert.equal((await state()).context.a.percent, 62); assert.equal((await state()).contextFull.a, undefined); noMessage()
  })
  await test('完整查询没有分类数据时明确说明，不编造默认分类', async () => {
    await seed({ setup: f => { f.contexts.a.categories = [] } }); await detail(); assert.match(await content(ui.pop), /未提供分类数据/); assert.equal(await evaluate(() => document.querySelectorAll('.context-categories').length), 0); noMessage()
  })
  await test('缺失阈值显示未知而非编造默认；estimated 信息明确标注', async () => {
    await seed({ setup: f => { delete f.contexts.a.threshold } }); await menu()
    const t = await content(ui.pop); assert.match(t, /估算|估计/); assert.doesNotMatch(t, /80\s*%|95\s*%/); assert.match(t, /未知|未报告|未提供|未获取/); noMessage()
  })
  await test('无数据和 null 推送不虚构 0% 或模型容量，仍可进入详情/压缩', async () => {
    await seed({ setup: f => { f.contexts.a = null } }); assert.doesNotMatch(await content(ui.trigger), /\d+\s*%/)
    await menu(); let t = await content(ui.pop); assert.match(t, /暂无|未获取|未知|无.*数据/); assert.doesNotMatch(t, /200[,.]?000|200\s*[kK]|0\s*%/)
    await key('Escape'); push('a', f.info('a', { percent: 75, used: 150000 })); await settle(); assert.match(await content(ui.trigger), /75\s*%/)
    push('a', null); await settle(); assert.doesNotMatch(await content(ui.trigger), /75\s*%|0\s*%/); noMessage()
  })
  await test('立即压缩使用 tasks:compact(a, "")，不自动发送消息或新建任务', async () => {
    await seed(); await now(); await until(() => calls('tasks:compact').length, 'compact IPC')
    assert.deepEqual(calls('tasks:compact').map(c => c.args), [['a', '']]); noMessage(); assert.match(await content(ui.trigger), /10\s*%/)
    assert.ok((await state()).timelines.a.some(t => t.kind === 'compact' && t.phase === 'running'), 'accepted IPC is not completed compression'); await shot('compact-accepted')
  })
  await test('自定义压缩先展示确认输入，取消无 IPC，确认只传压缩 focus', async () => {
    await seed(); await custom(); assert.equal(calls('tasks:compact').length, 0)
    await text(ui.custom + ' textarea', ' 保留架构决定和未完成事项 '); await clickText(ui.custom + ' .modal-foot button', '^取消$'); assert.equal(calls('tasks:compact').length, 0)
    await custom(); await text(ui.custom + ' textarea', ' 保留架构决定和未完成事项 '); await clickText(ui.custom + ' .modal-foot button', '确认|压缩')
    await until(() => calls('tasks:compact').length, 'custom compact'); assert.deepEqual(calls('tasks:compact')[0].args, ['a', '保留架构决定和未完成事项']); noMessage()
  })
  await test('自定义压缩未提交草稿切到 B 不串；B 的压缩准确作用于 B', async () => {
    await seed(); await custom(); await text(ui.custom + ' textarea', '只属于 A 的压缩重点'); await key('Escape'); await key('Escape'); await open('b'); await custom()
    assert.equal(await evaluate(s => document.querySelector(s).value, ui.custom + ' textarea'), '')
    await text(ui.custom + ' textarea', '只属于 B 的压缩重点'); await clickText(ui.custom + ' .modal-foot button', '确认|压缩'); await until(() => calls('tasks:compact').length, 'B compact')
    assert.deepEqual(calls('tasks:compact')[0].args, ['b', '只属于 B 的压缩重点']); assert.equal(f.contexts.a.percent, 62); noMessage()
  })
  await test('压缩失败保留会话历史、用量与明确失败卡片，不假显示成功', async () => {
    await seed(); f.compactError = '离线夹具：压缩失败，原会话保留'; await now()
    await until(() => calls('tasks:compact').length, 'failed compact'); await settle()
    assert.equal(f.tasks[0].activeSessionId, 'a-original'); assert.equal(f.contexts.a.percent, 62); assert.match(await body(), /离线夹具：压缩失败/)
    assert.ok((await state()).timelines.a.some(t => t.kind === 'compact' && t.phase === 'error')); assert.ok(!(await state()).timelines.a.some(t => t.kind === 'compact' && t.phase === 'done')); noMessage()
  })
  await test('手动压缩受理不能假完成；原生 compact_boundary 后才完成且保留前后用量', async () => {
    await seed(); f.compactDelay = 600; await now(); await until(() => calls('tasks:compact').length, 'manual compact')
    assert.ok((await state()).timelines.a.some(t => t.kind === 'compact' && t.phase === 'running')); await sleep(450)
    wc.send('task:event', { taskId: 'a', msg: { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 124000 } } }); push('a', f.info('a', { used: 20000, percent: 10, at: Date.now() + 10 })); await settle()
    const cards = (await state()).timelines.a.filter(t => t.kind === 'compact'); assert.equal(cards.length, 1); assert.equal(cards[0].phase, 'done'); assert.equal(cards[0].before, 124000); assert.equal(cards[0].after, 20000); noMessage(); await shot('compact-completed')
  })
  await test('SDK 自动 compact 状态和边界显示自动来源，无手动 IPC/发送', async () => {
    await seed(); wc.send('task:event', { taskId: 'a', msg: { type: 'system', subtype: 'status', status: 'compacting' } }); await settle()
    wc.send('task:event', { taskId: 'a', msg: { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 124000 } } }); await settle()
    assert.ok((await state()).timelines.a.some(t => t.kind === 'compact' && t.phase === 'done' && t.trigger === 'auto')); assert.match(await body(), /自动/); assert.equal(calls('tasks:compact').length, 0); noMessage()
  })
  for (const busy of ['running', 'waiting']) await test(`${busy} 任务禁止压缩和会话恢复，不自动中断`, async () => {
    await seed({ setup: f => { f.tasks[0].state = busy } }); await menu()
    assert.equal(await evaluate(s => [...document.querySelectorAll(s + ' button')].filter(e => /立即压缩|自定义压缩/.test(e.textContent)).every(e => e.disabled), ui.pop), true)
    await key('Escape'); await click('.task-row[aria-label="任务：上下文任务 a"]', 'right')
    const disabled = await evaluate(() => [...document.querySelectorAll('.pop.ctx:not(.sub) button')].filter(e => /复制会话继续|全新会话/.test(e.textContent)).map(e => e.disabled)); assert.deepEqual(disabled, [true, true]); assert.equal(calls('tasks:compact').length, 0); assert.equal(calls('tasks:recover').length, 0); assert.equal(calls('tasks:interrupt').length, 0); noMessage()
  })
  for (const blocked of ['pendingCount', 'permission', 'sessionPending']) await test(`${blocked} 禁止压缩与恢复，不能借新会话绕过待处理事项`, async () => {
    await seed({ setup: f => {
      if (blocked === 'pendingCount') f.tasks[0].pendingCount = 1
      if (blocked === 'sessionPending') f.tasks[0].sessionPending = true
      if (blocked === 'permission') f.perms = [{ requestId: 'pending-fixture', taskId: 'a', toolName: 'Bash', toolUseId: 'pending-tool', input: { command: 'echo safe-offline-fixture' }, canAlwaysAllow: false, createdAt: Date.now() }]
    } }); await menu()
    const compactDisabled = await evaluate(s => [...document.querySelectorAll(s + ' button')].filter(e => /立即压缩|自定义压缩/.test(e.textContent)).map(e => e.disabled), ui.pop); assert.deepEqual(compactDisabled, [true, true])
    await key('Escape'); await click('.task-row[aria-label="任务：上下文任务 a"]', 'right'); assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.pop.ctx button')].filter(e => /复制会话继续|全新会话/.test(e.querySelector('.pop-label')?.textContent)).map(e => e.disabled)), [true, true])
    assert.equal(calls('tasks:compact').length, 0); assert.equal(calls('tasks:recover').length, 0); noMessage()
  })
  await test('迟到 A 请求和 A 推送不污染正在显示 B 的上下文', async () => {
    await seed(); f.contextDelay.a = 500; await evaluate(() => { void window.__contextStore.getState().loadContext('a') }); await open('b')
    push('a', f.info('a', { percent: 77, used: 154000, at: Date.now() })); await sleep(600); assert.match(await content(ui.trigger), /21\s*%/); await menu(); assert.doesNotMatch(await content(ui.pop), /77\s*%|80\s*%/); await key('Escape')
    await open('a'); assert.match(await content(ui.trigger), /77\s*%/); noMessage()
  })
  await test('旧会话的 task:context 推送和迟到响应不覆盖当前 activeSessionId', async () => {
    await seed(); f.contextDelay.a = 500; await evaluate(() => { void window.__contextStore.getState().loadContext('a') }); f.tasks[0].activeSessionId = 'a-fresh-new'; f.tasks[0].sessions.push({ id: 'a-fresh-new', kind: 'fresh', at: Date.now() })
    await evaluate(async () => window.__contextStore.getState().refreshTasks()); push('a', f.info('a', { sessionId: 'a-fresh-new', used: 10000, percent: 5, at: Date.now() }))
    wc.send('task:context', { taskId: 'a', info: f.info('a', { sessionId: 'a-original', used: 198000, percent: 99 }) }); await sleep(600); assert.match(await content(ui.trigger), /5\s*%/); assert.doesNotMatch(await content(ui.trigger), /99\s*%/); noMessage()
  })
  await test('指定反滥用 403 实际错误显示专用卡片、两种 request ID 和完整原文，不自动恢复', async () => {
    await seed(); await emitError(); await clickText(ui.risk + ' button', '^查看详情$'); const t = await content(ui.risk); assert.match(t, /反滥用|风控/); assert.match(t, /11111111-2222-4333-8444-555555555555/); assert.match(t, /2026010100000000000000000000DemoRequest/); assert.match(t, /管理员|供应商/); assert.ok(t.includes(ABUSE_403))
    assert.ok(await evaluate(s => !!document.querySelector(s), ui.risk)); assert.equal(calls('tasks:recover').length, 0); noMessage(); await shot('provider-abuse-403')
  })
  await test('普通 403 保持普通错误，无反滥用卡片或恢复误判', async () => {
    await seed(); await emitError('Failed to authenticate. API Error: 403 Forbidden: invalid API key (request id: ordinary-403)')
    assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.risk), 0); assert.match(await body(), /invalid API key/); assert.equal(calls('tasks:recover').length, 0); noMessage()
  })
  await test('用户真实粘贴指定 403 并主动发送只产生用户消息，绝不误判反滥用', async () => {
    await seed(); await text('textarea[aria-label="任务消息"]', ABUSE_403, true); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.risk), 0); noMessage()
    await click('.composer .send'); await until(() => calls('tasks:send').length, 'explicit user send'); assert.equal(calls('tasks:send').length, 1); assert.equal(calls('tasks:send')[0].args[1], ABUSE_403); assert.equal(calls('tasks:recover').length, 0); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.risk), 0)
  })
  await test('历史用户粘贴与助手引用反滥用文本均不误判', async () => {
    await seed({ setup: f => { f.histories.a = [f.user(ABUSE_403), f.assistant('下面是用户贴出的错误日志：\n' + ABUSE_403)] } }); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.risk), 0); assert.match(await body(), /您的请求疑似不合理/); assert.equal(calls('tasks:recover').length, 0); noMessage()
  })
  await test('历史真实 result 错误恢复为反滥用卡片，不依赖仅实时推送', async () => {
    await seed({ setup: f => { f.histories.a.push({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [ABUSE_403], uuid: 'historical-provider-error' }) } }); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.risk), 1)
    await clickText(ui.risk + ' button', '^查看详情$'); assert.ok((await content(ui.risk)).includes(ABUSE_403)); noMessage()
  })
  await test('同次反滥用错误 notice/result 不重复卡片', async () => {
    await seed(); await emitError(); wc.send('task:event', { taskId: 'a', msg: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [ABUSE_403], duration_ms: 100, num_turns: 1 } }); await settle()
    assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.risk), 1); noMessage()
  })
  await test('错误卡片复制两种请求编号到真实剪贴板；复制会话继续仍先确认', async () => {
    await seed(); await emitError(); await clickText(ui.risk + ' button', '复制请求编号'); assert.equal(await clipboard.readText(), '11111111-2222-4333-8444-555555555555\n2026010100000000000000000000DemoRequest')
    await clickText(ui.risk + ' button', '复制会话继续'); assert.equal(calls('tasks:recover').length, 0); await until(() => evaluate(s => !!document.querySelector(s), ui.recover), 'card recovery confirmation'); assert.match(await content(ui.recover), /不会.*发送|不.*重发|没有.*重发/)
    await clickText(ui.recover + ' .modal-foot button', '^取消$'); assert.equal(calls('tasks:recover').length, 0); assert.equal(f.tasks[0].activeSessionId, 'a-original'); noMessage()
  })
  for (const kind of ['fork', 'fresh']) await test(`右键会话管理 ${kind} 需确认、取消不生效，确认携带 expectedSessionId 且不自动发消息`, async () => {
    await seed(); await text('textarea[aria-label="任务消息"]', '尚未发送的 A 草稿'); await recoveryMenu(kind); assert.equal(calls('tasks:recover').length, 0); assert.equal(f.tasks[0].activeSessionId, 'a-original')
    await clickText(ui.recover + ' .modal-foot button', '^取消$'); assert.equal(calls('tasks:recover').length, 0); noMessage()
    await recoveryMenu(kind); await confirmRecovery(); await until(() => calls('tasks:recover').length, 'recover IPC'); assert.deepEqual(calls('tasks:recover')[0].args, ['a', kind, 'a-original']); await settle()
    assert.equal(f.tasks[0].activeSessionId, 'a-' + kind + '-1'); assert.equal(f.tasks[0].sessionPending, true); assert.equal(f.tasks[1].activeSessionId, 'b-original'); assert.match(await body(), /A 原始用户历史/); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.session), 1)
    assert.equal(await evaluate(() => document.querySelector('textarea[aria-label="任务消息"]').value), '', 'new session must not inherit unsent original-session draft'); noMessage(); await shot('right-menu-' + kind)
  })
  await test('恢复失败保留原会话与确认窗口，错误明确且没有伪造分隔消息', async () => {
    await seed(); f.recoverError = '离线夹具：复制会话被拒绝'; await recoveryMenu('fork'); await confirmRecovery(); await until(() => calls('tasks:recover').length, 'rejected recover'); await settle()
    assert.equal(f.tasks[0].activeSessionId, 'a-original'); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.session), 0); assert.match(await body(), /复制会话被拒绝/); assert.ok(await evaluate(s => !!document.querySelector(s), ui.recover)); noMessage()
  })
  await test('确认后端已变更会话时不误恢复新会话、不自动重发', async () => {
    await seed(); await recoveryMenu('fresh'); f.tasks[0].activeSessionId = 'a-fork-concurrent'; f.tasks[0].sessions.push({ id: 'a-fork-concurrent', kind: 'fork', at: Date.now() }); await confirmRecovery(); await settle()
    assert.equal(calls('tasks:recover').length, 0, 'refresh guard must stop stale expected session before recover IPC'); assert.equal(f.tasks[0].activeSessionId, 'a-fork-concurrent'); assert.match(await body(), /会话.*改变|会话.*变化/); noMessage()
  })
  await test('恢复 A 期间切 B 不串会话、历史、草稿与上下文；返回 A 看到新分隔线', async () => {
    await seed(); await recoveryMenu('fresh'); f.recoverDelay = 900; await confirmRecovery(); await until(() => calls('tasks:recover').length, 'delayed recover'); await evaluate(() => { void window.__contextStore.getState().openTask('b') }); await sleep(1000)
    assert.equal((await state()).activeId, 'b'); assert.equal(f.tasks[1].activeSessionId, 'b-original'); assert.match(await content(ui.trigger), /21\s*%/); assert.doesNotMatch(await body(), /A 原始用户历史/); assert.match(await body(), /B 历史/); await open('a'); assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.session), 1); noMessage()
  })
  await test('合并 history 按 fork/fresh 分隔保留原历史；会话菜单查看历史不恢复、不发消息', async () => {
    await seed({ setup: f => { f.tasks[0].activeSessionId = 'a-fresh-2'; f.tasks[0].sessions.push({ id: 'a-fork-1', kind: 'fork', at: 1734000001000 }, { id: 'a-fresh-2', kind: 'fresh', at: 1734000002000 }); f.contexts.a = null; f.histories.a.push({ type: 'desk_session', kind: 'fork', at: 1734000001000, sessionId: 'a-fork-1' }, f.user('复制会话的后续用户历史', 'fork-user'), { type: 'desk_session', kind: 'fresh', at: 1734000002000, sessionId: 'a-fresh-2' }, f.assistant('全新会话后的助手历史', 'fresh-ai')) } })
    assert.equal(await evaluate(s => document.querySelectorAll(s).length, ui.session), 2); let t = await body(); for (const v of ['A 原始用户历史', '复制会话的后续用户历史', '全新会话后的助手历史']) assert.ok(t.includes(v)); assert.match(t, /复制会话|全新会话/)
    await click('.task-row[aria-label="任务：上下文任务 a"]', 'right'); await clickText('.pop.ctx:not(.sub) button', '查看.*历史|历史会话')
    assert.equal(calls('tasks:recover').length, 0); assert.equal(f.tasks[0].activeSessionId, 'a-fresh-2'); noMessage(); await shot('merged-session-history')
  })
  await test('终端续接按钮和右键复制命令使用 activeSessionId 而非逻辑 taskId', async () => {
    await seed({ setup: f => { f.tasks[0].activeSessionId = 'a-fork-active'; f.tasks[0].sessions.push({ id: 'a-fork-active', kind: 'fork', at: Date.now() }); f.contexts.a.sessionId = 'a-fork-active' } }); await click('.task-terminal')
    assert.equal(calls('env:openTerminal').length, 1); assert.ok(JSON.stringify(calls('env:openTerminal')[0].args).includes('a-fork-active'))
    await click('.task-row[aria-label="任务：上下文任务 a"]', 'right'); await clickText('.pop.ctx button', '^复制终端恢复命令$'); assert.match(await clipboard.readText(), /--resume\s+a-fork-active/); noMessage()
  })
  for (const platform of ['win32', 'darwin']) for (const zoom of [1, 1.25]) await test(`${platform} 980x620 ${zoom * 100}% 右面板打开时上下文环/菜单可点击且不裁切`, async () => {
    await seed({ platform }); wc.setZoomFactor(zoom); win.setSize(980, 620); await evaluate(() => window.__contextStore.setState({ rightOpen: true, rightTab: 'plan' })); await settle(); await menu()
    const geometry = await evaluate(selectors => ({ width: innerWidth, height: innerHeight, controls: selectors.map(s => { const e = document.querySelector(s); if (!e) throw Error('Missing ' + s); const r = e.getBoundingClientRect(); return { selector: s, left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }) }), [ui.trigger, ui.pop, '.composer .send'])
    for (const r of geometry.controls) assert.ok(r.left >= -1 && r.top >= -1 && r.right <= geometry.width + 1 && r.bottom <= geometry.height + 1 && r.width > 0 && r.height > 0, JSON.stringify(r))
    await shot(platform + '-minimum-' + zoom); await key('Escape'); noMessage()
  })
  await test('所有界面操作经过真实产品组件/预加载，无 React 或 renderer 异常', async () => { assert.deepEqual(n.errors, []); assert.ok(n.inputs.filter(i => i.trusted).length > 50) })
  fs.writeFileSync(path.join(reports, 'ipc-calls.json'), JSON.stringify(ipcAudits, null, 2) + '\n')
  return n.finish({ caveat: 'Linux Electron host; win32/darwin checks are real product CSS branches, not native window chrome. Provider/SDK execution and filesystem session mutation are simulated, not an external backend integration test.' })
}
module.exports = { runSuite }
