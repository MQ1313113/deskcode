const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { native } = require('./native.cjs')
const { historyRows, user, assistant } = require('./ipc-fixture.cjs')
const clone = x => JSON.parse(JSON.stringify(x))
// Final shared/store/TaskView/MessageNavigator reviewed on 2026-12-28.
// Directory DOM is virtualized to 64; reloadHistory remains the legacy snapshot API.
const ADAPTER_STATUS = 'final-source-reviewed'
const CASE_NAMES = [
  '120轮首次仅载入近30轮，目录保留全历史轻量摘要',
  '真实原生上滚触发旧页，追加前后可见消息身份及偏移保持',
  '原生切B再A保留已加载缓存且默认到底，不重复首次请求',
  '原生点击我的消息未加载早期目标，实际请求目标页并精确定位',
  '原生全历史搜索命中旧消息，真实jump先加载目标页再定位',
  '运行中旧页挂起收到delta和完整event，完成后内容完整唯一',
  '旧页读取失败保留当前原文，原生重试恢复且清除错误',
  'A分页迟到成功或失败不污染已激活B',
  '长文本近页DOM规模及原文完整性实测，不外推用户Mac性能',
  '刷新拒绝与原生重试保留旧原文并恢复更早内容',
  '部分恢复警告不吞原文，截断刷新保留内存并可重试',
  '刷新期间流式前中后与完整事件去重功能回归',
  '冷开默认到底，延迟图片解码持续跟随；用户小幅上翻后不抢位',
  '代码与diff重内容完整原文可达，屏外不集中格式化且长diff不自动计算',
  '61轮本地输入与历史近页合并后，原生切走切回最近回复和执行统计不减少',
  '工具详情展开状态跨原生切换和完整历史重载保留，完整读取仍仅挂载最近30轮',
  '离线安全、冻结preload与可信原生交互审计'
]
const SCROLL = '.task-view .scroller', RETRY = '.task-view [role="alert"] button'
const taskSelector = id => `.task-row[aria-label="任务：离线分页任务 ${id}"]`
const messageSelector = id => `.task-view .msg-user[data-tid="${id}"]`
async function runSuite(win, reports, { fixture: f, events }) {
  assert.equal(ADAPTER_STATUS, 'final-source-reviewed', '测试骨架尚待父通知后复核最终源码；禁止提前判为生产问题')
  const n = native(win, reports), { evaluate, until, settle, reload, click, wheel, shot } = n
  const snapshots = [], audits = [], metrics = []
  const pageCalls = id => f.calls.filter(c => c.channel === 'tasks:historyPage' && (!id || c.args[0] === id))
  const test = (index, fn) => n.test(CASE_NAMES[index], async () => { try { await fn() } finally { audits.push({ name: CASE_NAMES[index], calls: clone(f.calls) }); f.clear(); await settle() } })
  async function observe() {
    return evaluate(() => {
      const s = window.__taskStateStore.getState(), id = s.activeId, root = document.querySelector('.task-view .scroller'), box = root?.getBoundingClientRect()
      const nodes = [...document.querySelectorAll('.task-view .timeline > [data-tid]')].map(el => ({ id: el.dataset.tid, text: el.innerText, top: el.getBoundingClientRect().top - (box?.top || 0), bottom: el.getBoundingClientRect().bottom - (box?.top || 0) }))
      const alert = document.querySelector('.task-view [role="alert"]'), retry = alert?.querySelector('button')
      return { activeId: id, items: s.timelines[id] || [], timelines: s.timelines, loading: !!s.loadingHistory[id] || !!s.historyPaging[id]?.loading, paging: s.historyPaging[id], directory: s.historyPaging[id]?.users || [], issues: s.historyIssue, tasks: s.tasks.map(t => ({ id: t.id, state: t.state })), domText: root?.innerText, top: root?.scrollTop, height: root?.scrollHeight, client: root?.clientHeight, nodes, visible: nodes.filter(x => x.bottom > 0 && x.top < (root?.clientHeight || 0)), users: [...document.querySelectorAll('.message-nav-item')].map(el => ({ id: el.dataset.messageId, text: el.textContent })), trigger: document.querySelector('.message-nav-trigger')?.getAttribute('aria-label'), alert: alert?.innerText || null, retry: retry ? { text: retry.innerText, disabled: retry.disabled } : null, empty: !!document.querySelector('.task-view .panel-empty'), domElements: root?.querySelectorAll('*').length }
    })
  }
  async function snapshot(tag) { const s = await observe(); snapshots.push({ tag, at: Date.now(), ...s }); fs.writeFileSync(path.join(reports, 'state-snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n'); return s }
  async function seed(options = {}) {
    n.wc.setZoomFactor(1); win.setSize(1280, 800); f.reset(options); await reload()
    await evaluate(async () => { await window.__taskStateStore.getState().openTask('a') })
    await until(() => evaluate(() => document.querySelector('.task-view .timeline') && !window.__taskStateStore.getState().loadingHistory.a && !window.__taskStateStore.getState().historyPaging.a?.loading), 'A真实初页完成')
    const head = '.group-head[aria-label="项目：trusted-offline-project"]'
    if (await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded') === 'false', head)) await click(head)
    await until(() => evaluate(s => !!document.querySelector(s), taskSelector('b')), '真实侧栏可点击'); await settle()
  }
  async function beginOlder() {
    const gate = f.holdPage('a', { before: true })
    for (let i = 0; i < 100 && !gate.entered; i++) await wheel(SCROLL, 450, { allowBoundary: true })
    await until(() => gate.entered, '原生上滚触发真实旧页IPC'); return gate
  }
  async function finishOlder(gate, override) {
    const id = gate.id, target = (override || gate.snapshot).messages.find(m => m.type === 'user')?.uuid
    f.releasePage(gate, override)
    if (target) await until(() => evaluate((id, target) => window.__taskStateStore.getState().timelines[id]?.some(x => x.id === target), id, target), '生产store合入旧页')
    await settle()
  }
  async function beginRefresh(legacy = false) {
    const gate = legacy ? f.holdHistory('a') : f.holdPage('a', { refresh: true })
    await evaluate(legacy => { window.__paginationRefreshDone = false; const s = window.__taskStateStore.getState(); void (legacy ? s.reloadHistory('a') : s.loadHistoryPage('a', { refresh: true })).finally(() => { window.__paginationRefreshDone = true }) }, legacy)
    await until(() => gate.entered, legacy ? '真实reloadHistory进入兼容全快照' : '真实loadHistoryPage进入refresh页'); return gate
  }
  async function endRefresh() { await until(() => evaluate(() => window.__paginationRefreshDone && !window.__taskStateStore.getState().loadingHistory.a && !window.__taskStateStore.getState().historyPaging.a?.loading), '真实刷新完成'); await settle() }
  function originalStill(s, previous) { for (const item of previous.filter(x => ['user', 'text'].includes(x.kind))) assert.equal(s.items.filter(x => x.text === item.text).length, 1, '原文完整且唯一：' + item.id) }
  async function targetVisible(id, tolerance = 60) {
    await until(() => evaluate(id => { const el = document.querySelector(`.task-view [data-tid="${CSS.escape(id)}"]`), root = document.querySelector('.task-view .scroller'); if (!el || !root) return false; const r = el.getBoundingClientRect(), s = root.getBoundingClientRect(); return r.bottom > s.top && r.top < s.bottom }, id), '目标真实进入可见区域')
    const s = await snapshot('target-visible-' + id), node = s.nodes.find(x => x.id === id)
    assert.ok(node, '精准消息身份已挂载'); assert.ok(node.bottom > 0 && node.top < s.client)
    if (tolerance !== null) assert.ok(Math.abs(node.top - 24) <= tolerance, '目标按身份对齐顶部而非仅存在于DOM：' + node.top)
    return s
  }
  await test(0, async () => {
    await seed(); const s = await snapshot('initial-near-page'), calls = pageCalls('a')
    assert.equal(calls.length, 1); assert.ok(!calls[0].args[1]?.before && !calls[0].args[1]?.target)
    assert.equal(s.items.filter(x => x.kind === 'user').length, 30); assert.equal(s.directory.length, 120)
    assert.ok(s.users.length > 0 && s.users.length <= 64, '真实目录DOM最多64行，非全量挂载')
    assert.ok(s.directory.every(x => typeof x.images === 'number' && typeof x.files === 'number' && x.text.length <= 240 && !('content' in x)), '全历史目录仅轻量摘要')
    assert.ok(s.items.some(x => x.id === 'a-u-091')); assert.ok(!s.items.some(x => x.id === 'a-u-001'))
    assert.match(s.trigger, /120/); assert.equal(s.nodes.filter(x => x.id === 'a-u-001').length, 0)
    assert.equal(f.calls.filter(c => c.channel === 'tasks:history').length, 0, '分页初次不走全量兼容通道')
    assert.ok(s.height - s.client - s.top <= 3, '冷开最近正文加载后默认在底部')
    await shot('01-initial-near-page')
    await seed({ a: { source: 'terminal' } }); const terminal = await snapshot('terminal-initial-near-page')
    assert.equal(terminal.items.filter(x => x.kind === 'user').length, 30); assert.equal(terminal.directory.length, 120)
    assert.equal(pageCalls('a').length, 1); assert.equal(f.calls.filter(c => c.channel === 'tasks:history').length, 0)
  })
  await test(1, async () => {
    await seed(); const gate = await beginOlder(), before = await snapshot('older-pending-anchor'), anchor = before.visible.find(x => x.id)
    assert.ok(anchor, '旧页未释放时记录真实可见锚点'); await finishOlder(gate)
    const after = await snapshot('older-loaded-anchor'), same = after.nodes.find(x => x.id === anchor.id)
    assert.ok(same); assert.ok(Math.abs(same.top - anchor.top) <= 3, '追加旧页前后可见锚点偏移≤3px')
    assert.ok(after.visible.some(x => x.id === anchor.id)); assert.equal(after.items.filter(x => x.kind === 'user').length, 60)
    assert.equal(pageCalls('a').filter(c => c.args[1]?.before).length, 1); await shot('02-native-wheel-older-anchor')
  })
  await test(2, async () => {
    await seed(); await finishOlder(await beginOlder()); await wheel(SCROLL, -250)
    const before = await snapshot('cached-reading-a'), count = pageCalls('a').length
    await click(taskSelector('b')); await until(() => evaluate(() => window.__taskStateStore.getState().activeId === 'b' && !window.__taskStateStore.getState().loadingHistory.b), 'B完成')
    await click(taskSelector('a')); await settle(); const after = await snapshot('cached-reading-return-a')
    assert.equal(pageCalls('a').length, count); assert.deepEqual(after.items, before.items)
    // 产品策略已由“恢复历史阅读位置”明确改为“普通进入/切回默认最新”；
    // before/after原证据继续写入state-snapshots，不削弱缓存、原文或IPC断言。
    assert.ok(after.height - after.client - after.top <= 3, '普通A-B-A回到最新而非旧阅读位置')
    assert.ok(before.height - before.client - before.top > 100, '切走之前确实处于历史阅读位置')
    assert.equal(after.nodes.filter(x => x.id.startsWith('a-u-')).length, 30, '切回只挂载最新30轮，不能跨不同高度窗口比较scrollTop')
    assert.ok(after.visible.some(x => x.id === 'a-ai-120:0'), '切回最新回复真实可见')
    await shot('03-cached-a-default-bottom')
  })
  await test(3, async () => {
    await seed(); const gate = f.holdPage('a', { target: true }), before = pageCalls('a').length
    await click('.message-nav-trigger'); await n.key('Home'); await click('.message-nav-item[data-message-id="a-u-005"]')
    await until(() => gate.entered, '原生目录点击触发未加载目标页'); assert.equal(gate.request.target.id, 'a-u-005')
    assert.equal(pageCalls('a').length, before + 1); await finishOlder(gate); await targetVisible('a-u-005'); await shot('04-native-navigator-target-page')
  })
  await test(4, async () => {
    await seed(); await n.key('k', [process.platform === 'darwin' ? 'meta' : 'control'])
    await until(() => evaluate(() => !!document.querySelector('.sp-input input[aria-label="搜索任务、对话、命令和文件"]')), '真实Ctrl/Cmd+K打开全历史搜索')
    await n.text('.sp-input input[aria-label="搜索任务、对话、命令和文件"]', 'a-needle-006')
    await until(() => evaluate(() => document.querySelectorAll('.sp-row').length === 1), '真实搜索旧消息结果')
    const gate = f.holdPage('a', { target: true }); await click('.sp-row'); await until(() => gate.entered, '搜索选择经jump请求目标页')
    assert.equal(gate.request.target.id, 'a-u-006'); await finishOlder(gate); await targetVisible('a-u-006', null)
    assert.ok(f.calls.some(c => c.channel === 'search:query' && c.args[0].q === 'a-needle-006')); await shot('05-search-jump-old-page')
  })
  await test(5, async () => {
    await seed({ a: { state: 'running' } }); const gate = await beginOlder(), previous = (await observe()).items
    const stream = event => f.emitEvent('a', { type: 'stream_event', session_id: 'a', event })
    stream({ type: 'message_start', message: { id: 'pagination-stream' } }); stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '分页前中' } })
    const full = clone(gate.snapshot.messages.find(m => m.type === 'assistant')); f.emitEvent('a', full)
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'pagination-stream' && x.text === '分页前中')), '挂起时真实delta可见')
    await finishOlder(gate)
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后' } })
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'pagination-stream' && x.text === '分页前中后')), '分页后delta继续')
    const s = await snapshot('older-live-dedup'); originalStill(s, previous)
    assert.equal(s.items.filter(x => x.msgId === 'pagination-stream').length, 1); assert.equal(s.items.filter(x => x.text === full.message.content[0].text).length, 1)
    // full属于更早页；有界窗口可以暂不挂载，但正文必须保留且能实际定位查看。
    await evaluate(async id => { await window.__taskStateStore.getState().jumpTo({ taskId: 'a', kind: 'a', id, q: '' }) }, full.uuid + ':0')
    const located = await targetVisible(full.uuid + ':0', null)
    assert.equal(located.nodes.filter(x => x.text.includes(full.message.content[0].text)).length, 1); assert.equal(located.tasks.find(t => t.id === 'a').state, 'running')
    await shot('06-older-live-delta')
  })
  await test(6, async () => {
    await seed(); const previous = (await observe()).items, gate = await beginOlder(); f.rejectPage(gate, '离线旧页故障，可重试')
    await settle(); await snapshot('older-rejected-before-manual-retry')
    assert.equal(pageCalls('a').filter(c => c.args[1]?.before).length, 1, '旧页失败后不能自动重复读取并掩盖错误；必须等待用户重试')
    await until(() => evaluate(() => !!document.querySelector('.task-view [role="alert"] button')), '旧页错误与重试UI')
    let s = await snapshot('older-read-failed'); originalStill(s, previous); assert.equal(s.empty, false); assert.match(s.alert, /离线旧页故障/); assert.equal(s.retry.disabled, false)
    const retry = f.holdPage('a', { before: true }); await click(RETRY); await until(() => retry.entered, '原生重试再次读取同一旧页'); assert.deepEqual(retry.request, gate.request)
    await finishOlder(retry); s = await snapshot('older-retry-success'); originalStill(s, previous); assert.equal(s.alert, null); await shot('07-older-retry')
  })
  await test(7, async () => {
    for (const reject of [false, true]) {
      await seed(); const gate = await beginOlder(); await click(taskSelector('b'))
      await until(() => evaluate(() => window.__taskStateStore.getState().activeId === 'b' && !window.__taskStateStore.getState().loadingHistory.b), 'B独立加载完成')
      const before = await observe(); if (reject) f.rejectPage(gate, '仅A迟到分页错误'); else f.releasePage(gate)
      await settle(); const after = await snapshot('late-a-' + (reject ? 'reject' : 'resolve'))
      assert.equal(after.activeId, 'b'); assert.deepEqual(after.items, before.items); assert.equal(after.alert, null); assert.doesNotMatch(after.domText, /A 第|仅A迟到/)
      assert.equal(after.loading, before.loading, 'A迟到不能改变B loading')
      f.emitEvent('a', assistant('a-background', 'A后台独立实时内容。')); await settle(); assert.doesNotMatch((await observe()).domText, /A后台/)
    }
    await shot('08-late-a-isolated-b')
  })
  await test(8, async () => {
    const rows = historyRows('a', 120, { long: true }), start = Date.now(); await seed({ histories: { a: rows, b: historyRows('b', 8) } })
    const s = await snapshot('long-text-dom'), elapsedMs = Date.now() - start
    assert.equal(s.items.filter(x => x.kind === 'user').length, 30); assert.ok(s.nodes.length <= 65, '首次挂载Timeline顶层节点有近页上限')
    assert.equal(s.nodes.filter(x => x.id === 'a-u-001').length, 0)
    for (const row of rows.slice(-60)) { const text = row.type === 'user' ? row.message.content : row.message.content[0].text; assert.equal(s.items.filter(x => x.text === text).length, 1, '长文本原文完整且唯一') }
    const processMemory = await n.wc.getProcessMemoryInfo?.().catch(() => null)
    metrics.push({ mode: 'long-120-initial', host: process.platform, arch: process.arch, electron: process.versions.electron, elapsedMsIncludingHarness: elapsedMs, turns: 120, loadedTurns: 30, mountedTurns: s.nodes.filter(x => x.id.startsWith('a-u-')).length, timelineTopLevelNodes: s.nodes.length, descendantElements: s.domElements, processMemory: processMemory || null, caveat: '仅当前Linux离线Electron观测；非基准，不代表用户Mac' })
    fs.writeFileSync(path.join(reports, 'dom-metrics.json'), JSON.stringify(metrics, null, 2) + '\n')
    await shot('09-long-text-near-page')
    const single = [user('single-long-user', '长单轮用户完整原文\n'.repeat(3000) + '用户末尾完整标记'), assistant('single-long-ai', '长单轮助手完整原文 ASCII 1234567890\n'.repeat(4000) + '助手末尾完整标记')]
    await seed({ histories: { a: single, b: historyRows('b', 2) } })
    const one = await snapshot('single-long-turn')
    assert.equal(one.items.filter(x => x.kind === 'user').length, 1)
    for (const row of single) { const text = row.type === 'user' ? row.message.content : row.message.content[0].text; assert.equal(one.items.filter(x => x.text === text).length, 1, '长单轮原文不得裁剪') }
    metrics.push({ mode: 'single-long-turn', loadedTurns: 1, mountedTurns: 1, timelineTopLevelNodes: one.nodes.length, descendantElements: one.domElements, userCharacters: single[0].message.content.length, assistantCharacters: single[1].message.content[0].text.length, scrollHeight: one.height, caveat: '完整用户轮次不可拆分；单轮可以很长，60轮上限不是字节或像素上限' })
    fs.writeFileSync(path.join(reports, 'dom-metrics.json'), JSON.stringify(metrics, null, 2) + '\n'); await shot('09-single-long-turn')
    // DOM/cache-scale measurement uses the actual production action and IPC, not setState.
    // Cross-window scrollTop is not a direction metric; native scrolling is tested separately.
    await seed()
    for (let i = 0; i < 4 && (await observe()).items.filter(x => x.kind === 'user').length < 120; i++) {
      const loaded = await evaluate(async () => { const s = window.__taskStateStore.getState(), before = s.historyPaging.a?.before; if (!before) throw Error('累计DOM测量缺少真实旧页游标'); return s.loadHistoryPage('a', { before }) })
      assert.equal(loaded, true, '真实生产loadHistoryPage完成旧页'); await settle()
      const current = await snapshot('cumulative-window-' + i)
      assert.ok(current.nodes.filter(x => x.id.startsWith('a-u-')).length <= 60, '每次累积加载均最多挂载60用户轮')
      assert.ok(current.users.length <= 64, '每次累积加载目录最多64行')
    }
    const cumulative = await snapshot('cumulative-all-120')
    assert.equal(cumulative.items.filter(x => x.kind === 'user').length, 120)
    assert.ok(cumulative.nodes.filter(x => x.id.startsWith('a-u-')).length <= 60)
    assert.equal(pageCalls('a').length, 4, '近页和三次真实旧页IPC完成全部120轮')
    metrics.push({ mode: 'all-120-cached', stimulus: '实际生产store.loadHistoryPage及真实preload/IPC，非setState或原生滚动证据', loadedTurns: 120, mountedTurns: cumulative.nodes.filter(x => x.id.startsWith('a-u-')).length, timelineTopLevelNodes: cumulative.nodes.length, descendantElements: cumulative.domElements, directoryRows: cumulative.users.length })
    fs.writeFileSync(path.join(reports, 'dom-metrics.json'), JSON.stringify(metrics, null, 2) + '\n'); await shot('09-cumulative-60-turn-window')
  })
  await test(9, async () => {
    await seed({ histories: { a: historyRows('a', 2), b: historyRows('b', 2) } }); const previous = (await observe()).items, gate = await beginRefresh()
    originalStill(await snapshot('refresh-loading-retained'), previous); f.rejectPage(gate, '离线刷新失败'); await endRefresh()
    let s = await snapshot('refresh-reject-retained'); originalStill(s, previous); assert.match(s.alert, /离线刷新失败/); assert.equal(s.retry.disabled, false); assert.equal(s.empty, false)
    f.histories.a = [user('early', '更早恢复的用户原文。'), assistant('early-ai', '更早恢复的助手原文。'), ...f.histories.a]
    const retry = f.holdPage('a', { refresh: true }); await click(RETRY); await until(() => retry.entered, '真实原生refresh重试'); f.releasePage(retry)
    await until(() => evaluate(() => !window.__taskStateStore.getState().loadingHistory.a && !window.__taskStateStore.getState().historyPaging.a?.loading && !window.__taskStateStore.getState().historyIssue.a), 'refresh重试清除issue')
    s = await snapshot('refresh-retry-restored'); originalStill(s, previous); assert.ok(s.items.some(x => x.id === 'early')); assert.equal(s.alert, null)
    await shot('10-page-refresh-retry')
    await seed({ histories: { a: historyRows('a', 2), b: historyRows('b', 2) } }); const old = (await observe()).items, legacy = await beginRefresh(true)
    originalStill(await snapshot('legacy-refresh-loading-retained'), old); f.rejectHistory('a', '离线兼容全快照失败'); await endRefresh()
    const failed = await snapshot('legacy-refresh-reject-retained'); originalStill(failed, old); assert.match(failed.alert, /离线兼容全快照失败/); assert.equal(failed.empty, false); assert.equal(failed.retry.disabled, false)
    const recover = f.holdPage('a', { refresh: true }); await click(RETRY); await until(() => recover.entered, '兼容全快照失败原生重试转分页refresh'); await finishOlder(recover)
    originalStill(await observe(), old); assert.equal((await observe()).alert, null); assert.ok(legacy.entered)
    await shot('10-legacy-failure-page-retry')
  })
  await test(10, async () => {
    await seed({ histories: { a: historyRows('a', 2), b: historyRows('b', 2) } }); const previous = (await observe()).items, gate = await beginRefresh(true)
    const response = [...clone(gate.snapshot).slice(-1), { type: 'deskcode_history_warning', message: '磁盘历史部分损坏，仅夹具模拟警告。' }]
    f.releaseHistory('a', response); await endRefresh(); const s = await snapshot('legacy-warning-partial-preserved')
    originalStill(s, previous); assert.match(s.alert, /磁盘历史部分损坏/); assert.equal(s.issues.a.level, 'warn'); assert.equal(s.retry.disabled, false); assert.equal(s.empty, false)
    const retry = f.holdPage('a', { refresh: true }); await click(RETRY); await until(() => retry.entered, '兼容截断警告原生重试转真实分页refresh'); await finishOlder(retry)
    assert.equal((await observe()).alert, null); await shot('11-legacy-warning-page-retry')
  })
  await test(11, async () => {
    await seed({ a: { state: 'running' }, histories: { a: historyRows('a', 2), b: historyRows('b', 2) } }); const previous = (await observe()).items
    const stream = event => f.emitEvent('a', { type: 'stream_event', session_id: 'a', event }), delta = text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
    stream({ type: 'message_start', message: { id: 'refresh-stream' } }); stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }); delta('前')
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'refresh-stream' && x.text === '前')), '刷新前delta')
    const gate = await beginRefresh(true); delta('中'); const live = assistant('refresh-live', '刷新实时完整内容。'); f.emitEvent('a', live)
    const partial = clone(gate.snapshot).slice(0, 1); f.releaseHistory('a', partial); await endRefresh(); delta('后')
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(x => x.msgId === 'refresh-stream' && x.text === '前中后')), '刷新回退后delta继续')
    const full = { type: 'assistant', uuid: 'refresh-stream-final', session_id: 'a', message: { id: 'refresh-stream', role: 'assistant', content: [{ type: 'text', text: '前中后' }] } }
    f.histories.a.push(full, live); const again = await beginRefresh(true); f.emitEvent('a', live); f.releaseHistory('a'); await endRefresh()
    const s = await snapshot('refresh-live-complete-dedup'); originalStill(s, previous)
    for (const text of ['前中后', '刷新实时完整内容。']) { assert.equal(s.items.filter(x => x.text === text).length, 1); assert.equal(s.nodes.filter(x => x.text === text).length, 1) }
    assert.equal(s.tasks.find(t => t.id === 'a').state, 'running')
    await shot('12-legacy-refresh-live-dedup')
  })
  await test(12, async () => {
    await seed(); let before = await snapshot('delayed-layout-cold-open')
    assert.ok(before.height - before.client - before.top <= 3)
    await evaluate(() => {
      const img = new Image(); img.alt = '离线延迟解码图片'; img.style.width = '300px'; img.style.maxWidth = '100%'
      document.querySelector('.task-view .msg-user:last-of-type .bubble')?.append(img)
      // :last-of-type受兄弟类型影响，按真实user集合取末条。
      ;[...document.querySelectorAll('.task-view .msg-user .bubble')].at(-1).append(img)
      window.__rendererDelayedImage = img
      window.__rendererLoadImage = height => new Promise((resolve, reject) => {
        img.onload = () => resolve(img.naturalHeight); img.onerror = reject
        img.src = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="${height}"><rect width="300" height="${height}" fill="#42647a"/></svg>`)
      })
    })
    assert.equal(await evaluate(() => window.__rendererLoadImage(1200)), 1200)
    await until(async () => { const s = await observe(); return s.height > before.height + 1000 && s.height - s.client - s.top <= 3 }, '真实图片解码增高后仍持续跟随')
    await shot('13-delayed-image-follows-bottom')
    await wheel(SCROLL, 30)
    before = await snapshot('small-user-scroll-before-late-layout')
    assert.ok(before.height - before.client - before.top > 10, '小幅可信上翻已离开底部')
    assert.equal(await evaluate(() => window.__rendererLoadImage(2200)), 2200)
    f.emitEvent('a', assistant('late-layout-ai', '图片晚到后新增回复不得抢位置。'.repeat(80)))
    await settle(); const after = await snapshot('small-user-scroll-after-late-layout')
    assert.ok(Math.abs(after.top - before.top) <= 3, '上翻后的延迟图片和新增回复均不抢位')
    assert.ok(after.height - after.client - after.top > 1000)
    assert.ok(await evaluate(() => !!document.querySelector('.task-view .jump')))
    await shot('13-small-user-scroll-no-steal')
  })
  await test(13, async () => {
    const code = '```javascript\n' + 'const fullOriginal = "代码不得截断";\n'.repeat(1800) + '// 完整代码末尾标记\n```'
    const rows = historyRows('a', 30)
    for (const row of rows) if (row.type === 'assistant') row.message.content[0].text = '```js\n' + 'const screenBudget = 1;\n'.repeat(150) + '```'
    rows.at(-1).message.content[0].text = code
    const oldText = 'old_line 不得丢弃\n'.repeat(2400) + '旧内容末尾标记', newText = 'new_line 不得丢弃\n'.repeat(2400) + '新内容末尾标记'
    rows.push({ type: 'assistant', uuid: 'heavy-edit-event', session_id: 'a', message: { id: 'heavy-edit-message', role: 'assistant', content: [{ type: 'tool_use', id: 'heavy-edit', name: 'Edit', input: { file_path: '/offline/heavy.txt', old_string: oldText, new_string: newText } }] } })
    rows.push({ type: 'user', uuid: 'heavy-edit-result', session_id: 'a', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'heavy-edit', content: '修改完成' }] } })
    await seed({ histories: { a: rows, b: historyRows('b', 2) } })
    const modes = await evaluate(() => ({ raw: document.querySelectorAll('.msg-ai .md[data-render-mode="raw"]').length, formatted: document.querySelectorAll('.msg-ai .md[data-render-mode="formatted"]').length, spans: document.querySelectorAll('.msg-ai .hljs span').length, diffRows: document.querySelectorAll('[data-tid="heavy-edit"] .diff-row').length, toolText: document.querySelector('[data-tid="heavy-edit"]')?.textContent, originals: [...document.querySelectorAll('[data-tid="heavy-edit"] details pre')].map(e => e.textContent), code: [...document.querySelectorAll('.msg-ai .md-raw')].find(e => e.textContent.includes('完整代码末尾标记'))?.textContent }))
    assert.ok(modes.raw >= 20, '多数屏外重回复仍为完整原文，不执行Markdown/高亮')
    assert.ok(modes.formatted <= 10, '首屏完整格式化量受可见性与少数近轮限制')
    assert.equal(modes.code, code); assert.equal(modes.diffRows, 0, '长diff不在首屏同步计算')
    assert.deepEqual(modes.originals, [oldText, newText]); assert.match(modes.toolText, /差异按需计算/)
    await click('[data-tid="heavy-edit"] details:last-child summary')
    const original = await evaluate(() => document.querySelector('[data-tid="heavy-edit"] details:last-child pre')?.textContent)
    assert.equal(original, newText, '原生点击可展开修改后完整原文')
    metrics.push({ mode: 'heavy-code-diff', ...modes, code: code.length, originals: modes.originals.map(s => s.length), caveat: '只记录当前Linux离线UI，非用户设备性能承诺' })
    fs.writeFileSync(path.join(reports, 'dom-metrics.json'), JSON.stringify(metrics, null, 2) + '\n')
    await shot('14-heavy-code-diff-originals')
  })
  await test(14, async () => {
    await seed({ histories: { a: [], b: historyRows('b', 8) } })
    const disk = []
    for (let i = 1; i <= 61; i++) {
      await evaluate(async i => { const ok = await window.__taskStateStore.getState().sendMessage('第' + i + '轮本地输入', [], []); if (!ok) throw new Error('静态回执发送失败') }, i)
      const answer = assistant('local-ai-' + i, '第' + i + '轮完整执行回复')
      f.emitEvent('a', answer)
      f.emitEvent('a', { type: 'result', uuid: 'local-turn-' + i, session_id: 'a', subtype: 'success', num_turns: i })
      disk.push(user('disk-user-' + i, '第' + i + '轮本地输入'), answer)
    }
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a?.filter(x => x.kind === 'turn').length === 61), '61轮真实消息事件已发布')
    const before = await snapshot('local-61-before-merge')
    f.histories.a = disk
    await evaluate(async () => { await window.__taskStateStore.getState().loadHistoryPage('a', { refresh: true }) })
    await settle(); const merged = await snapshot('local-61-after-merge')
    assert.equal(merged.items.filter(x => x.kind === 'user').length, 61, '共同输出身份关联，不复制临时输入')
    assert.equal(merged.nodes.filter(x => x.id.startsWith('disk-user-')).length, 30, '仅挂载最近30轮')
    for (let i = 32; i <= 61; i++) {
      assert.ok(merged.nodes.some(x => x.id === 'local-ai-' + i + ':0' && x.text.includes('完整执行回复')), '最近回复未被搬出窗口：' + i)
      assert.equal(merged.items.filter(x => x.kind === 'turn' && x.id === 'local-turn-' + i && x.numTurns === i).length, 1, '对应执行统计身份保留：' + i)
      assert.equal(await evaluate(i => { const ai = document.querySelector('[data-tid="local-ai-' + i + ':0"]'); return ai?.nextElementSibling?.classList.contains('turn-line') && ai.nextElementSibling.textContent.trim() === i + ' 步' }, i), true, '对应执行统计仍紧接回复显示：' + i)
    }
    assert.deepEqual(merged.items.filter(x => x.kind === 'text'), before.items.filter(x => x.kind === 'text'), '已显示完整回复不减少')
    const count = pageCalls('a').length
    await click(taskSelector('b')); await settle(); await click(taskSelector('a')); await settle()
    const after = await snapshot('local-61-return-a')
    assert.equal(pageCalls('a').length, count); assert.deepEqual(after.items, merged.items)
    for (let i = 32; i <= 61; i++) assert.ok(after.nodes.some(x => x.id === 'local-ai-' + i + ':0'), '切回后回复仍在DOM：' + i)
    await shot('15-local-61-switch-preserves-process')
  })
  await test(15, async () => {
    const rows = []
    for (let i = 1; i <= 120; i++) {
      const id = 'switch-tool-' + i
      rows.push(user('switch-user-' + i, '工具轮次' + i), { type: 'assistant', uuid: 'switch-tool-message-' + i, session_id: 'a', message: { id: 'switch-tool-mid-' + i, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'printf offline', description: '离线完整执行过程' } }] } }, { type: 'user', uuid: 'switch-tool-result-' + i, session_id: 'a', message: { content: [{ type: 'tool_result', tool_use_id: id, content: '第' + i + '轮完整命令结果' }] } }, assistant('switch-answer-' + i, '工具轮次完整回复' + i))
    }
    await seed({ histories: { a: rows, b: historyRows('b', 8) } })
    const selector = '[data-tid="switch-tool-120"] .tool-head'
    await click(selector); await settle()
    assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), selector), 'true')
    const before = await snapshot('expanded-tool-before-switch')
    for (let i = 0; i < 2; i++) { await click(taskSelector('b')); await settle(); await click(taskSelector('a')); await settle() }
    assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), selector), 'true', '原生切回保留手动展开')
    await until(() => evaluate(() => document.querySelector('[data-tid="switch-tool-120"] .tool-body')?.innerText.includes('第120轮完整命令结果')), '完整执行结果可见')
    assert.deepEqual((await observe()).items, before.items)
    await evaluate(async () => { await window.__taskStateStore.getState().reloadHistory('a') }); await settle()
    const full = await snapshot('full-history-still-paged')
    assert.equal(full.items.filter(x => x.kind === 'user').length, 120)
    assert.equal(full.nodes.filter(x => x.id.startsWith('switch-user-')).length, 30)
    assert.equal(full.nodes.filter(x => x.id.startsWith('switch-tool-')).length, 30)
    assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), selector), 'true')
    assert.ok(!full.nodes.some(x => x.id === 'switch-user-1'))
    await shot('16-expanded-tool-and-full-history-paged')
    const sessions = historyRows('a', 120)
    for (const row of sessions.slice(2)) row.session_id = 'older-session'
    sessions.splice(2, 0, { type: 'desk_session', kind: 'fresh', sessionId: 'older-session', at: 2 })
    await seed({ histories: { a: sessions, b: historyRows('b', 8) } })
    await evaluate(async () => { await window.__taskStateStore.getState().showSessions('a', 'older-session') })
    await until(() => evaluate(() => { const el = document.querySelector('[data-session-id="older-session"]'), root = document.querySelector('.task-view .scroller'); if (!el || !root) return false; const r = el.getBoundingClientRect(), s = root.getBoundingClientRect(); return r.bottom > s.top && r.top < s.bottom }), '完整历史旧会话边界实际进入可见区')
    const oldSession = await snapshot('full-history-old-session-visible')
    assert.equal(oldSession.items.filter(x => x.kind === 'user').length, 120)
    assert.ok(oldSession.nodes.some(x => x.id === 'a-u-002'), '会话边界后的早期用户轮已挂载')
    assert.ok(oldSession.nodes.filter(x => x.id.startsWith('a-u-')).length <= 60, '查看旧会话仍有界挂载')
    assert.ok(!oldSession.nodes.some(x => x.id === 'a-u-120'), '未恢复全量时间线')
    await shot('16-full-history-old-session-visible')
  })
  await test(16, async () => {
    assert.deepEqual(events.filter(e => e.kind === 'forbidden-operation'), []); assert.deepEqual(n.errors, [])
    assert.equal(await evaluate(() => Object.isFrozen(window.api)), true)
    assert.ok(n.inputs.some(i => i.type === 'wheel')); assert.ok(n.inputs.some(i => i.selector === RETRY)); assert.ok(n.inputs.some(i => /任务.*b/.test(i.selector)))
    assert.ok(n.inputs.every(i => i.trusted && (['keydown', 'input'].includes(i.type) || i.matched)), '全部点击/滚轮为命中目标可信输入；按键/文字为可信原生输入')
    const loadedModules = Object.keys(require.cache), forbiddenModules = loadedModules.filter(p => /[\\/]src[\\/]main[\\/]|[\\/]out[\\/]main[\\/]|[\\/]node_modules[\\/]@anthropic-ai[\\/]/.test(p))
    fs.writeFileSync(path.join(reports, 'module-audit.json'), JSON.stringify({ forbiddenModules, loadedModules }, null, 2) + '\n'); assert.deepEqual(forbiddenModules, [])
    assert.ok(audits.some(a => a.calls.filter(c => c.channel === 'tasks:send').length === 61), '发送只在专门场景走明确静态夹具，禁止生产模型')
  })
  fs.writeFileSync(path.join(reports, 'ipc-audit-by-test.json'), JSON.stringify(audits, null, 2) + '\n')
  return n.finish({ version: process.env.DC_PAGINATION_UI_VERSION, scope: '真实生产renderer/CSS/store/preload；独立离线Electron封套和受控historyPage IPC；兼容刷新回归用真实tasks:history；无生产main/SDK/CLI或模型/网络。', caveat: '仅当前Linux主机UI离线验收；不证明后端磁盘、真实SDK、重启恢复或用户Mac性能；不等同于执行旧history UI六项套件。' })
}
module.exports = { runSuite, CASE_NAMES, ADAPTER_STATUS }
