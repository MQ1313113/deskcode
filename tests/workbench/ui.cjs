const assert = require('node:assert/strict')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function createUi(win) {
  const wc = win.webContents
  async function evaluate(fn, ...args) {
    const result = await wc.executeJavaScript(`(async () => { try { return { ok: true, value: await (${fn.toString()})(...${JSON.stringify(args)}) } } catch (error) { return { ok: false, error: error.stack || String(error) } } })()`, true)
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  async function until(fn, message, timeout = 5000) {
    const end = Date.now() + timeout
    let last
    while (Date.now() < end) {
      last = await fn()
      if (last) return last
      await sleep(30)
    }
    throw new Error(`Timeout: ${message}; last=${JSON.stringify(last)}`)
  }
  const call = (method, ...args) => evaluate((method, args) => window.desk[method](...args), method, args)
  async function click(selector) {
    const point = await evaluate((selector) => {
      const element = document.querySelector(selector)
      if (!element) throw new Error(`Missing real UI control ${selector}`)
      element.scrollIntoView({ block: 'nearest' })
      const r = element.getBoundingClientRect()
      const point = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      const hit = document.elementFromPoint(point.x, point.y)
      if (r.width <= 0 || r.height <= 0 || !hit || !element.contains(hit)) throw new Error(`Hidden/covered UI control ${selector}: ${hit?.outerHTML.slice(0, 200)}`)
      return point
    }, selector)
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  }
  async function taskSelector(id, title) {
    return evaluate((id, title) => {
      const exact = [...document.querySelectorAll('[data-task-id]')].find((element) => element.getAttribute('data-task-id') === id && !element.matches('section,[data-testid="terminal-pane"]') && !element.closest('[data-testid="terminal-pane"]'))
      if (exact) return exact.querySelector('[data-testid="task-select"]') ? `[data-task-id="${id}"] [data-testid="task-select"]` : `[data-task-id="${id}"]${exact.tagName === 'BUTTON' ? '' : ':not(section)'}`
      const byTestId = document.querySelector(`[data-testid="task-${id}"]`)
      if (byTestId) return `[data-testid="task-${id}"]`
      // A label fallback is only a locator, never an alternate click/state handler.
      const rows = [...document.querySelectorAll('button,[role="button"],.task-row,.task-item')]
      const found = rows.find((element) => element.textContent.trim() === title || element.getAttribute('aria-label') === title)
      if (!found) return null
      found.setAttribute('data-qa-task-locator', id)
      return `[data-qa-task-locator="${id}"]`
    }, id, title)
  }
  async function selectTask(task, phase = 'running') {
    const selector = await until(() => taskSelector(task.id, task.title), `actual sidebar row for ${task.title}; prefer data-testid=task-item + data-task-id`)
    await click(selector)
    await until(() => evaluate((id, phase) => {
      const pane = document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"]`)
      return pane && !pane.hidden && pane.getAttribute('data-phase') === phase
    }, task.id, phase), `real xterm pane for ${task.title} must be ${phase}`, 8000)
    return `[data-testid="terminal-pane"][data-task-id="${task.id}"]`
  }
  async function key(keyCode, modifiers = []) {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  async function keyboardLine(task, text) {
    const pane = `[data-testid="terminal-pane"][data-task-id="${task.id}"]`
    await click(`${pane} .xterm-screen`)
    await until(() => evaluate((id) => {
      const pane = document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"]`)
      return pane?.contains(document.activeElement) && document.activeElement?.classList.contains('xterm-helper-textarea')
    }, task.id), 'trusted click focuses actual xterm textarea')
    await evaluate(() => {
      window.__workbenchQaKeyboard = []
      if (!window.__workbenchQaKeyboardObserver) {
        document.addEventListener('keypress', (event) => {
          if (event.target?.classList?.contains('xterm-helper-textarea')) window.__workbenchQaKeyboard.push({ trusted: event.isTrusted, key: event.key, target: event.target.className })
        }, true)
        window.__workbenchQaKeyboardObserver = true
      }
    })
    // Native Chromium character events, not textarea.value, dispatchEvent, clipboard,
    // executeJavaScript(command), or direct window.desk.input calls.
    for (const character of text) wc.sendInputEvent({ type: 'char', keyCode: character })
    await key('Return')
    const evidence = await until(() => evaluate(() => window.__workbenchQaKeyboard?.length ? window.__workbenchQaKeyboard : null), 'native keypress evidence')
    assert.ok(evidence.every((event) => event.trusted), 'UI keyboard events must be trusted Chromium input')
    return evidence
  }
  async function reload() {
    wc.reload()
    await until(() => !wc.isLoadingMainFrame(), 'built renderer reload')
    await until(() => evaluate(() => Boolean(window.desk && document.querySelector('.app'))), 'real application after reload')
  }
  return { evaluate, until, call, click, selectTask, key, keyboardLine, reload, sleep }
}
module.exports = { createUi }
