const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function native(win, reports) {
  const wc = win.webContents, inputs = [], errors = [], tests = []
  wc.on('console-message', (_e, ...args) => { if (args.some(a => /Uncaught|Maximum update depth|Invalid hook|not a function|Cannot read properties/.test(String(a)))) errors.push(args.map(String)) })
  async function evaluate(fn, ...args) {
    const result = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!result.ok) throw Error(result.error)
    return result.value
  }
  async function until(fn, label, timeout = 5000) {
    const end = Date.now() + timeout
    while (Date.now() < end) { const value = await fn(); if (value) return value; await sleep(25) }
    throw Error('Timeout: ' + label)
  }
  const settle = async () => { await sleep(90); await evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))) }
  async function record() {
    await until(() => evaluate(() => window.__taskStateStore?.getState().ready), '原始store完成真实初始化', 20000)
    await evaluate(() => {
      if (window.__stateUIRecorder) return
      window.__stateUIEvents = {}
      for (const type of ['click', 'contextmenu', 'keydown', 'input']) document.addEventListener(type, e => { const event = { type: e.type, trusted: e.isTrusted, matched: !!window.__stateUITarget?.contains(e.target), key: e.key, value: e.target?.value, label: e.target?.getAttribute?.('aria-label') }; window.__stateUIInput = event; window.__stateUIEvents[type] = event }, true)
      document.addEventListener('wheel', e => { window.__stateUIEvents.wheel = { type: e.type, trusted: e.isTrusted, matched: !!window.__stateUITarget?.contains(e.target), deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode } }, { capture: true, passive: true })
      window.__stateUIRecorder = true
    })
    await settle()
  }
  async function reload() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { wc.removeListener('did-finish-load', done); reject(Error('renderer reload timeout')) }, 20000)
      const done = () => { clearTimeout(timer); resolve() }
      wc.once('did-finish-load', done); wc.reload()
    })
    await record()
  }
  async function click(selector) {
    // Preparing an offscreen hit can trigger production scroll effects/page controls.
    // Let that layout finish before deriving native coordinates; activation is still native.
    await evaluate(s => { const el = document.querySelector(s); if (!el) throw Error('Missing native target: ' + s); el.scrollIntoView({ block: 'nearest' }) }, selector)
    await sleep(250); await settle()
    const p = await evaluate(s => {
      const el = document.querySelector(s); if (!el) throw Error('Missing native target: ' + s)
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) throw Error('Not hittable: ' + s + ' ' + JSON.stringify(r.toJSON()))
      window.__stateUITarget = el; window.__stateUIInput = null
      return { x, y }
    }, selector)
    const z = wc.getZoomFactor(), point = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : { button: 'left', clickCount: 1 }) })
    const event = await until(() => evaluate(() => window.__stateUIInput?.type === 'click' && window.__stateUIInput.trusted && window.__stateUIInput.matched && window.__stateUIInput), '可信Chromium click: ' + selector)
    inputs.push({ selector, ...event }); await settle()
  }
  async function wheel(selector, deltaY, options = {}) {
    const target = await evaluate(s => {
      const el = document.querySelector(s); if (!el) throw Error('Missing native wheel target: ' + s)
      // Do not scrollIntoView or assign scrollTop: only the native wheel may move this history.
      const r = el.getBoundingClientRect(), x = r.x + el.clientWidth / 2, y = r.y + el.clientHeight / 2
      if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) throw Error('Not hittable wheel target: ' + s + ' ' + JSON.stringify(r.toJSON()))
      window.__stateUITarget = el; window.__stateUIEvents.wheel = null
      return { x, y, before: { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }, rect: r.toJSON(), overflowY: getComputedStyle(el).overflowY, hit: document.elementFromPoint(x, y)?.className }
    }, selector)
    const z = wc.getZoomFactor(), point = { x: Math.round(target.x * z), y: Math.round(target.y * z) }
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseWheel', ...point, deltaX: 0, deltaY, canScroll: true })
    const event = await until(() => evaluate(() => window.__stateUIEvents.wheel?.trusted && window.__stateUIEvents.wheel.matched && window.__stateUIEvents.wheel), '可信Chromium wheel: ' + selector)
    await settle()
    await until(async () => {
      const position = await evaluate(s => { const el = document.querySelector(s); return { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight } }, selector)
      const moved = Math.sign(position.top - target.before.top) === -Math.sign(deltaY)
      const boundary = options.allowBoundary && (deltaY > 0 && position.top <= 2 || deltaY < 0 && position.height - position.client - position.top <= 2)
      return (moved || boundary) && position
    }, '原生滚轮实际移动目标滚动容器: ' + selector)
    // Chromium animates a wheel across frames. A first displacement is not completion;
    // snapshot only after 200ms of stable actual position, without setting scrollTop.
    let lastTop, unchangedSince = Date.now()
    const after = await until(async () => {
      const position = await evaluate(s => { const el = document.querySelector(s); return { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight } }, selector)
      if (position.top !== lastTop) { lastTop = position.top; unchangedSince = Date.now() }
      return Date.now() - unchangedSince >= 200 && position
    }, '原生滚轮动画真实结束: ' + selector)
    const input = { selector, ...event, nativeDeltaY: deltaY, point, ...target, after, allowBoundary: !!options.allowBoundary, actualTopDelta: after.top - target.before.top }
    inputs.push(input)
    // Electron's native wheel sign is opposite to the DOM WheelEvent sign.
    assert.equal(Math.sign(event.deltaY), -Math.sign(deltaY), '原生滚轮转换为预期DOM方向')
    return input
  }
  async function key(keyCode, modifiers = []) {
    await evaluate(() => { window.__stateUIEvents.keydown = null })
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    const event = await until(() => evaluate(() => window.__stateUIEvents.keydown?.trusted && window.__stateUIEvents.keydown), '可信键盘: ' + keyCode)
    inputs.push({ modifiers, ...event }); await settle()
  }
  async function append(value) {
    await evaluate(() => { window.__stateUIEvents.input = null })
    await wc.insertText(value)
    const event = await until(() => evaluate(() => window.__stateUIEvents.input?.trusted && window.__stateUIEvents.input), '可信原生文字输入')
    inputs.push({ insertion: value, ...event }); await settle()
  }
  async function text(selector, value) {
    await click(selector); await key('a', [process.platform === 'darwin' ? 'meta' : 'control']); await key('Backspace')
    await append(value)
    assert.equal(await evaluate(s => document.querySelector(s)?.value, selector), value)
  }
  async function clickText(scope, pattern) {
    const target = await evaluate((scope, pattern) => {
      const matches = [...document.querySelectorAll(scope)].filter(el => new RegExp(pattern).test(el.textContent))
      if (matches.length !== 1) throw Error('Expected exactly one target: ' + scope + ' /' + pattern + '/; found ' + matches.length)
      document.querySelectorAll('[data-state-ui-pick]').forEach(el => el.removeAttribute('data-state-ui-pick'))
      matches[0].setAttribute('data-state-ui-pick', 'true'); return '[data-state-ui-pick="true"]'
    }, scope, pattern)
    await click(target)
  }
  async function shot(name) { fs.writeFileSync(path.join(reports, name + '.png'), (await wc.capturePage()).toPNG()) }
  async function test(name, fn) {
    const at = Date.now()
    try { await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - at }); console.log('通过 ' + name) }
    catch (error) {
      const entry = { name, status: 'fail', durationMs: Date.now() - at, error: error.stack || String(error) }; tests.push(entry); console.error('失败 ' + name + '\n' + entry.error)
      try { await shot('failure-' + tests.length); fs.writeFileSync(path.join(reports, 'failure-' + tests.length + '.html'), await evaluate(() => document.documentElement.outerHTML)) } catch (e) { entry.captureError = String(e) }
    }
  }
  function finish(extra = {}) {
    fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(inputs, null, 2) + '\n')
    fs.writeFileSync(path.join(reports, 'renderer-errors.json'), JSON.stringify(errors, null, 2) + '\n')
    return { passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests, nativeInputs: inputs.length, electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Original production renderer/CSS/store/preload, offline custom Electron main and mock IPC; no production engine/SDK/CLI or network. Test build only appends original store handle. Trusted native inputs, explicit controlled send/list promises and task:state pushes.', ...extra }
  }
  return { wc, inputs, errors, tests, evaluate, until, settle, record, reload, click, wheel, key, text, append, clickText, shot, test, finish, sleep }
}
module.exports = { native }
