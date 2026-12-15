const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { clipboard } = require('electron')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function native(win, reports) {
  const wc = win.webContents, inputs = [], errors = [], tests = []
  wc.on('console-message', (_event, ...args) => { if (args.some(a => /Uncaught|Maximum update depth|Invalid hook|not a function|Cannot read properties/.test(String(a)))) errors.push(args.map(String)) })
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
  const settle = async () => { await sleep(100); await evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))) }
  async function record() {
    await until(() => evaluate(() => window.__contextStore?.getState().ready), '真实 store 初始化', 20000)
    await evaluate(() => {
      if (window.__contextRecorder) return
      window.__contextEvents = {}
      for (const type of ['click', 'contextmenu', 'keydown', 'input', 'paste']) document.addEventListener(type, e => { const event = { type: e.type, trusted: e.isTrusted, matched: !!window.__contextTarget?.contains(e.target), key: e.key, value: e.target?.value, label: e.target?.getAttribute?.('aria-label') }; window.__contextInput = event; window.__contextEvents[type] = event }, true)
      window.__contextRecorder = true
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
  async function click(selector, button = 'left') {
    const p = await evaluate(s => {
      const el = document.querySelector(s); if (!el) throw Error('Missing native target: ' + s)
      el.scrollIntoView({ block: 'nearest' })
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) throw Error('Not hittable: ' + s + ' ' + JSON.stringify(r.toJSON()))
      window.__contextTarget = el; window.__contextInput = null
      return { x, y }
    }, selector)
    const z = wc.getZoomFactor(), point = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : { button, clickCount: 1 }) })
    const event = await until(() => evaluate(type => window.__contextInput?.type === type && window.__contextInput.trusted && window.__contextInput.matched && window.__contextInput, button === 'right' ? 'contextmenu' : 'click'), '可信 ' + button + ' click: ' + selector)
    inputs.push({ selector, ...event }); await settle()
  }
  async function key(keyCode, modifiers = []) {
    await evaluate(() => { window.__contextEvents.keydown = null })
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    const event = await until(() => evaluate(() => window.__contextEvents.keydown?.trusted && window.__contextEvents.keydown), '可信键盘: ' + keyCode)
    inputs.push({ modifiers, ...event }); await settle()
  }
  async function text(selector, value, paste = false) {
    await click(selector); await key('a', ['control']); await key('Backspace')
    if (paste) { await clipboard.writeText(value); await key('v', ['control']); const event = await evaluate(() => window.__contextEvents.paste); assert.equal(event?.trusted, true, 'native trusted paste'); inputs.push(event) }
    else await wc.insertText(value)
    await settle()
    assert.equal(await evaluate(s => document.querySelector(s)?.value, selector), value)
    inputs.push({ type: paste ? 'paste' : 'insertText', selector, value })
  }
  async function pick(scope, pattern, flags = '') {
    return evaluate((scope, pattern, flags) => {
      const matches = [...document.querySelectorAll(scope)].filter(el => new RegExp(pattern, flags).test(el.querySelector('.pop-label')?.textContent || el.textContent || el.getAttribute('aria-label') || ''))
      if (matches.length !== 1) throw Error('Expected exactly one target: ' + scope + ' /' + pattern + '/; found ' + matches.length + ': ' + [...document.querySelectorAll(scope)].map(el => el.textContent).join(' | '))
      document.querySelectorAll('[data-context-pick]').forEach(el => el.removeAttribute('data-context-pick'))
      matches[0].setAttribute('data-context-pick', 'true')
      return '[data-context-pick="true"]'
    }, scope, pattern, flags)
  }
  async function clickText(scope, pattern, flags = '') { await click(await pick(scope, pattern, flags)) }
  async function shot(name) { fs.writeFileSync(path.join(reports, name + '.png'), (await wc.capturePage()).toPNG()) }
  async function test(name, fn) {
    const at = Date.now()
    try { await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - at }); console.log('通过 ' + name) }
    catch (error) {
      tests.push({ name, status: 'fail', durationMs: Date.now() - at, error: error.stack || String(error) }); console.error('失败 ' + name + '\n' + error.stack)
      await shot('failure-' + tests.length)
      fs.writeFileSync(path.join(reports, 'failure-' + tests.length + '.html'), await evaluate(() => document.documentElement.outerHTML))
    }
  }
  function finish(extra = {}) {
    fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(inputs, null, 2) + '\n')
    fs.writeFileSync(path.join(reports, 'renderer-errors.json'), JSON.stringify(errors, null, 2) + '\n')
    return { passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests, nativeInputs: inputs.length, electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Real production main/preload/renderer/CSS; only original store exposed for seeding; context/history/compact/recover IPC simulated; native trusted clicks/right-click/keys/paste; all external traffic and CLI blocked; temporary build/profile, production out untouched.', ...extra }
  }
  return { wc, inputs, errors, tests, evaluate, until, settle, record, reload, click, key, text, pick, clickText, shot, test, finish, sleep }
}
module.exports = { native }
