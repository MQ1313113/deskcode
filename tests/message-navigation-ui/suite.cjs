const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { native } = require('../task-state-ui/native.cjs')
const { navigationItems, user, reply } = require('./fixture.cjs')
const TRIGGER = '.message-nav-trigger', PANEL = '.message-nav-panel', TA = 'textarea[aria-label="任务消息"]'
async function runSuite(win, reports, { fixture: f, events }) {
  const n = native(win, reports)
  const { wc, evaluate, until, settle, reload, click, wheel, shot, sleep } = n
  // Electron sendInputEvent 使用 Down/Up；传 ArrowDown 会产生空 DOM key。
  const key = (code, modifiers = []) => n.key(({ ArrowDown: 'Down', ArrowUp: 'Up' })[code] || code, modifiers)
  const snapshots = [], audits = [], hoverInputs = []
  let items = []
  const test = (name, fn) => n.test(name, async () => {
    try { await fn() }
    finally { audits.push({ name, calls: JSON.parse(JSON.stringify(f.calls)) }); f.clear(); await settle() }
  })
  async function seed({ stream = false, empty = false, clamp = false } = {}) {
    wc.setZoomFactor(1); win.setSize(1280, 800); f.reset(stream ? { long: true } : {})
    if (clamp) {
      assert.ok(stream, '底部钳制流式用例必须使用生产 builder 的真实历史')
      for (const [id, text] of [['clamp:reading', '底部空间不足，仍停留在我点中的这条用户消息。'], ['clamp:last', '最后用户消息不是当前选中的阅读目标。']]) {
        f.histories.a.push({ type: 'user', uuid: id, message: { role: 'user', content: text } })
      }
    }
    await reload()
    await evaluate(async () => {
      await window.__taskStateStore.getState().openTask('b')
      await window.__taskStateStore.getState().openTask('a')
    })
    await until(() => evaluate(() => !!document.querySelector('.task-h') && window.__taskStateStore.getState().historyPaging.a?.ready && !window.__taskStateStore.getState().historyPaging.a.loading), '真实 TaskView 与单页历史加载完成')
    // 原流式/底部钳制用例验收完整长历史几何，明确走全量读取而非单页覆盖。
    if (stream) await evaluate(async () => { await window.__taskStateStore.getState().reloadHistory('a') })
    items = empty ? [] : navigationItems(f.cwd)
    if (!stream) await evaluate((a, b) => window.__taskStateStore.setState(s => ({ timelines: { ...s.timelines, a, b } })), items, [user('b:user:only', '只属于任务 B 的消息。'), reply('b:assistant', 'B 助手也不能混入。')])
    await click(TA); await move(TA); await settle()
    assert.equal(await evaluate(() => window.__taskStateStore.getState().trustPrompt), null, 'fixture 已预置信任')
    assert.equal(f.calls.filter(c => c.channel === 'tasks:send').length, 0)
    assert.equal(await evaluate(() => typeof window.api.tasks.history), 'function', '原始 preload API 存在')
    assert.equal(await evaluate(() => typeof window.api.tasks.historyPage), 'function', '新增原始 preload historyPage API 存在，不依赖 fallback')
    f.calls = []
  }
  async function move(selector) {
    const p = await evaluate(s => {
      const el = document.querySelector(s); if (!el) throw Error('Missing mouse target: ' + s)
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + Math.min(r.height / 2, 20)
      if (!el.contains(document.elementFromPoint(x, y))) throw Error('Mouse target not hittable: ' + s)
      window.__messageNavHover = null
      document.addEventListener('mouseover', e => { window.__messageNavHover = { type: e.type, trusted: e.isTrusted, target: e.target?.className } }, { once: true, capture: true })
      return { x, y }
    }, selector)
    wc.sendInputEvent({ type: 'mouseMove', x: Math.round(p.x), y: Math.round(p.y) })
    await settle()
    const event = await evaluate(() => window.__messageNavHover)
    if (event) hoverInputs.push({ selector, ...event })
  }
  const isOpen = () => evaluate(() => {
    const p = document.querySelector('.message-nav-popover')
    return !!p && !p.hidden && getComputedStyle(p).display !== 'none' && p.getBoundingClientRect().width > 0
  })
  async function opened() { await until(isOpen, '我的消息面板展开'); assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), TRIGGER), 'true') }
  async function closed() { await until(async () => !await isOpen(), '我的消息面板关闭'); assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-expanded'), TRIGGER), 'false') }
  async function open() { if (!await isOpen()) await click(TRIGGER); await opened() }
  async function pick(id) {
    const mounted = () => evaluate(id => [...document.querySelectorAll('.message-nav-item')].some(e => e.dataset.messageId === id), id)
    if (!await mounted()) {
      // 新目录最多挂载 64 条；通过原生键盘滚动目录，不写 scrollTop 或伪造节点。
      const before = (await state()).scroll.top
      await key('End')
      if (!await mounted()) await key('Home')
      await until(mounted, '真实键盘使目标目录项挂载：' + id)
      assert.ok(Math.abs((await state()).scroll.top - before) <= 2, '挂载目录条目不能滚动对话')
    }
    const selector = await evaluate(id => {
      document.querySelectorAll('[data-message-nav-test-pick]').forEach(e => e.removeAttribute('data-message-nav-test-pick'))
      const el = [...document.querySelectorAll('.message-nav-item')].find(e => e.dataset.messageId === id)
      if (!el) throw Error('导航中没有 message id：' + id)
      el.setAttribute('data-message-nav-test-pick', 'true')
      return '[data-message-nav-test-pick="true"]'
    }, id)
    await click(selector)
  }
  async function state(id) {
    return evaluate(id => {
      const root = document.querySelector('.task-view .scroller'), wrap = document.querySelector('.task-main > .scroll-wrap')
      const rect = el => el?.getBoundingClientRect().toJSON()
      const el = id ? root?.querySelector('.msg-user[data-tid="' + CSS.escape(id) + '"]') : null
      return { activeTask: window.__taskStateStore.getState().activeId, scroll: root && { top: root.scrollTop, height: root.scrollHeight, client: root.clientHeight, distance: root.scrollHeight - root.clientHeight - root.scrollTop }, scrollerRect: rect(root), wrapRect: rect(wrap), targetRect: rect(el), flashIds: [...document.querySelectorAll('.msg-user.flash')].map(e => e.dataset.tid), directoryCount: Number(/（(\d+) 条）/.exec(document.querySelector('.message-nav-trigger')?.getAttribute('aria-label') || '')?.[1] || 0), ids: [...document.querySelectorAll('.message-nav-item')].map(e => e.dataset.messageId), currentIds: [...document.querySelectorAll('.message-nav-item[aria-current="location"]')].map(e => e.dataset.messageId), activeMarks: document.querySelectorAll('.message-nav-mark.active').length, jump: !!document.querySelector('.task-view .jump'), followSendSeq: window.__taskStateStore.getState().followSendSeq }
    }, id)
  }
  async function snap(tag, id) {
    const s = { tag, at: Date.now(), ...await state(id) }; snapshots.push(s)
    fs.writeFileSync(path.join(reports, 'navigation-snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
    return s
  }
  async function jumped(id) {
    await until(async () => (await state(id)).flashIds.includes(id), '准确 user 节点 flash：' + id)
    await snap('jump-first-flash-' + id, id)
    await until(async () => { const s = await state(id); return s.flashIds.length === 1 && s.flashIds[0] === id && s.currentIds.length === 1 && s.currentIds[0] === id && s.activeMarks === 1 && s.targetRect?.bottom > s.scrollerRect.top && s.targetRect.top < s.scrollerRect.bottom }, '真实异步 jumpTo 与 flash 生命周期完成、唯一当前 ID 和位置一致：' + id)
    await settle()
    const s = await snap('jump-immediate-' + id, id)
    assert.deepEqual(s.flashIds, [id], '不能高亮正文相同的另一条或助手')
    assert.deepEqual(s.currentIds, [id], '当前消息只标记一条')
    assert.equal(s.activeMarks, 1, '窄条只亮一个当前消息刻度')
    assert.ok(s.targetRect.bottom > s.scrollerRect.top && s.targetRect.top < s.scrollerRect.bottom, '目标在真实对话视口可见')
    if (s.scroll.distance > 10 && s.scroll.top > 10) assert.ok(Math.abs(s.targetRect.top - s.scrollerRect.top - 24) <= 3, '跳转目标对齐视口顶部 24px')
    await closed(); return s
  }
  function emitStream(event) {
    f.calls.push({ channel: 'event:task:event', args: ['a', event.type], at: Date.now() })
    f.wc.send('task:event', { taskId: 'a', msg: { type: 'stream_event', event } })
  }
  async function clampedStream(id) {
    await seed({ stream: true, clamp: true })
    await until(async () => { const s = await state(); return s.directoryCount === 72 && s.scroll.distance <= 3 }, '真实全目录 72 条与两条末尾 user 已载入；DOM 目录按 64 条窗口化')
    f.emitState('a', 'running')
    emitStream({ type: 'message_start', message: { id } })
    emitStream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    await until(() => evaluate(id => window.__taskStateStore.getState().timelines.a.some(i => i.kind === 'text' && i.id === 's:' + id + ':0' && i.streaming), id), '真实 preload/builder 创建流式文本节点')
    // 先离开底部，保证再次导航到钳制目标会触发真实 scroll，而非停在原来的 scrollTop。
    await open(); await pick('history-user-8'); await jumped('history-user-8')
    const history = await state()
    assert.ok(history.scroll.distance > 1000)
    await open(); await pick('clamp:reading')
    const before = await jumped('clamp:reading')
    assert.equal(before.ids.at(-1), 'clamp:last')
    assert.ok(before.scroll.top > history.scroll.top + 1000, '导航确实从较早历史滚到末尾区域')
    assert.ok(before.scroll.distance <= 1, '目标下方空间不足，浏览器将真实 scrollTop 钳制在底部')
    assert.ok(before.targetRect.top > before.scrollerRect.top + 27, '钳制目标不能对齐正常的顶部 24px')
    assert.deepEqual(before.currentIds, ['clamp:reading'], '虽处于底部，当前项仍为点击目标而非最后用户条')
    assert.ok(before.jump, '导航阅读即使 near-bottom 仍提供显式回底按钮')
    return before
  }
  async function streamDelta(id, label, index) {
    const marker = `${label} ${index}：`
    emitStream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '\n\n' + marker + '真实 IPC 增量经过生产 builder，不直接修改 store 或滚动位置。'.repeat(12) } })
    await until(() => evaluate((id, marker) => window.__taskStateStore.getState().timelines.a.some(i => i.kind === 'text' && i.id === 's:' + id + ':0' && i.text.includes(marker)), id, marker), '生产 store 已累计真实增量 ' + marker)
    await settle()
    const rendered = await evaluate(id => {
      const e = [...document.querySelectorAll('.msg-ai[data-tid]')].find(e => e.dataset.tid === 's:' + id + ':0')
      return e?.textContent || ''
    }, id)
    assert.ok(rendered.includes(marker), '真实 renderer 已展示本次增量，不只核查 store')
    return snap(`${id}-${label}-${index}`, 'clamp:reading')
  }
  await test('空任务和仅助手内容不显示我的消息导航', async () => {
    await seed({ empty: true })
    assert.equal(await evaluate(() => document.querySelector('.message-navigator')), null)
    await evaluate(a => window.__taskStateStore.setState(s => ({ timelines: { ...s.timelines, a } })), [reply('only-ai', '仅助手内容')])
    await settle(); assert.equal(await evaluate(() => document.querySelector('.message-navigator')), null)
    await shot('empty-no-navigation')
  })
  await test('多轮混合内容只收集顶层 user；顺序和唯一 id 保持，不混助手工具思考及嵌套 user', async () => {
    await seed(); await open()
    const expected = items.filter(i => i.kind === 'user').map(i => i.id), s = await snap('users-only')
    assert.deepEqual(s.ids, expected)
    assert.equal(s.ids.length, 61)
    assert.equal(new Set(s.ids).size, 61)
    assert.equal(await evaluate(() => document.querySelectorAll('.message-nav-item:not(button)').length), 0, '条目必须是真实 button')
    assert.ok(!s.ids.includes('nav:nested-user'))
    assert.equal(await evaluate(() => document.querySelector('.message-nav-trigger').getAttribute('aria-controls') === document.querySelector('.message-nav-panel').id), true)
    assert.match(await evaluate(() => document.querySelector('.message-nav-trigger').getAttribute('aria-label')), /61/)
    await shot('users-only-expanded')
  })
  await test('窄条默认收起，可信悬停展开及离开关闭，点击和外部点击开关', async () => {
    await seed(); await closed(); await shot('wide-collapsed')
    const before = await state()
    await move(TRIGGER); await opened()
    assert.ok(Math.abs((await state()).scroll.top - before.scroll.top) <= 2, '仅展开目录不能滚动对话')
    await move(TA); await closed()
    await click(TRIGGER); await opened()
    await click(TA); await closed()
    await snap('hover-click-dismiss')
    assert.ok(hoverInputs.some(i => i.selector === TRIGGER && i.trusted), '真实 Electron 鼠标悬停证据')
  })
  await test('重复正文依据 id 分别准确跳转，旧 flash 及时清除，特殊字符 id 安全定位', async () => {
    await seed()
    for (const id of ['nav:user:4', 'nav:user:35', 'nav:special[42]:"id"']) {
      await open(); await pick(id); await jumped(id); await snap('jump-' + id, id)
    }
    await shot('duplicate-id-exact-target')
    await sleep(2150)
    assert.deepEqual((await state()).flashIds, [], '闪烁样式按时清理')
  })
  await test('纯图片、纯文件及图片附件混合消息生成非空摘要；多行长正文不撑破单行条目', async () => {
    await seed(); await open()
    const entries = await evaluate(() => [...document.querySelectorAll('.message-nav-item')].map(e => ({ id: e.dataset.messageId, summary: e.querySelector('.message-nav-summary')?.textContent, label: e.getAttribute('aria-label'), title: e.title })))
    for (const id of ['nav:image-only', 'nav:file-only', 'nav:mixed-only']) {
      const e = entries.find(e => e.id === id)
      assert.ok(e?.summary?.trim(), '无正文消息摘要非空：' + id)
      assert.ok(e.label.includes(e.summary) && e.title.includes(e.summary), '可访问名称及完整提示包含摘要')
      assert.doesNotMatch(e.summary, /undefined|null|data:image|base64|deskcode-attachments|\/trusted-offline-project\//)
    }
    assert.match(entries.find(e => e.id === 'nav:image-only').summary, /图片|图像/)
    assert.match(entries.find(e => e.id === 'nav:file-only').summary, /附件|文件|需求说明/)
    const long = entries.find(e => e.id === 'nav:multiline')
    assert.doesNotMatch(long.summary, /[\n\t]| {2}/)
    assert.ok(long.summary.length <= 240, '摘要截断在 240 字以内')
    await pick('nav:image-only'); await jumped('nav:image-only')
    await open(); await pick('nav:file-only'); await jumped('nav:file-only')
    await open(); await pick('nav:mixed-only'); await jumped('nav:mixed-only')
    await open(); await shot('attachments-only-summaries'); await snap('attachment-summaries')
  })
  await test('长目录自身可原生滚动，滚轮不带走对话位置，末条可达', async () => {
    await seed(); await open()
    const panel = await evaluate(s => { const e = document.querySelector(s); return { top: e.scrollTop, height: e.scrollHeight, client: e.clientHeight, overflow: getComputedStyle(e).overflowY } }, PANEL)
    assert.ok(panel.height > panel.client + 600)
    assert.match(panel.overflow, /auto|scroll/)
    assert.ok(panel.top > 0, '初始定位当前消息，仅滚动目录本身')
    const before = await state()
    const input = await wheel(PANEL, 600)
    assert.ok(input.after.top < input.before.top)
    assert.ok(Math.abs((await state()).scroll.top - before.scroll.top) <= 2)
    await key('End')
    // End 在导航内聚焦末条，不依赖浏览器为无焦点容器滚动。
    await click(TRIGGER); await key('End')
    assert.equal(await evaluate(() => document.activeElement?.dataset.messageId), 'nav:multiline')
    await shot('long-panel-scroll'); await snap('long-panel-independent-scroll')
  })
  await test('纯键盘 Tab 聚焦可打开，方向/Home/End 可遍历，Enter 跳转及 Escape 收起还原焦点', async () => {
    await seed()
    await click(TA)
    let found = false
    // 从输入框反向 Tab，避免把上百个真实历史复制按钮误判成不可达。
    for (let i = 0; i < 20; i++) {
      await key('Tab', ['shift'])
      if (await evaluate(() => document.activeElement?.classList.contains('message-nav-trigger'))) { found = true; break }
    }
    assert.ok(found, '标准 Tab 顺序可进入导航触发器')
    await opened()
    await key('Home'); assert.equal(await evaluate(() => document.activeElement?.dataset.messageId), 'nav:user:0')
    await key('ArrowDown'); assert.equal(await evaluate(() => document.activeElement?.dataset.messageId), 'nav:user:1')
    await key('ArrowUp'); assert.equal(await evaluate(() => document.activeElement?.dataset.messageId), 'nav:user:0')
    await key('End'); assert.equal(await evaluate(() => document.activeElement?.dataset.messageId), 'nav:multiline')
    await key('Home'); await key('ArrowDown'); await key('Enter'); await jumped('nav:user:1')
    assert.equal(await evaluate(() => document.activeElement?.classList.contains('message-nav-trigger')), true)
    await key('ArrowDown'); await opened(); await key('Escape'); await closed()
    assert.equal(await evaluate(() => document.activeElement?.classList.contains('message-nav-trigger')), true, 'Escape 后焦点回到触发器')
    await key('Tab'); await settle()
    assert.equal(await evaluate(() => !!document.activeElement?.closest('.message-nav-popover')), false, '折叠目录不留隐藏 Tab 焦点')
    await snap('keyboard-navigation'); await shot('keyboard-target-highlight')
  })
  await test('切换任务重置展开与当前消息；后台任务增量不串入当前导航', async () => {
    await seed(); await open(); await pick('nav:user:4'); await jumped('nav:user:4'); await open()
    await evaluate(async () => { await window.__taskStateStore.getState().openTask('b') })
    await settle(); await closed()
    const b = await snap('task-b')
    assert.equal(b.activeTask, 'b'); assert.deepEqual(b.ids, ['b:user:only'])
    assert.deepEqual(b.flashIds, [], 'A 的目标 flash 不残留到 B')
    await open(); await pick('b:user:only'); await jumped('b:user:only')
    await evaluate(item => window.__taskStateStore.setState(s => ({ timelines: { ...s.timelines, a: [...s.timelines.a, item] } })), user('a:background-new', '后台 A 新消息'))
    await settle(); assert.deepEqual((await state()).ids, ['b:user:only'])
    await evaluate(async () => { await window.__taskStateStore.getState().openTask('a') })
    await settle(); await closed()
    const a = await snap('task-a-return')
    assert.ok(a.ids.includes('a:background-new')); assert.ok(!a.ids.includes('b:user:only'))
    assert.deepEqual(a.flashIds, []); await open(); await shot('task-switch-isolated')
  })
  await test('真实 preload task:event 流式增量经过生产 builder/store，导航回溯期间不抢回底部', async () => {
    await seed({ stream: true })
    await until(async () => { const s = await state(); return s.directoryCount === 70 && s.scroll.distance <= 3 }, '70 对真实完整历史、全目录计数和底部跟随完成')
    await open(); await pick('history-user-8'); await jumped('history-user-8')
    const before = await snap('stream-before', 'history-user-8')
    assert.ok(before.scroll.distance > 1000 && before.jump)
    f.emitState('a', 'running')
    const emit = event => { f.calls.push({ channel: 'event:task:event', args: ['a', event.type], at: Date.now() }); f.wc.send('task:event', { taskId: 'a', msg: { type: 'stream_event', event } }) }
    emit({ type: 'message_start', message: { id: 'offline-navigation-stream' } })
    emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    for (let i = 0; i < 8; i++) {
      emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `\n\n流式增量 ${i}：` + '真实 store 增量不夺走用户阅读位置。'.repeat(12) } })
      await sleep(95)
    }
    await until(() => evaluate(() => window.__taskStateStore.getState().timelines.a.some(i => i.kind === 'text' && i.id === 's:offline-navigation-stream:0' && i.text.includes('流式增量 7'))), '生产 builder/store 收到全部真实 IPC 增量')
    await settle(); const after = await snap('stream-after', 'history-user-8')
    assert.deepEqual(after.ids, before.ids)
    assert.deepEqual(after.currentIds, ['history-user-8'])
    assert.equal(after.followSendSeq, before.followSendSeq)
    assert.ok(Math.abs(after.scroll.top - before.scroll.top) <= 3, '文本持续增长不改变回溯位置')
    assert.ok(after.scroll.distance > 1000 && after.jump)
    await shot('stream-preserves-reading-position')
    await click('.task-view .jump')
    await until(async () => { const s = await state(); return s.scroll.distance <= 3 && !s.jump }, '用户明确回到底部仍恢复跟随')
    await snap('explicit-follow-bottom')
  })
  await test('底部钳制的非末条消息保持点击当前项，真实 task:event 连续增量不抢滚动，实际滚动才解除 pin', async () => {
    const id = 'offline-bottom-clamp-reading', before = await clampedStream(id)
    await snap('bottom-clamp-before', 'clamp:reading')
    let after
    for (let i = 0; i < 6; i++) {
      after = await streamDelta(id, '钳制后阅读增量', i)
      assert.deepEqual(after.ids, before.ids, '流式助手内容不能改变 user 导航索引')
      assert.deepEqual(after.currentIds, ['clamp:reading'], 'ResizeObserver/增量不能将点击当前项改为末条')
      assert.equal(after.activeMarks, 1)
      assert.equal(after.followSendSeq, before.followSendSeq)
      assert.ok(Math.abs(after.scroll.top - before.scroll.top) <= 3, '每轮真实增量均不得改变钳制后的阅读 scrollTop')
      assert.ok(after.jump, '未显式回底时持续保留回底按钮')
      assert.ok(Math.abs(after.targetRect.top - before.targetRect.top) <= 3, '选中消息在视口中的位置保持')
    }
    assert.ok(after.scroll.height > before.scroll.height + 600, '真实回复必须持续增高，排除没有实际布局变化的假通过')
    assert.ok(after.scroll.distance > 600, '原先被钳制在底部的阅读位置已与最新回复拉开距离')
    await shot('bottom-clamp-stream-preserves-selection')
    const input = await wheel('.task-view .scroller', 450)
    assert.ok(input.after.top < input.before.top - 100, '由可信原生滚轮实际改变对话 scrollTop')
    await until(async () => { const s = await state(); return s.currentIds.length === 1 && s.currentIds[0] !== 'clamp:reading' }, '实际滚动后解除点击 pin 并按视口更新当前项')
    const moved = await snap('bottom-clamp-native-scroll-clears-pin', 'clamp:reading')
    assert.equal(moved.activeMarks, 1)
    await shot('bottom-clamp-native-scroll-clears-pin')
  })
  await test('底部钳制阅读后原生点击回到底部，后续真实 task:event 增量恢复持续跟随', async () => {
    const id = 'offline-bottom-clamp-follow', before = await clampedStream(id)
    for (let i = 0; i < 5; i++) {
      const held = await streamDelta(id, '回底前阅读增量', i)
      assert.ok(Math.abs(held.scroll.top - before.scroll.top) <= 3)
      assert.deepEqual(held.currentIds, ['clamp:reading'])
      assert.ok(held.jump)
    }
    const held = await snap('bottom-clamp-before-explicit-follow', 'clamp:reading')
    assert.ok(held.scroll.distance > 500)
    await shot('bottom-clamp-before-follow-button')
    await click('.task-view .jump')
    await until(async () => { const s = await state(); return s.scroll.distance <= 3 && !s.jump && s.currentIds[0] === 'clamp:last' }, '原生回底按钮清除阅读 pin 并恢复末条当前项')
    const resumed = await snap('bottom-clamp-explicit-follow', 'clamp:reading')
    // 回底从阅读双页切回最新单页，窗口高度会变；不能跨窗口比较绝对scrollTop。
    const latest = await evaluate(id => { const el = document.querySelector('[data-tid="s:' + id + ':0"]'), root = document.querySelector('.task-view .scroller'); return { bottom: el?.getBoundingClientRect().bottom, top: root?.getBoundingClientRect().top, end: root?.getBoundingClientRect().bottom, users: root?.querySelectorAll('.msg-user').length } }, id)
    assert.equal(latest.users, 30, '回底恢复最近单页，而非继续挂载全部历史')
    assert.ok(latest.bottom > latest.top && latest.bottom <= latest.end + 3, '回底按钮必须实际显示最新回复尾部')
    let after
    for (let i = 0; i < 5; i++) {
      after = await streamDelta(id, '回底后继续增量', i)
      assert.deepEqual(after.ids, before.ids)
      assert.deepEqual(after.currentIds, ['clamp:last'], '不再保留先前的点击 pin')
      assert.equal(after.activeMarks, 1)
      assert.equal(after.followSendSeq, before.followSendSeq, '恢复跟随不是依赖模拟发送序号变化')
      assert.ok(after.scroll.distance <= 3, '每轮后续真实增量均持续贴底')
      assert.equal(after.jump, false, '恢复跟随后不再提示回底')
    }
    assert.ok(after.scroll.height > resumed.scroll.height + 600)
    assert.ok(after.scroll.top > resumed.scroll.top + 600, '真实回复增高后 scrollTop 必须自动增长')
    await shot('bottom-clamp-follow-restored-streaming')
  })
  await test('当前任务实时追加和修改 user 后导航立即更新，不重复或混入新助手', async () => {
    await seed(); await open()
    await evaluate((u, a) => window.__taskStateStore.setState(s => ({ timelines: { ...s.timelines, a: [...s.timelines.a, u, a] } })), user('nav:incremental-new', '实时补充的唯一用户消息'), reply('nav:incremental-ai', '新增助手不是我的消息'))
    await until(() => evaluate(() => document.querySelectorAll('.message-nav-item').length === 62), '新增 user 的索引实时更新')
    assert.equal((await state()).ids.at(-1), 'nav:incremental-new')
    await evaluate(() => window.__taskStateStore.setState(s => ({ timelines: { ...s.timelines, a: s.timelines.a.map(i => i.id === 'nav:incremental-new' ? { ...i, text: '更新后的用户摘要' } : i) } })))
    await until(() => evaluate(() => [...document.querySelectorAll('.message-nav-item')].some(e => e.dataset.messageId === 'nav:incremental-new' && e.textContent.includes('更新后的用户摘要'))), '同 id 内容更新同步摘要')
    assert.equal((await state()).ids.filter(id => id === 'nav:incremental-new').length, 1)
    await snap('incremental-user-index')
  })
  await test('宽窗/窄窗以及右侧文件面板开关均保持窄条贴对话右侧，弹层不越界或挤压正文', async () => {
    await seed()
    for (const [width, rightOpen] of [[1440, false], [980, false], [1280, true], [980, true]]) {
      win.setSize(width, 800)
      await evaluate(rightOpen => window.__taskStateStore.setState({ rightOpen, rightTab: 'files' }), rightOpen)
      await settle(); await open()
      const geometry = await evaluate(() => {
        const get = s => document.querySelector(s).getBoundingClientRect().toJSON()
        const p = document.querySelector('.message-nav-panel'), summary = document.querySelector('.message-nav-item:last-of-type .message-nav-summary')
        return { win: { w: innerWidth, h: innerHeight }, wrap: get('.task-main > .scroll-wrap'), nav: get('.message-navigator'), trigger: get('.message-nav-trigger'), popover: get('.message-nav-popover'), panel: get('.message-nav-panel'), scroller: get('.task-view .scroller'), column: get('.task-view .scroller .column'), panelOverflowX: p.scrollWidth - p.clientWidth, summary: { overflow: getComputedStyle(summary).overflow, whiteSpace: getComputedStyle(summary).whiteSpace, ellipsis: getComputedStyle(summary).textOverflow } }
      })
      snapshots.push({ tag: `layout-${width}-${rightOpen ? 'files' : 'chat'}`, geometry })
      assert.ok(geometry.trigger.width <= 40 && geometry.trigger.width >= 20, '折叠触发器是窄条')
      assert.ok(geometry.nav.right <= geometry.wrap.right + 1 && geometry.wrap.right - geometry.nav.right <= 20, '导航贴当前对话右侧')
      assert.ok(geometry.popover.left >= geometry.wrap.left - 1 && geometry.popover.right <= geometry.wrap.right + 1, '弹层限制在当前对话横向范围')
      assert.ok(geometry.popover.top >= geometry.wrap.top - 1 && geometry.popover.bottom <= geometry.wrap.bottom + 1, '弹层限制在对话纵向范围')
      assert.ok(geometry.popover.left >= 0 && geometry.popover.right <= geometry.win.w, '不出窗口')
      assert.ok(geometry.panelOverflowX <= 2, '长摘要不造成横向滚动')
      assert.deepEqual(geometry.summary, { overflow: 'hidden', whiteSpace: 'nowrap', ellipsis: 'ellipsis' })
      const openColumn = geometry.column
      await key('Escape'); await closed()
      const closedColumn = await evaluate(() => document.querySelector('.task-view .scroller .column').getBoundingClientRect().toJSON())
      assert.ok(Math.abs(openColumn.width - closedColumn.width) <= 1, '展开目录不能挤压正文宽度')
      await open(); await shot(`layout-${width}-${rightOpen ? 'files' : 'chat'}`)
      await click(TA); await move(TA)
    }
    fs.writeFileSync(path.join(reports, 'navigation-snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
  })
  await test('离线操作全部受控，消息导航不发送模型请求，原生输入可信且 renderer 无异常', async () => {
    assert.deepEqual(events.filter(e => e.kind === 'forbidden-operation'), [])
    assert.deepEqual(n.errors, [])
    assert.deepEqual(audits.flatMap(a => a.calls.filter(c => ['tasks:send', 'tasks:interrupt', 'perm:respond'].includes(c.channel))), [])
    assert.ok(n.inputs.filter(i => i.type === 'click' && i.trusted).length >= 12)
    assert.ok(n.inputs.filter(i => i.type === 'keydown' && i.trusted).length >= 10)
    assert.ok(n.inputs.some(i => i.type === 'wheel' && i.trusted && i.selector === PANEL && i.after.top < i.before.top))
  })
  fs.writeFileSync(path.join(reports, 'ipc-audit-by-test.json'), JSON.stringify(audits, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'hover-input.json'), JSON.stringify(hoverInputs, null, 2) + '\n')
  return n.finish({ version: process.env.DC_MESSAGE_NAV_VERSION, caveat: '真实 renderer/preload/store 的离线消息导航验收。普通消息夹具仅通过原始 store 注入数据；流式用例走真实 preload task:event → TimelineBuilder → store。无真实模型、SDK、网络或生产 main；未覆盖真实供应商、磁盘持久化和原生 macOS/Windows 标题栏。' })
}
module.exports = { runSuite }
