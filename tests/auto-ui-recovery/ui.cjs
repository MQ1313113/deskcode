'use strict'
function createUi(win) {
  const wc = win.webContents
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  async function evaluate(fn, ...args) {
    const result = await wc.executeJavaScript(`(async()=>{try{return{ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(error){return{ok:false,error:error.stack||String(error)}}})()`, true)
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  async function until(fn, label, timeout = 12000) {
    const end = Date.now() + timeout
    let last
    while (Date.now() < end) {
      last = await fn()
      if (last) return last
      await sleep(30)
    }
    throw new Error(`Timeout ${label}; last=${JSON.stringify(last)}`)
  }
  const exists = selector => evaluate(selector => {
    const element = document.querySelector(selector)
    if (!element) return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }, selector)
  async function click(selector) {
    await until(() => exists(selector), 'visible ' + selector)
    await until(() => evaluate(selector => !document.querySelector(selector)?.disabled, selector), 'enabled ' + selector)
    const point = await evaluate(selector => {
      const element = document.querySelector(selector)
      element.scrollIntoView({ block: 'nearest' })
      const rect = element.getBoundingClientRect()
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2)
      const hit = document.elementFromPoint(x, y)
      if (!hit || !element.contains(hit)) throw new Error(`Covered ${selector} by ${hit?.outerHTML.slice(0, 200)}`)
      return { x, y }
    }, selector)
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    await sleep(40)
  }
  function key(keyCode, modifiers = []) {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  async function observe() {
    await evaluate(() => {
      window.__autoTrusted = []
      for (const kind of ['click', 'input', 'keypress']) {
        document.addEventListener(kind, event => window.__autoTrusted.push({ kind, trusted: event.isTrusted, target: event.target?.getAttribute?.('data-testid') }), true)
      }
    })
  }
  return { evaluate, until, exists, click, key, sleep, observe }
}
module.exports = { createUi }
