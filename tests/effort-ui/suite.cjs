const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { expandProjectForTask } = require('../helpers/sidebar.cjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function runSuite(win, reports, { fixture: f }) {
  const wc = win.webContents, tests = [], errors = [], geometries = []
  wc.on('console-message', (_event, ...args) => { if (args.some((a) => /Uncaught|Maximum update depth|Invalid hook/.test(String(a)))) errors.push(args.map(String)) })
  const evaluate = (fn, ...args) => wc.executeJavaScript(`(${fn.toString()})(...${JSON.stringify(args)})`, true)
  const until = async (fn, label, timeout = 3500) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return; await sleep(20) } throw Error('Timeout: ' + label) }
  const settle = async () => { await sleep(130); await evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))) }
  async function click(selector) {
    const p = await evaluate((selector) => {
      const el = document.querySelector(selector); if (!el) throw Error('Missing ' + selector)
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (r.width < 8 || r.height < 8 || !el.contains(document.elementFromPoint(x, y))) throw Error('Not hittable: ' + selector + JSON.stringify(r))
      window.__clickTarget = el; window.__trusted = false
      return { x, y }
    }, selector)
    const z = wc.getZoomFactor(), input = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    wc.sendInputEvent({ type: 'mouseMove', ...input }); wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...input }); wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...input })
    await until(() => evaluate(() => window.__trusted), 'native trusted click ' + selector); await settle()
  }
  async function key(keyCode, modifiers = []) {
    if (keyCode === 'Return') keyCode = 'Enter'
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
    else if (keyCode.length === 1 && !modifiers.includes('control') && !modifiers.includes('meta')) wc.sendInputEvent({ type: 'char', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); await settle()
  }
  const shot = async (name) => fs.writeFileSync(path.join(reports, name + '.png'), (await wc.capturePage()).toPNG())
  async function test(name, fn) { const start = Date.now(); try { await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log('通过 ' + name) } catch (e) { tests.push({ name, status: 'fail', error: e.stack || String(e) }); console.error('失败 ' + name + '\n' + e.stack); await shot('failure-' + tests.length); fs.writeFileSync(path.join(reports, 'failure-' + tests.length + '.html'), await evaluate(() => document.documentElement.outerHTML)); await evaluate(() => { document.activeElement?.blur(); window.__effortStore.setState({ toastMsg: null }) }); await key('Escape') } }
  const trigger = '.effort-select > button'
  const current = () => evaluate(() => { const s = window.__effortStore.getState(); return { view: s.view, id: s.activeId, draft: s.draft, tasks: s.tasks, errors: s.taskSettingsError, busy: s.taskSettingsBusy, settings: s.settings } })
  async function choose(label) { await click(trigger); const selector = await evaluate((label) => { const b = [...document.querySelectorAll('.effort-pop [role="menuitemradio"]')].find((b) => b.querySelector('.pop-label').textContent === label); if (!b) throw Error('Missing effort ' + label); b.dataset.pickEffort = 'true'; return '[data-pick-effort="true"]' }, label); await click(selector) }
  async function seed(view = 'task', opt = {}) {
    f.failure = ''; f.delay = 0; f.calls = []; f.tasks = [f.task('a', f.cwd, opt.effort || ''), f.task('b', f.cwd, 'medium')]
    if (opt.model) f.tasks[0].model = opt.model
    const models = f.models(f.cwd)
    await evaluate((view, tasks, models, cwd, options) => {
      const store = window.__effortStore, s = store.getState()
      document.documentElement.dataset.platform = options.platform || 'win32'
      store.setState({ ready: true, view, activeId: view === 'task' ? 'a' : null, tasks, draft: { cwd, model: options.model || 'capable', mode: 'default', effort: options.effort || '' }, app: { ...s.app, platform: options.platform || 'win32' }, settings: { ...s.settings, theme: 'dark', sidebarWidth: 288 }, models, modelsByCwd: { [cwd]: models }, taskSettingsBusy: {}, taskSettingsError: {}, timelines: {}, outputs: {}, info: {}, perms: [], bgTasks: [], services: [], preview: null, previewFull: false, rightOpen: false, rightTab: 'changes', settingsOpen: false, envOpen: false, findOpen: false, toastMsg: null, update: null })
      if (!window.__effortRecorder) { document.addEventListener('click', (e) => { window.__trusted = e.isTrusted && !!window.__clickTarget?.contains(e.target) }, true); window.__effortRecorder = true }
    }, view, f.tasks, models, f.cwd, opt)
    await settle(); await until(() => evaluate((s) => !!document.querySelector(s), trigger), 'Composer rendered')
  }
  await test('新任务默认继承，不新增全局强度设置；五档由实报能力提供', async () => {
    await seed('new'); assert.equal((await current()).draft.effort, '')
    await click(trigger)
    const menu = await evaluate(() => ({ labels: [...document.querySelectorAll('.effort-pop .pop-label')].map((e) => e.textContent), text: document.querySelector('.effort-pop').textContent }))
    assert.deepEqual(menu.labels, ['默认', '低', '中', '高', '更高（xhigh）', '最高（max）']); assert.match(menu.text, /不是费用上限/)
    await key('Escape'); await choose('高'); assert.equal((await current()).draft.effort, 'high'); assert.equal(f.calls.length, 0)
    assert.ok(!('defaultEffort' in (await current()).settings))
    await shot('new-task-effort')
  })
  await test('真实发送新任务携带任务级档位；返回新任务恢复默认', async () => {
    await click('textarea[aria-label="任务消息"]'); await wc.insertText('推理测试新任务'); await click('.composer .send')
    await until(() => Promise.resolve(f.calls.some((c) => c.channel === 'create')), 'create IPC')
    const c = f.calls.find((c) => c.channel === 'create'); assert.equal(c.effort, 'high'); assert.equal(c.model, 'capable')
    await key('n', ['control']); await until(async () => (await current()).view === 'new', 'Ctrl+N opens new task'); assert.equal((await current()).draft.effort || '', '')
  })
  await test('已有任务鼠标保存与任务B隔离；切换任务不串草稿', async () => {
    await seed(); await choose('低'); assert.equal(f.tasks[0].effort, 'low'); assert.equal(f.tasks[1].effort, 'medium')
    await click('textarea'); await wc.insertText('A 未发送草稿')
    await expandProjectForTask({ evaluate, click, taskId: 'b', storeKey: '__effortStore' })
    await click('.task-row[aria-label="任务：测试任务 b"]'); await until(async () => (await current()).id === 'b', 'task B')
    assert.equal(await evaluate(() => document.querySelector('textarea').value), '')
    await choose('最高（max）'); assert.equal(f.tasks.find((t) => t.id === 'b').effort, 'max')
    await click('.task-row[aria-label="任务：测试任务 a"]'); assert.equal(await evaluate(() => document.querySelector('textarea').value), 'A 未发送草稿')
    assert.match(await evaluate((s) => document.querySelector(s).textContent, trigger), /低/)
  })
  await test('保存失败保留真实原值并持续显示错误；成功重试消除错误', async () => {
    await seed('task', { effort: 'low' }); f.failure = '组织策略拒绝该档位'
    await choose('高'); assert.equal((await current()).tasks[0].effort, 'low'); assert.match(await evaluate(() => document.querySelector('[role="alert"]').textContent), /组织策略拒绝/)
    await sleep(2300); assert.ok(await evaluate(() => !!document.querySelector('.composer-setting-status.error')))
    f.failure = ''; await choose('中'); assert.equal((await current()).tasks[0].effort, 'medium'); assert.equal(await evaluate(() => !!document.querySelector('.composer-setting-status.error')), false)
  })
  await test('保存中禁止发送；保存期间点击另一个任务不误改目标', async () => {
    await seed(); f.delay = 900; await click('textarea'); await wc.insertText('等待设置保存')
    await choose('高'); assert.equal(await evaluate(() => document.querySelector('.composer .send').disabled), true)
    await expandProjectForTask({ evaluate, click, taskId: 'b', storeKey: '__effortStore' })
    await click('.task-row[aria-label="任务：测试任务 b"]'); assert.equal((await current()).id, 'b')
    await sleep(900); assert.equal(f.tasks[0].effort, 'high'); assert.equal(f.tasks[1].effort, 'medium'); assert.equal(f.calls.some((c) => c.channel === 'send'), false)
  })
  await test('菜单键盘方向键、Home/End、Enter、Escape恢复焦点且不发送消息', async () => {
    await seed(); await click(trigger); await key('End'); await key('Return')
    assert.equal(f.tasks[0].effort, 'max'); assert.equal(f.calls.filter((c) => c.channel === 'send').length, 0)
    assert.equal(await evaluate((s) => document.activeElement === document.querySelector(s), trigger), true)
    await key('Down'); await key('Home'); await key('Down'); await key('Return'); assert.equal(f.tasks[0].effort, 'low')
    await key('Up'); await key('Escape'); assert.equal(await evaluate(() => !!document.querySelector('.effort-pop')), false)
    assert.equal(await evaluate((s) => document.activeElement === document.querySelector(s), trigger), true)
  })
  await test('Enter发送与Shift+Enter换行不回归，输入法合成Enter不发送', async () => {
    await seed(); await click('textarea'); await key('a', []); await key('Return', ['shift']); await wc.insertText('第二行')
    assert.match(await evaluate(() => document.querySelector('textarea').value), /\n第二行/); assert.equal(f.calls.length, 0)
    await evaluate(() => document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true }))); assert.equal(f.calls.length, 0)
    await key('Return'); assert.equal(f.calls.filter((c) => c.channel === 'send').length, 1)
  })
  for (const model of ['unsupported', 'unknown', 'arbitrary-custom-id']) await test(`${model} 不虚标支持；只有默认可选且解释准确`, async () => {
    await seed('task', { model, effort: 'high' }); await click(trigger)
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.effort-pop .pop-label')].map((e) => e.textContent)), ['默认'])
    assert.match(await evaluate(() => document.querySelector('.effort-pop').textContent), model === 'unsupported' ? /不支持/ : /未报告/)
    await click('.effort-pop [role="menuitemradio"]'); assert.equal(f.tasks[0].effort, '')
  })
  await test('精确 resolved 模型映射可用，未知前缀不作能力推断', async () => {
    await seed('task', { model: 'gateway-exact-id' }); await choose('更高（xhigh）'); assert.equal(f.tasks[0].effort, 'xhigh')
  })
  await test('模型切换从权威任务列表刷新并明确显示恢复默认', async () => {
    await seed('task', { effort: 'high' }); await click('.composer-left .pop-wrap:has(.model-chip) > button')
    const selector = await evaluate(() => { const e = [...document.querySelectorAll('.pop-item')].find((b) => b.querySelector('.model-label')?.textContent === 'unsupported'); if (!e) throw Error('missing unsupported model'); e.dataset.chooseModel = 'true'; return '[data-choose-model="true"]' })
    await click(selector); assert.equal((await current()).tasks[0].model, 'unsupported'); assert.equal((await current()).tasks[0].effort, '')
  })
  await test('任务设置重载后从任务元数据恢复，不依赖控件临时状态', async () => {
    await seed('task', { effort: 'medium' }); await choose('最高（max）'); await wc.reload(); await until(() => evaluate(() => !!window.__effortStore?.getState().ready), 'renderer reload')
    await evaluate(() => window.__effortStore.getState().openTask('a')); await settle(); assert.match(await evaluate((s) => document.querySelector(s).textContent, trigger), /最高/)
  })
  await test('目录A迟到请求和推送不污染目录B的能力', async () => {
    await seed(); const b = '/tmp/effort-project-b'; f.tasks[1].cwd = b; f.tasks[1].home = b; f.tasks[1].group = b; f.tasks[1].effort = ''
    f.modelDelay[f.cwd] = 700
    await evaluate((tasks, a, b) => { const s = window.__effortStore; s.setState({ tasks }); void s.getState().loadModels(a, true); void s.getState().openTask('b') }, f.tasks, f.cwd, b)
    await settle(); await sleep(800); await click(trigger)
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.effort-pop .pop-label')].map((e) => e.textContent)), ['默认', '低'])
    await key('Escape'); wc.send('models:update', f.models(f.cwd)); await settle(); await click(trigger)
    assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.effort-pop .pop-label')].map((e) => e.textContent)), ['默认', '低']); await key('Escape')
    delete f.modelDelay[f.cwd]
  })
  await test('同目录真实会话推送优先于迟到探测，缺失cwd推送不能污染能力', async () => {
    await seed(); f.modelDelay[f.cwd] = 650
    await evaluate((cwd) => { void window.__effortStore.getState().loadModels(cwd, true) }, f.cwd)
    await sleep(100); const real = f.models(f.cwd); real.models.find((m) => m.value === 'capable').supportedEffortLevels = ['high']
    wc.send('models:update', real); await sleep(800)
    const unscoped = f.models(f.cwd); delete unscoped.cwd; wc.send('models:update', unscoped); await settle()
    await click(trigger); assert.deepEqual(await evaluate(() => [...document.querySelectorAll('.effort-pop .pop-label')].map((e) => e.textContent)), ['默认', '高']); await key('Escape')
    delete f.modelDelay[f.cwd]
  })
  await test('运行中及等待确认时只保存下一条设置，不发送/中断当前轮；Tab关闭菜单', async () => {
    for (const state of ['running', 'waiting']) {
      await seed(); f.tasks[0].state = state
      await evaluate((state) => window.__effortStore.setState((s) => ({ tasks: s.tasks.map((t) => t.id === 'a' ? { ...t, state } : t) })), state)
      await settle(); await choose('低'); assert.equal(f.tasks[0].state, state); assert.deepEqual(f.calls.map((c) => c.channel), ['setEffort'])
      await click(trigger); await key('Tab'); assert.equal(await evaluate(() => !!document.querySelector('.effort-pop')), false)
      assert.equal(await evaluate(() => !!document.querySelector('.send.stop')), true)
    }
  })
  for (const platform of ['win32', 'darwin']) for (const zoom of [1, 1.25]) await test(`${platform} 最小窗口 ${zoom * 100}% 长模型名、窄侧栏、右面板下工具栏和菜单可真实点击`, async () => {
    wc.setZoomFactor(zoom); win.setSize(980, 620); await seed('task', { platform, model: 'long-model-name-' + 'x'.repeat(90) })
    await evaluate(() => window.__effortStore.setState((s) => ({ settings: { ...s.settings, sidebarWidth: 460 }, rightOpen: true, rightTab: 'plan' }))); await settle()
    await click(trigger)
    const g = await evaluate(() => {
      const selectors = ['.composer', '.composer-bar', '.composer-left', '.composer-right', '.effort-select > button', '.composer .send', '.effort-pop']
      return { width: innerWidth, height: innerHeight, controls: selectors.map((s) => { const e = document.querySelector(s), r = e.getBoundingClientRect(); return { selector: s, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, scrollWidth: e.scrollWidth, clientWidth: e.clientWidth } }) }
    })
    for (const r of g.controls) { assert.ok(r.left >= -1 && r.right <= g.width + 1, r.selector + ' horizontally clipped: ' + JSON.stringify(r)); assert.ok(r.top >= -1 && r.bottom <= g.height + 1, r.selector + ' vertically clipped: ' + JSON.stringify(r)); assert.ok(r.scrollWidth <= r.clientWidth + 2, r.selector + ' overflows') }
    geometries.push({ platform, zoom, geometry: g }); await shot(`${platform}-minimum-${zoom}`); await key('Escape'); await choose('低')
  })
  wc.setZoomFactor(1); win.setSize(1280, 800)
  await test('无渲染异常，所有真实交互均走产品组件和预加载', async () => { assert.deepEqual(errors, []) })
  fs.writeFileSync(path.join(reports, 'geometry.json'), JSON.stringify(geometries, null, 2) + '\n')
  return { passed: tests.filter((t) => t.status === 'pass').length, failed: tests.filter((t) => t.status === 'fail').length, tests, electron: process.versions.electron, chromium: process.versions.chrome, caveat: 'Linux Electron真实可信输入；Win/mac仅产品CSS分支。任务IPC受控离线夹具；真实SDK由tests/effort单独验证。生产out不变。' }
}
module.exports = { runSuite }
