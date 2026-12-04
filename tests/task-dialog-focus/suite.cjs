'use strict'
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const reportDir = process.env.FOCUS_REPORT
if (!reportDir || !process.env.FOCUS_USER_DATA || !process.env.FOCUS_BUILD) throw new Error('Run through run.mjs to enforce isolation')
app.setPath('userData', process.env.FOCUS_USER_DATA)
app.setPath('sessionData', path.join(process.env.FOCUS_USER_DATA, 'session'))
for (const flag of ['disable-gpu', 'disable-background-networking', 'disable-component-update', 'no-first-run', 'disable-sync']) app.commandLine.appendSwitch(flag)
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost')
const reports = [], network = [], consoleErrors = []
let win, currentScenario
const by = id => `[data-testid="${id}"]`
const title = by('task-title-input'), project = by('new-task-project'), dialog = by('dialog-new')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function evaluate(fn, ...args) {
  const result = await win.webContents.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`)
  if (!result.ok) throw new Error(result.error)
  return result.value
}
async function until(fn, label, timeout = 6000) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(25) }
  throw new Error(`Timeout: ${label}; last=${JSON.stringify(last)}`)
}
function key(keyCode, modifiers = []) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}
async function click(selector) {
  const point = await evaluate(selector => {
    const el = document.querySelector(selector)
    if (!el || el.disabled) throw new Error(`Missing/disabled: ${selector}`)
    el.scrollIntoView({ block: 'nearest' })
    const r = el.getBoundingClientRect(), x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
    if (!r.width || !r.height || !el.contains(document.elementFromPoint(x, y))) throw new Error(`Hidden/covered: ${selector}`)
    return { x, y }
  }, selector)
  win.webContents.sendInputEvent({ type: 'mouseMove', ...point })
  win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
  win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  await sleep(50)
}
const active = () => evaluate(() => ({ tag: document.activeElement?.tagName, testid: document.activeElement?.getAttribute('data-testid'), label: document.activeElement?.getAttribute('aria-label'), text: document.activeElement?.textContent?.slice(0, 60) }))
const has = selector => evaluate(selector => !!document.querySelector(selector), selector)
const value = () => evaluate(selector => document.querySelector(selector)?.value, title)
const stats = () => evaluate(() => window.focusFixture.stats())
const calls = method => evaluate(method => window.focusFixture.calls.filter(call => call.method === method), method)
async function focused(selector, message = selector) {
  const info = await active()
  assert.equal(await evaluate(selector => document.activeElement === document.querySelector(selector), selector), true, `${message}; actual=${JSON.stringify(info)}`)
}
async function refreshes(count = 2) {
  const start = await stats()
  await until(async () => (await stats()).attentionReads >= start.attentionReads + count, `${count} actual 900ms product attention refreshes`, count * 1000 + 3000)
  await sleep(100) // allow React effect after the real asynchronous bridge response
  return { before: start, after: await stats() }
}
async function open(trigger = by('new-task')) {
  await click(trigger)
  await until(() => has(dialog), 'new task dialog')
  await sleep(60)
}
async function type(text, delay = 35) {
  for (const character of text) { await win.webContents.insertText(character); await sleep(delay) }
}
async function replace(text) {
  await click(title)
  const start = await evaluate(() => window.focusEvents.length)
  key('A', ['control']); key('Backspace')
  // sendInputEvent 排队后立即返回；insertText 走另一通道。等待真实退格送达，
  // 避免高负载下首字先写入、随后被测试自己的退格键删除。
  await until(() => evaluate((start, selector) => window.focusEvents.slice(start).some(e => e.kind === 'keydown' && e.key === 'Backspace' && e.trusted) && document.querySelector(selector)?.value === '', start, title), 'native Backspace delivered before insertion')
  await type(text)
}
async function fresh() {
  await win.loadFile(process.env.FOCUS_BUILD)
  await until(() => evaluate(() => !document.querySelector('[data-testid="new-task"]')?.disabled && !!window.focusFixture), 'fixture ready')
  await sleep(80)
  await evaluate(() => {
    window.focusEvents = []
    for (const kind of ['focusin', 'focusout', 'click', 'input', 'keydown', 'compositionstart', 'compositionupdate', 'compositionend']) {
      document.addEventListener(kind, event => window.focusEvents.push({
        kind, at: performance.now(), trusted: event.isTrusted, target: event.target?.getAttribute?.('data-testid'),
        tag: event.target?.tagName, key: event.key, composing: event.isComposing, data: event.data,
        value: event.target?.value, active: document.activeElement?.getAttribute?.('data-testid'),
        attentionReads: window.focusFixture.stats().attentionReads
      }), true)
    }
  })
}
async function capture(name) {
  const state = await evaluate(() => ({
    active: { tag: document.activeElement?.tagName, testid: document.activeElement?.getAttribute('data-testid'), html: document.activeElement?.outerHTML },
    title: document.querySelector('[data-testid="task-title-input"]')?.value,
    events: window.focusEvents, calls: window.focusFixture.calls, stats: window.focusFixture.stats()
  }))
  fs.writeFileSync(path.join(reportDir, `${name}.trace.json`), JSON.stringify(state, null, 2) + '\n')
  return state
}
async function scenario(id, name, action) {
  currentScenario = id
  const start = Date.now()
  let result = { id, name, passed: false }
  try {
    await fresh()
    const details = await action()
    const events = await evaluate(() => window.focusEvents)
    // CDP's commit path emits an untrusted compositionend in Electron 45; unlike
    // click/input/keydown/start, that flag is not a reliable driver-origin signal.
    const interactions = events.filter(event => ['click', 'input', 'keydown', 'compositionstart'].includes(event.kind))
    assert.ok(interactions.length > 0 && interactions.every(event => event.trusted), 'All exercised input/click/key/compositionstart events are native trusted events')
    assert.equal((await calls('FORBIDDEN')).length, 0, 'No file/provider/terminal operation')
    result = { ...result, passed: true, details }
    console.log('PASS', id, name)
  } catch (error) {
    result.error = error.stack || String(error)
    console.log('FAIL', id, error.message)
    try {
      fs.writeFileSync(path.join(reportDir, `${id}.failure.png`), (await win.webContents.capturePage()).toPNG())
      fs.writeFileSync(path.join(reportDir, `${id}.failure.html`), await evaluate(() => document.documentElement.outerHTML))
    } catch (captureError) { result.captureError = String(captureError) }
  }
  try { result.evidence = await capture(id) } catch (error) { result.evidenceError = String(error) }
  result.ms = Date.now() - start
  reports.push(result)
}
async function main() {
  win = new BrowserWindow({ width: 1440, height: 1000, show: true, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } })
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    const allowed = details.url.startsWith('file:') || details.url.startsWith('data:') || details.url === 'about:blank'
    if (!allowed) network.push({ scenario: currentScenario, url: details.url })
    callback({ cancel: !allowed })
  })
  win.webContents.on('will-navigate', (event, url) => { if (!url.startsWith('file:')) event.preventDefault() })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 2) consoleErrors.push({ scenario: currentScenario, level, message }) })
  win.webContents.debugger.attach('1.3')

  await scenario('open-name', '打开新建弹窗后任务名称获焦，所属项目不能抢焦', async () => {
    await open(); await focused(title, 'Name must own initial focus')
    const polling = await refreshes(2); await focused(title, 'Name retains focus over background refresh')
    return { polling }
  })
  await scenario('continuous-input', '名称原生连续输入包含中文，跨至少三次后台刷新不丢字不抢焦', async () => {
    await open(); await click(title)
    let expected = ''
    const rounds = []
    for (const fragment of ['Focus-', '连续中文-', '完整名称']) {
      await type(fragment); expected += fragment
      rounds.push(await refreshes(1))
      await focused(title, 'Typing target must not drift after refresh')
      assert.equal(await value(), expected, 'Full draft preserved, without truncation or replacement')
    }
    return { expected, rounds }
  })
  await scenario('ime-composition', 'CDP 真 Chromium 中文 composition 跨刷新后提交，名称保持完整', async () => {
    await open(); await replace('IME-')
    await win.webContents.debugger.sendCommand('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 })
    await until(() => evaluate(() => window.focusEvents.some(e => e.kind === 'compositionstart' && e.target === 'task-title-input' && e.trusted)), 'trusted native compositionstart')
    const polling = await refreshes(2)
    await focused(title, 'Composition focus cannot be stolen')
    assert.equal((await calls('newTask')).length, 0, 'Composition alone must never create a task')
    await win.webContents.debugger.sendCommand('Input.insertText', { text: '中文' })
    await until(() => evaluate(() => window.focusEvents.some(e => e.kind === 'compositionend' && e.target === 'task-title-input')), 'CDP commit compositionend')
    await type('-结束')
    assert.equal(await value(), 'IME-中文-结束')
    const compositionEvents = await evaluate(() => window.focusEvents.filter(e => e.kind.startsWith('composition')))
    assert.ok(compositionEvents.some(e => e.kind === 'compositionupdate' && e.trusted && e.data === '中文'))
    return { polling, compositionEvents, nativeIme: 'CDP Input.imeSetComposition + Input.insertText; trusted compositionstart/update and composing input. CDP commit compositionend may be isTrusted=false in this Electron; no JS event dispatch; not OS candidate UI.' }
  })
  await scenario('explicit-project-radio', '用户主动选择项目与目录单选框后，后台刷新尊重其焦点', async () => {
    await open(); await replace('尊重显式选择')
    await click(project); key('End'); key('Enter'); await sleep(100)
    assert.equal(await evaluate(selector => document.querySelector(selector).value, project), 'beta')
    await focused(project); const projectPolling = await refreshes(2); await focused(project)
    await click(by('new-task-root'))
    assert.equal(await evaluate(() => document.querySelector('[data-testid="new-task-root"]').checked), true)
    const radioPolling = await refreshes(2); await focused(by('new-task-root'))
    assert.equal(await value(), '尊重显式选择')
    return { projectPolling, radioPolling }
  })
  await scenario('explicit-checkbox', '真实移除确认 checkbox 的显式勾选与焦点跨后台刷新保留', async () => {
    await click('[data-task-id="running-task"] [data-testid="task-select"]')
    await until(() => evaluate(() => document.querySelector('[data-testid="chat-status"]')?.textContent !== '读取中' && !!document.querySelector('[data-testid="chat-pane"]')), 'active fixture task loaded')
    await click('[data-task-id="running-task"] [data-testid="task-menu"]'); await click(by('task-remove'))
    await until(() => has(by('remove-stop-confirm')), 'real product checkbox')
    await click(by('remove-stop-confirm'))
    const polling = await refreshes(2); await focused(by('remove-stop-confirm'))
    assert.equal(await evaluate(() => document.querySelector('[data-testid="remove-stop-confirm"]').checked), true)
    assert.equal((await calls('stop')).length, 0); assert.equal((await calls('removeTask')).length, 0)
    return { polling, note: 'New-task directory controls are radios; checkbox is covered in the real remove-task dialog without confirming removal.' }
  })
  await scenario('tab-boundaries', 'Tab 与 Shift+Tab 在弹窗首尾双向闭环，不能逃到背景', async () => {
    await open()
    await click(title); key('Tab', ['shift']); await sleep(50)
    // Walk to first focusable through native keys; do not programmatically call focus().
    const first = '[role="dialog"] .modal-head button'
    for (let i = 0; i < 12 && !(await evaluate(selector => document.activeElement === document.querySelector(selector), first)); i++) { key('Tab', ['shift']); await sleep(25) }
    await focused(first, 'First focusable boundary reachable')
    key('Tab', ['shift']); await sleep(50); await focused(by('dialog-submit'), 'Shift+Tab wraps first to last')
    key('Tab'); await sleep(50); await focused(first, 'Tab wraps last to first')
    for (let i = 0; i < 12; i++) {
      key('Tab'); await sleep(25)
      assert.ok(await evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), 'Tab stays in modal')
    }
    for (let i = 0; i < 12; i++) {
      key('Tab', ['shift']); await sleep(25)
      assert.ok(await evaluate(() => !!document.activeElement?.closest('[role="dialog"]')), 'Shift+Tab stays in modal')
    }
    return { forwardSteps: 12, backwardSteps: 12 }
  })
  for (const mode of ['cancel', 'escape']) {
    await scenario(`restore-${mode}`, `${mode === 'cancel' ? '取消按钮' : 'Esc'}关闭后还焦到原始打开按钮，且没有创建任务`, async () => {
      const trigger = mode === 'cancel' ? by('new-task') : by('home-new-task')
      await open(trigger); await click(title); await type('不应创建')
      const polling = await refreshes(2)
      if (mode === 'cancel') await click('[role="dialog"] .modal-foot button[type="button"]')
      else key('Escape')
      await until(async () => !(await has(dialog)), 'closed dialog')
      await focused(trigger, 'Focus restored to original invoker after multiple refreshes')
      assert.equal((await calls('newTask')).length, 0)
      return { polling }
    })
  }
  await scenario('create-once', '完整中英文任务名仅创建一次，重复 Enter/点击和 busy 刷新不能重复提交', async () => {
    await open(); await replace('唯一创建-完整中文-Focus-123')
    const polling = await refreshes(2)
    await focused(title); assert.equal(await value(), '唯一创建-完整中文-Focus-123')
    await click(by('dialog-submit'))
    await until(async () => (await stats()).pendingCreate, 'held fixture create')
    key('Enter'); key('Enter'); await sleep(60)
    // Real mouse input even while disabled, without any DOM click()/submit().
    const p = await evaluate(() => { const r = document.querySelector('[data-testid="dialog-submit"]').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } })
    for (let i = 0; i < 2; i++) {
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...p })
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...p })
    }
    const busyPolling = await refreshes(2)
    assert.equal((await calls('newTask')).length, 1, 'Exactly one bridge create while pending')
    const creation = (await calls('newTask'))[0]
    assert.deepEqual({ title: creation.title, projectId: creation.projectId, isolated: creation.isolated }, { title: '唯一创建-完整中文-Focus-123', projectId: 'alpha', isolated: true })
    await evaluate(() => window.focusFixture.releaseCreate())
    await until(async () => !(await has(dialog)), 'successful create closes modal')
    await until(() => has('[data-task-id="created-1"] [data-testid="task-select"]'), 'created task in real product sidebar')
    assert.equal((await calls('newTask')).length, 1)
    assert.equal(await evaluate(() => document.querySelector('[data-task-id="created-1"] .task-label').textContent), '唯一创建-完整中文-Focus-123')
    return { polling, busyPolling, creation }
  })
}
let fatal
app.whenReady().then(main).catch(error => { fatal = error.stack || String(error); console.error(fatal) }).finally(() => {
  const failed = reports.filter(item => !item.passed).length
  const result = {
    schemaVersion: 1, label: process.env.FOCUS_LABEL, finishedAt: new Date().toISOString(),
    status: fatal ? 'ERROR' : failed || network.length ? 'FAIL' : 'PASS',
    electron: process.versions.electron, chromium: process.versions.chrome,
    summary: { total: reports.length, passed: reports.length - failed, failed, blockedNetworkAttempts: network.length },
    fatal, scenarios: reports, blockedNetwork: network, consoleErrors,
    scope: 'Real Electron + production App renderer, memory bridge. No product main/preload, filesystem creation, accounts, providers or OS IME candidate panel.'
  }
  fs.writeFileSync(path.join(reportDir, 'results.json'), JSON.stringify(result, null, 2) + '\n')
  console.log(`${result.status}: ${result.summary.passed}/${result.summary.total}; blocked network attempts=${network.length}`)
  app.exit(fatal ? 2 : result.status === 'PASS' ? 0 : 1)
})
