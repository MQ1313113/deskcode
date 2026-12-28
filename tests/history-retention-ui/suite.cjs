const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { native } = require('./native.cjs')
const clone = value => JSON.parse(JSON.stringify(value))
const user = (uuid, text, id = 'a') => ({ type: 'user', uuid, session_id: id, message: { role: 'user', content: text } })
const assistant = (uuid, text, id = 'a') => ({ type: 'assistant', uuid, session_id: id, message: { id: 'msg-' + uuid, role: 'assistant', content: [{ type: 'text', text }] } })
const base = () => [user('u-original', 'A 旧用户原文：讨论长任务历史，不能丢失。'), assistant('ai-original', 'A 旧助手原文：完整保留这段唯一内容。')]
const bRows = () => [user('b-user', 'B 专属用户内容，不能出现在 A。', 'b'), assistant('b-ai', 'B 专属助手内容，历史独立。', 'b')]
const RETRY = '.task-view [role="alert"] button'
async function runSuite(win, reports, { fixture: f, events }) {
  const n = native(win, reports)
  const { wc, evaluate, until, settle, reload, click, shot } = n
  const snapshots = [], audits = []
  const calls = channel => f.calls.filter(c => c.channel === channel)
  const test = (name, fn) => n.test(name, async () => {
    try { await fn() }
    finally { audits.push({ name, calls: clone(f.calls) }); f.clear(); await settle() }
  })
  async function observe() {
    return evaluate(() => {
      const s = window.__taskStateStore.getState(), id = s.activeId
      const alert = document.querySelector('.task-view [role="alert"]'), retry = alert?.querySelector('button')
      return { activeId: id, view: s.view, loading: !!s.loadingHistory[id] || !!s.historyPaging[id]?.loading, loadingHistory: s.loadingHistory, historyPaging: s.historyPaging, issues: s.historyIssue, tasks: s.tasks.map(t => ({ id: t.id, state: t.state, pendingCount: t.pendingCount })), items: s.timelines[id] || [], timelines: s.timelines, domText: document.querySelector('.task-view .scroller')?.innerText || '', timelineNodes: [...document.querySelectorAll('.task-view .timeline > [data-tid]')].map(el => ({ id: el.getAttribute('data-tid'), text: el.innerText })), alert: alert && { text: alert.innerText, classes: [...alert.classList] }, retry: retry ? { text: retry.innerText, disabled: retry.disabled } : null, loadingText: document.querySelector('.loading-hist')?.textContent || '', empty: !!document.querySelector('.task-view .panel-empty') }
    })
  }
  async function snapshot(tag) {
    const s = await observe(); snapshots.push({ tag, at: Date.now(), ...s })
    fs.writeFileSync(path.join(reports, 'state-snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
    return s
  }
  async function seed(options = {}) {
    wc.setZoomFactor(1); win.setSize(1280, 800)
    f.reset({ histories: { a: base(), b: bRows() }, ...options }); await reload()
    await evaluate(async () => { await window.__taskStateStore.getState().openTask('a') })
    await until(() => evaluate(() => document.querySelector('.task-view .timeline') && window.__taskStateStore.getState().historyPaging.a?.ready && !window.__taskStateStore.getState().historyPaging.a.loading), '原始TaskView真实单页历史加载完成')
    const head = '.group-head[aria-label="项目：trusted-offline-project"]'
    if (await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded') === 'false', head)) await click(head)
    await until(() => evaluate(() => !!document.querySelector('.task-row[aria-label="任务：离线历史任务 b"]')), '真实侧栏任务可点击')
    await settle()
    assert.equal(await evaluate(() => window.__taskStateStore.getState().trustPrompt), null)
    assert.equal(await evaluate(() => Object.isFrozen(window.api)), true, '真实冻结contextBridge API未替换')
    f.calls = []
  }
  async function beginHistory(id = 'a') {
    const gate = f.holdHistory(id)
    await evaluate(id => {
      window.__historyUIRequests ||= {}; window.__historyUIRequests[id] = { done: false }
      void window.__taskStateStore.getState().reloadHistory(id).then(() => { window.__historyUIRequests[id].done = true }, e => { window.__historyUIRequests[id] = { done: true, error: String(e) } })
    }, id)
    await until(() => gate.entered, '真实preload tasks:history进入controlled promise：' + id)
    await until(() => evaluate(id => !!window.__taskStateStore.getState().loadingHistory[id], id), '生产loading置true：' + id)
    return gate
  }
  async function finishHistory(id = 'a') {
    await until(() => evaluate(id => window.__historyUIRequests[id].done && !window.__taskStateStore.getState().loadingHistory[id], id), '生产reloadHistory完成：' + id)
    assert.equal(await evaluate(id => window.__historyUIRequests[id].error, id), undefined)
    await settle()
  }
  function assertOriginal(s) {
    for (const row of base()) {
      const content = row.type === 'user' ? row.message.content : row.message.content[0].text
      assert.equal(s.items.filter(x => x.text === content).length, 1, 'store旧原文完整且唯一')
      assert.ok(s.timelineNodes.some(x => x.text.includes(content)), '真实TimelineList旧原文仍挂载')
    }
  }
  async function rejected() {
    await seed(); await beginHistory(); f.rejectHistory('a', '离线夹具读取失败（非网络）'); await finishHistory()
  }
  await test('历史 reject：旧原文保留，中文错误与可用重试按钮可见，不显示空态', async () => {
    await seed(); const old = (await observe()).items
    await beginHistory(); const during = await snapshot('reject-loading')
    assertOriginal(during); assert.match(during.loadingText, /正在载入历史记录/)
    f.rejectHistory('a', '离线夹具读取失败（非网络）'); await finishHistory()
    const s = await snapshot('history-reject')
    assert.deepEqual(s.items, old); assertOriginal(s)
    assert.equal(s.issues.a.level, 'error'); assert.ok(s.alert.classes.includes('error'))
    assert.match(s.alert.text, /历史记录加载失败.*离线夹具读取失败/)
    assert.match(s.alert.text, /已有内容已保留，请重试加载/)
    assert.deepEqual(s.retry, { text: '重试加载历史', disabled: false }); assert.equal(s.empty, false)
    assert.equal(calls('tasks:history').length, 1); await shot('01-history-reject')
  })
  await test('可信原生点击重试：经原始preload重新请求，成功恢复更早内容且清除错误', async () => {
    await rejected()
    const early = [user('early-user', 'A 更早用户历史：本次重试恢复。'), assistant('early-ai', 'A 更早助手历史：早于当前内存。')]
    const gate = f.holdHistory('a', 'tasks:historyPage'), before = calls('tasks:historyPage').length, fullBefore = calls('tasks:history').length
    await click(RETRY); await until(() => gate.entered, '可信重试点击触发真实historyPage IPC')
    assert.equal(calls('tasks:historyPage').length, before + 1)
    assert.equal(calls('tasks:history').length, fullBefore, '分页重试不冒充完整 reloadHistory')
    assert.deepEqual(calls('tasks:historyPage').at(-1).args, ['a', { refresh: true }])
    const loading = await snapshot('native-retry-loading'); assert.equal(loading.loading, true); assertOriginal(loading)
    f.releaseHistory('a', [...early, ...base()])
    await until(() => evaluate(() => !window.__taskStateStore.getState().historyPaging.a?.loading && !window.__taskStateStore.getState().historyIssue.a), '分页重试成功清除issue')
    await settle(); const s = await snapshot('native-retry-restored'); assertOriginal(s)
    assert.equal(s.items.filter(x => ['user', 'text'].includes(x.kind)).length, 4)
    assert.ok(s.timelineNodes[0].text.includes('A 更早用户历史'))
    assert.ok(s.timelineNodes[1].text.includes('A 更早助手历史'))
    assert.equal(s.alert, null); assert.equal(s.retry, null); assert.equal(s.empty, false)
    assert.ok(n.inputs.some(i => i.selector === RETRY && i.type === 'click' && i.trusted && i.matched)); await shot('02-native-retry-restored')
  })
  await test('history warning 与截断回包：中文部分恢复警告可见，旧用户和助手原文不丢', async () => {
    await seed(); await beginHistory()
    f.releaseHistory('a', [{ type: 'deskcode_history_warning', message: '磁盘历史部分损坏，只恢复了可读记录。' }, ...base().slice(-1)])
    await finishHistory(); const s = await snapshot('history-warning-preserved')
    assertOriginal(s); assert.equal(s.issues.a.level, 'warn'); assert.ok(s.alert.classes.includes('warn'))
    assert.match(s.alert.text, /磁盘历史部分损坏，只恢复了可读记录/)
    assert.match(s.alert.text, /不完整或消息数量回退.*已保留内存中的历史/)
    assert.deepEqual(s.retry, { text: '重试加载历史', disabled: false }); assert.equal(s.empty, false)
    assert.ok(s.items.some(x => x.kind === 'notice' && x.level === 'warn' && /磁盘历史部分损坏/.test(x.text)))
    assert.equal(s.tasks.find(t => t.id === 'a').state, 'idle'); await shot('03-warning-preserves-original')
  })
  await test('可信侧栏切任务：A迟到失败和后台实时消息不串B；B加载不改变A issue', async () => {
    await seed(); await beginHistory('a')
    const bgate = f.holdHistory('b', 'tasks:historyPage')
    await click('.task-row[aria-label="任务：离线历史任务 b"]'); await until(() => bgate.entered, 'B点击触发独立history')
    await until(() => evaluate(() => window.__taskStateStore.getState().activeId === 'b'), 'B已激活')
    f.rejectHistory('a', '仅A的迟到错误'); await finishHistory('a')
    let s = await snapshot('switch-b-while-loading')
    assert.equal(s.activeId, 'b'); assert.equal(s.loading, true); assert.equal(s.loadingHistory.a, false)
    assert.match(s.issues.a.message, /仅A的迟到错误/); assert.equal(s.issues.b, undefined)
    assert.equal(s.alert, null); assert.doesNotMatch(s.domText, /A 旧|仅A的迟到错误/)
    f.releaseHistory('b', bRows())
    await until(() => evaluate(() => !window.__taskStateStore.getState().historyPaging.b?.loading), 'B分页历史加载完成')
    f.emitEvent('a', assistant('a-background', 'A 后台实时回复，也不能串入 B。'))
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.text === 'A 后台实时回复，也不能串入 B。')), 'A后台实时消息进入独立timeline')
    s = await snapshot('switch-b-isolated')
    assert.equal(s.activeId, 'b'); assert.match(s.domText, /B 专属用户内容/); assert.match(s.domText, /B 专属助手内容/)
    assert.doesNotMatch(s.domText, /A 旧|A 后台|仅A的迟到错误/); assert.equal(s.alert, null)
    assert.deepEqual(s.items.filter(x => ['user', 'text'].includes(x.kind)).map(x => x.text), bRows().map(x => x.type === 'user' ? x.message.content : x.message.content[0].text))
    await shot('04-switch-b-isolated')
    const again = f.holdHistory('a', 'tasks:historyPage')
    await click('.task-row[aria-label="任务：离线历史任务 a"]'); await until(() => again.entered, '失败后重开A自动重试')
    f.releaseHistory('a', [...base(), assistant('a-background', 'A 后台实时回复，也不能串入 B。')])
    await until(() => evaluate(() => !window.__taskStateStore.getState().historyPaging.a?.loading), 'A重开分页恢复完成')
    s = await snapshot('switch-back-a'); assertOriginal(s); assert.match(s.domText, /A 后台实时回复/)
    assert.doesNotMatch(s.domText, /B 专属/); assert.equal(s.alert, null); assert.equal(s.timelines.b.length, 2)
  })
  await test('运行中loading保留真实Timeline：实时delta前中后不重复，回退后继续增量且完整回包去重', async () => {
    await seed(); f.emitState('a', 'running')
    const stream = event => f.emitEvent('a', { type: 'stream_event', session_id: 'a', event })
    const delta = text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
    stream({ type: 'message_start', message: { id: 'streaming-ui' } })
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); delta('前')
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'streaming-ui' && x.text === '前')), '首个真实流式delta已发布')
    await beginHistory(); delta('中')
    f.emitEvent('a', assistant('live-overlap', 'A 加载期间完整事件：与回包重叠时仅一条。'))
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'streaming-ui' && x.text === '前中')), 'loading期间delta实时可见')
    let s = await snapshot('running-loading-live-delta')
    assertOriginal(s); assert.equal(s.loading, true); assert.match(s.loadingText, /正在载入历史记录/)
    assert.ok(s.timelineNodes.some(x => x.text === '前中')); assert.equal(s.tasks.find(t => t.id === 'a').state, 'running')
    await shot('05-running-loading-live-delta')
    f.releaseHistory('a', base().slice(0, 1)); await finishHistory(); delta('后')
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'streaming-ui' && x.text === '前中后')), '截断回包后原始builder继续处理delta')
    s = await snapshot('running-delta-after-fallback'); assertOriginal(s)
    assert.equal(s.items.filter(x => x.msgId === 'streaming-ui').length, 1)
    assert.equal(s.items.find(x => x.msgId === 'streaming-ui').text, '前中后')
    assert.equal(s.timelineNodes.filter(x => x.text === '前中后').length, 1)
    assert.equal(s.items.filter(x => x.text === 'A 加载期间完整事件：与回包重叠时仅一条。').length, 1)
    assert.equal(s.issues.a.level, 'warn'); assert.equal(s.tasks.find(t => t.id === 'a').state, 'running')
    // 第二轮用完整历史 + 同UUID实时完整事件，检查成功路径不重复回放。
    await beginHistory()
    const next = assistant('live-new', 'A 第二轮加载期间的新实时内容。')
    f.emitEvent('a', next)
    const fullStream = { type: 'assistant', uuid: 'stream-final', session_id: 'a', message: { id: 'streaming-ui', role: 'assistant', content: [{ type: 'text', text: '前中后' }] } }
    f.releaseHistory('a', [...base(), fullStream, assistant('live-overlap', 'A 加载期间完整事件：与回包重叠时仅一条。'), next])
    await finishHistory(); s = await snapshot('running-complete-history-deduped')
    assertOriginal(s); assert.equal(s.issues.a, undefined); assert.equal(s.alert, null)
    for (const value of ['前中后', 'A 加载期间完整事件：与回包重叠时仅一条。', 'A 第二轮加载期间的新实时内容。']) {
      assert.equal(s.items.filter(x => x.text === value).length, 1, '完整历史与实时回放唯一：' + value)
      assert.equal(s.timelineNodes.filter(x => x.text === value).length, 1, '真实DOM唯一：' + value)
    }
    assert.equal(s.tasks.find(t => t.id === 'a').state, 'running'); await shot('05-running-deduped')
  })
  await test('离线安全及证据：零生产main/SDK模块、零网络或子进程尝试，所有原生点击可信', async () => {
    assert.deepEqual(events.filter(e => e.kind === 'forbidden-operation'), [])
    assert.deepEqual(n.errors, [])
    assert.ok(n.inputs.length >= 4, '实际点击重试及侧栏')
    assert.ok(n.inputs.every(i => i.type === 'click' && i.trusted && i.matched), '所有输入均为命中目标的可信Chromium click')
    assert.ok(n.inputs.some(i => i.selector === RETRY))
    assert.ok(n.inputs.some(i => /任务 b/.test(i.selector)))
    const loaded = Object.keys(require.cache)
    const forbiddenModules = loaded.filter(p => /[\\/]src[\\/]main[\\/]|[\\/]out[\\/]main[\\/]|[\\/]node_modules[\\/]@anthropic-ai[\\/]/.test(p))
    fs.writeFileSync(path.join(reports, 'module-audit.json'), JSON.stringify({ forbiddenModules, loadedModules: loaded }, null, 2) + '\n')
    assert.deepEqual(forbiddenModules, [])
    assert.equal(calls('tasks:send').length, 0, '没有执行发送或模型调用fixture')
  })
  fs.writeFileSync(path.join(reports, 'ipc-audit-by-test.json'), JSON.stringify(audits, null, 2) + '\n')
  return n.finish({ version: process.env.DC_STATE_UI_VERSION, scope: '真实生产renderer/CSS/store/preload；独立离线Electron封套，受控history promise及task:event/state事件，不导入生产main/engine/SDK，不调用网络。', caveat: '仅验收renderer/store/preload的历史保留、重试、隔离与增量回放。非磁盘存档、SDK、后端恢复或完整端到端测试；Linux Chromium sandbox仅按显式环境变量关闭，未安装依赖。' })
}
module.exports = { runSuite }
