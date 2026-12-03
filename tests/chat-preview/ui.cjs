const assert = require('node:assert/strict')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
function createUi(win) {
  const wc = win.webContents
  async function evaluate(fn, ...args) {
    const result = await wc.executeJavaScript(`(async () => { try { return { ok: true, value: await (${fn.toString()})(...${JSON.stringify(args)}) } } catch (error) { return { ok: false, error: error.stack || String(error) } } })()`, true)
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  async function until(fn, message, timeout = 6500) {
    const end = Date.now() + timeout
    let last
    while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(35) }
    throw new Error(`Timeout: ${message}; last=${JSON.stringify(last)}`)
  }
  const call = (method, ...args) => evaluate((method, args) => window.desk[method](...args), method, args)
  const chat = (method, ...args) => evaluate((method, args) => window.desk.chat[method](...args), method, args)
  const extras = (method, ...args) => evaluate((method, args) => window.desk.extras[method](...args), method, args)
  async function click(selector) {
    const point = await evaluate((selector) => {
      const element = document.querySelector(selector)
      if (!element) throw new Error(`Missing real UI control ${selector}`)
      element.scrollIntoView({ block: 'nearest' })
      const r = element.getBoundingClientRect()
      const point = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      const hit = document.elementFromPoint(point.x, point.y)
      if (r.width <= 0 || r.height <= 0 || !hit || !element.contains(hit)) throw new Error(`Hidden/covered control ${selector}: ${hit?.outerHTML.slice(0, 200)}`)
      return point
    }, selector)
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  }
  async function locate(selectors, names = [], tag = 'button') {
    return until(() => evaluate((selectors, names, tag) => {
      const visible = (element) => { const r = element.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !element.hidden }
      for (const selector of selectors) { const element = [...document.querySelectorAll(selector)].find(visible); if (element) return selector }
      const found = [...document.querySelectorAll(tag)].find((element) => visible(element) && names.some((name) => element.textContent.trim() === name || element.getAttribute('aria-label') === name))
      if (!found) return null
      const id = `locator-${Math.random().toString(36).slice(2)}`
      found.setAttribute('data-qa-locator', id)
      return `[data-qa-locator="${id}"]`
    }, selectors, names, tag), `real visible control ${selectors.join('|')} / ${names.join('|')}`)
  }
  async function key(keyCode, modifiers = []) {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  async function observeInput() {
    await evaluate(() => {
      window.__qaTrustedInput = []
      if (!window.__qaInputObserver) {
        for (const kind of ['keypress', 'input', 'click', 'paste']) document.addEventListener(kind, (event) => {
          window.__qaTrustedInput.push({ kind, trusted: event.isTrusted, key: event.key, target: event.target?.getAttribute?.('data-testid') || event.target?.className, text: event.clipboardData?.getData('text/plain') })
        }, true)
        window.__qaInputObserver = true
      }
    })
  }
  async function type(selector, text, clear = false) {
    await click(selector)
    await until(() => evaluate((selector) => document.querySelector(selector) === document.activeElement, selector), 'trusted click focus on real input')
    if (clear) { await key('A', ['control']); await key('Backspace') }
    for (const character of text) wc.sendInputEvent({ type: 'char', keyCode: character })
    await until(() => evaluate((selector, text) => document.querySelector(selector)?.value === text, selector, text), 'native characters populate actual controlled input')
  }
  async function selectTask(task) {
    const selector = await locate([`[data-task-id="${task.id}"] [data-testid="task-select"]`], [task.title])
    await click(selector)
    await sleep(120)
    return selector
  }
  async function nativeLine(id, text) {
    const screen = await locate([`[data-testid="terminal-pane"][data-task-id="${id}"] .xterm-screen`, '.chat-native .xterm-screen', '.xterm-screen'])
    await click(screen)
    await until(() => evaluate(() => document.activeElement?.classList?.contains('xterm-helper-textarea')), 'native terminal focus')
    for (const character of text) wc.sendInputEvent({ type: 'char', keyCode: character })
    await key('Return')
  }
  async function reload() {
    wc.reload()
    await until(() => !wc.isLoadingMainFrame(), 'built renderer reload')
    await until(() => evaluate(() => Boolean(window.desk && document.querySelector('.app'))), 'real renderer after reload')
  }
  async function trustedEvidence() {
    const events = await evaluate(() => window.__qaTrustedInput || [])
    assert.ok(events.length, 'Expected actual native input events')
    assert.ok(events.every((event) => event.trusted), 'No synthetic input, click or paste events')
    return events
  }
  return { evaluate, until, call, chat, extras, click, locate, key, observeInput, type, selectTask, nativeLine, reload, trustedEvidence, sleep }
}
module.exports = { createUi }
