const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim()
const tokens = (text) => String(text || '').trim().split(/\s+/).filter(Boolean)

async function runSuite(win, reports) {
  const wc = win.webContents
  const results = []
  const evaluate = async (fn, ...args) => {
    const result = await wc.executeJavaScript(`(async () => { try { return { ok: true, value: await (${fn.toString()})(...${JSON.stringify(args)}) } } catch (error) { return { ok: false, error: error.stack || String(error) } } })()`, true)
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  async function until(fn, message, timeout = 1000) {
    const end = Date.now() + timeout
    let last
    while (Date.now() < end) {
      last = await fn()
      if (last) return last
      await sleep(15)
    }
    throw new Error(`Timeout: ${message}; last=${JSON.stringify(last)}`)
  }
  const state = (selector) => evaluate((selector) => {
    const tips = [...document.querySelectorAll('[role="tooltip"]')]
    const visible = tips.filter((el) => {
      const style = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0 && el.getAttribute('aria-hidden') !== 'true'
    })
    const rect = (el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const el = selector === '$removed' ? window.__dcRemoved : document.querySelector(selector || '#dc-a')
    return { all: tips.length, visible: visible.length, tips: visible.map((tip) => ({ id: tip.id, text: tip.textContent, rect: rect(tip), pointerEvents: getComputedStyle(tip).pointerEvents })),
      anchor: el ? { connected: el.isConnected, tip: el.getAttribute('data-tip'), describedby: el.getAttribute('aria-describedby'), rect: rect(el) } : null,
      viewport: { width: innerWidth, height: innerHeight }, active: document.activeElement?.id || document.activeElement?.className,
      hover: window.__dcHover, elapsed: window.__dcHover?.t0 == null ? null : performance.now() - window.__dcHover.t0,
      modal: [...document.querySelectorAll('.modal-title')].map((el) => el.textContent.trim()), counters: window.__dcClicks || null }
  }, selector)
  async function point(selector, fraction = 0.5) {
    return evaluate((selector, fraction) => {
      const el = document.querySelector(selector)
      if (!el) throw new Error(`Missing target ${selector}`)
      const r = el.getBoundingClientRect()
      const x = Math.round(r.left + r.width * fraction)
      const y = Math.round(r.top + r.height / 2)
      if (r.width <= 0 || r.height <= 0 || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) throw new Error(`Target outside viewport: ${selector}`)
      const hit = document.elementFromPoint(x, y)
      if (!hit || !el.contains(hit)) throw new Error(`Target covered: ${selector}; hit=${hit?.outerHTML.slice(0, 250)}`)
      return { x, y }
    }, selector, fraction)
  }
  async function move(selector, fraction) {
    const pos = await point(selector, fraction)
    wc.sendInputEvent({ type: 'mouseMove', ...pos })
    // 与真实 DOM 鼠标事件同步，不使用合成 dispatchEvent。
    await until(() => evaluate((selector) => document.querySelector(selector)?.matches(':hover'), selector), `native hover ${selector}`, 500)
  }
  async function key(keyCode, modifiers = []) {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  async function click(selector) {
    const pos = await point(selector)
    wc.sendInputEvent({ type: 'mouseMove', ...pos })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...pos })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...pos })
  }
  async function away() {
    const modal = await evaluate(() => Boolean(document.querySelector('.modal-mask')))
    if (!modal) return move('#dc-neutral')
    // 测试夹具不能盖住真实弹窗；悬停遮罩空白区即可移开，不点击遮罩。
    wc.sendInputEvent({ type: 'mouseMove', x: 1080, y: 120 })
    await until(() => evaluate(() => document.querySelector('.modal-mask')?.matches(':hover')), '鼠标移至弹窗遮罩空白处', 500)
  }
  async function beginHover(selector, viaNeutral = true) {
    if (viaNeutral) await away()
    await evaluate((selector) => { window.__dcHover = { selector, t0: null, trusted: null } }, selector)
    await move(selector)
    const observed = await until(async () => { const s = await state(selector); return s.hover?.t0 !== null && s.hover?.selector === selector && s }, 'trusted hover timestamp', 500)
    assert.equal(observed.hover.trusted, true, 'Mouse hover must be a trusted Chromium input')
  }
  async function expectShown(selector, expected, timeout = 900) {
    const s = await until(async () => {
      const s = await state(selector)
      return s.visible && s
    }, `tooltip shown for ${selector}`, timeout)
    assert.equal(s.all, 1, `Only ONE role=tooltip may exist: ${JSON.stringify(s)}`)
    assert.equal(s.visible, 1, 'Only ONE tooltip may be visible')
    assert.equal(normalize(s.tips[0].text), normalize(expected), 'Tooltip must describe the current trigger, not a stale trigger')
    assert.ok(s.tips[0].id, 'Visible tooltip needs an id for ARIA association')
    assert.ok(tokens(s.anchor?.describedby).includes(s.tips[0].id), 'Active trigger must reference current tooltip id')
    assert.equal(s.anchor?.connected, true)
    return s
  }
  async function expectHidden(selector = '#dc-a', originals = [], timeout = 300) {
    const s = await until(async () => { const s = await state(selector); return s.visible === 0 && s }, 'tooltip cleaned up', timeout)
    assert.equal(s.all, 0, 'A dismissed tooltip must leave no role=tooltip DOM residue')
    if (s.anchor) assert.deepEqual(tokens(s.anchor.describedby), originals, 'Only original ARIA descriptions may remain after dismissal')
    return s
  }
  async function noDelayedGhost(selector = '#dc-a', originals = []) {
    // 等待超过 450ms，以捕获未取消的 pending timer。
    for (let i = 0; i < 7; i++) { await sleep(100); await expectHidden(selector, originals) }
  }
  async function installFixtures() {
    await evaluate(() => {
      const root = document.createElement('div')
      root.id = 'dc-tooltip-fixtures'
      root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:50;'
      root.innerHTML = `
        <button id="dc-neutral" type="button" style="right:8px;top:60px;width:80px">neutral</button>
        <button id="dc-tab-start" type="button" style="left:380px;top:100px">Tab start</button>
        <button id="dc-a" type="button" data-tip="夹具 A：点击保留原操作" style="left:450px;top:160px;width:220px"><span id="dc-a-left">A-left</span><span id="dc-a-right">A-right</span></button>
        <button id="dc-b" type="button" data-tip="夹具 B：保留已有描述" aria-describedby="dc-desc-one dc-desc-two" style="left:450px;top:230px;width:220px">B</button>
        <span id="dc-desc-one" hidden>已有描述一</span><span id="dc-desc-two" hidden>已有描述二</span>
        <div id="dc-scroll" style="position:fixed;left:450px;top:320px;width:230px;height:150px;overflow:auto;pointer-events:auto;background:#25252a">
          <div style="height:700px;padding:12px"><button id="dc-scroll-anchor" type="button" data-tip="滚动容器内的帮助" style="position:static;width:180px">scroll anchor</button></div>
        </div>
        <button id="dc-dynamic" type="button" data-tip="动态内容：旧描述" style="left:720px;top:240px;width:220px">dynamic</button>
        <button id="dc-edge-tl" type="button" data-tip="左上角帮助：边界定位" style="left:2px;top:48px;width:100px">top left</button>
        <button id="dc-edge-tr" type="button" data-tip="右上角帮助：边界定位" style="right:2px;top:48px;width:100px">top right</button>
        <button id="dc-edge-bl" type="button" data-tip="左下角帮助：边界定位" style="left:2px;bottom:2px;width:100px">bottom left</button>
        <button id="dc-edge-br" type="button" data-tip="右下角帮助：边界定位" style="right:2px;bottom:2px;width:100px">bottom right</button>`
      for (const button of root.querySelectorAll('button')) {
        // 只设置夹具样式；不实现提示控制器、事件取消、定时器或 portal。
        const specified = button.style.cssText
        button.style.cssText = 'position:fixed;pointer-events:auto;height:36px;border:1px solid #888;background:#242428;color:white;padding:4px;' + specified
      }
      const a = root.querySelector('#dc-a')
      for (const span of a.querySelectorAll('span')) span.style.cssText = 'display:inline-block;width:48%;height:22px'
      window.__dcClicks = { own: 0, bubble: 0, trusted: false, prevented: false }
      a.addEventListener('click', (e) => { window.__dcClicks.own++; window.__dcClicks.trusted = e.isTrusted; window.__dcClicks.prevented = e.defaultPrevented })
      root.addEventListener('click', (e) => { if (a.contains(e.target)) window.__dcClicks.bubble++ })
      document.body.append(root)
      window.__dcRemoved = null
      window.__dcHover = null
      if (!window.__dcHoverObserverInstalled) {
        const mark = (e) => {
          const h = window.__dcHover
          if (h && h.t0 === null && document.querySelector(h.selector)?.contains(e.target)) { h.t0 = performance.now(); h.trusted = e.isTrusted }
        }
        document.addEventListener('pointerover', mark, true)
        document.addEventListener('mouseover', mark, true)
        window.__dcHoverObserverInstalled = true
      }
    })
  }
  async function reset() {
    await evaluate(() => {
      document.activeElement?.blur?.()
      document.querySelector('#dc-tooltip-fixtures')?.remove()
      // 仅初始化/收尾使用 DOM click；受断言的用户操作全部走真实输入。
      for (const button of document.querySelectorAll('.modal-head > button')) button.click()
    })
    wc.sendInputEvent({ type: 'mouseMove', x: 1000, y: 120 })
    await key('Escape')
    await expectHidden('#dc-a', [], 500)
    await installFixtures()
    // 避免右上角夹具与移开鼠标的中性区域重叠。
    await evaluate(() => { document.querySelector('#dc-neutral').style.top = '105px' })
    await move('#dc-neutral')
    await expectHidden()
    assert.equal((await state('#dc-a')).anchor.describedby, null, 'No eager ARIA injection')
    assert.deepEqual(tokens((await state('#dc-b')).anchor.describedby), ['dc-desc-one', 'dc-desc-two'])
  }
  async function test(name, fn) {
    const started = Date.now()
    try {
      await reset()
      await fn()
      results.push({ name, status: 'pass', durationMs: Date.now() - started })
      console.log(`通过 ${name}`)
    } catch (error) {
      const number = String(results.length + 1).padStart(2, '0')
      const entry = { name, status: 'fail', durationMs: Date.now() - started, error: error.stack || String(error) }
      results.push(entry)
      console.error(`失败 ${name}\n${entry.error}`)
      try {
        entry.state = await state('#dc-a')
        fs.writeFileSync(path.join(reports, `${number}-failure.json`), JSON.stringify(entry, null, 2) + '\n')
        fs.writeFileSync(path.join(reports, `${number}-failure.html`), await evaluate(() => document.documentElement.outerHTML))
        fs.writeFileSync(path.join(reports, `${number}-failure.png`), (await wc.capturePage()).toPNG())
      } catch (captureError) { entry.captureError = String(captureError) }
    }
  }
  const tipText = (selector) => evaluate((selector) => document.querySelector(selector)?.getAttribute('data-tip'), selector)
  const fixtureA = '夹具 A：点击保留原操作'
  const fixtureB = '夹具 B：保留已有描述'
  const existing = ['dc-desc-one', 'dc-desc-two']
  const settings = '.side-foot > button[aria-label="设置"]'
  const close = '.modal-head > button'

  await test('真实设置按钮：悬停单提示，原始点击打开设置', async () => {
    const expected = await tipText(settings)
    assert.ok(expected, 'Real Settings button must be migrated to data-tip; coordinate a current build first')
    await beginHover(settings)
    await expectShown(settings, expected)
    await click(settings)
    await until(async () => (await state(settings)).modal.includes('设置'), 'real React settings dialog', 1500)
    await expectHidden(settings)
  })

  await test('真实 Modal：Tab 立即显示；第一次 Escape 只收提示，第二次才关闭对话框', async () => {
    await click(settings)
    await until(async () => (await state(settings)).modal.includes('设置'), 'settings dialog', 1500)
    // 先等真实入场动画结束；200ms 的“立即显示”计时从 Tab 开始，而非从弹窗创建开始。
    await until(() => evaluate(() => document.querySelector('.modal-mask').getAnimations().every((animation) => animation.playState === 'finished')), '弹窗入场动画结束', 800)
    const expected = await tipText(close)
    assert.ok(expected, 'Real Modal close button must have data-tip')
    // 临时前驱只建立 Tab 顺序；目标按钮的焦点必须来自真实 Tab。
    await evaluate(() => {
      const target = document.querySelector('.modal-head > button')
      const predecessor = document.createElement('button')
      predecessor.id = 'dc-real-tab-start'
      predecessor.setAttribute('aria-label', 'Tab start')
      document.querySelector('.modal-title').append(predecessor)
      predecessor.focus()
    })
    await away()
    await key('Tab')
    await until(() => evaluate(() => document.activeElement === document.querySelector('.modal-head > button')), 'native Tab focused actual close button', 150)
    await expectShown(close, expected, 200)
    await key('Escape')
    await expectHidden(close)
    assert.deepEqual((await state(close)).modal, ['设置'], 'First Escape must NOT leak to the containing Modal')
    await sleep(520)
    await expectHidden(close)
    await key('Escape')
    await until(async () => (await state(close)).modal.length === 0, 'second Escape closes real Modal', 500)
    await noDelayedGhost()
  })

  await test('真实 Modal 关闭按钮：提示显示时点击仍关闭且卸载无残影', async () => {
    await click(settings)
    await until(async () => (await state(settings)).modal.includes('设置'), 'settings dialog', 1500)
    await beginHover(close)
    await expectShown(close, await tipText(close))
    await click(close)
    await until(async () => !(await state(close)).modal.length, 'original close operation', 500)
    await noDelayedGhost()
  })

  await test('450ms 悬停：250ms 尚不可见，约 350–750ms 出现唯一提示', async () => {
    await beginHover('#dc-a')
    await sleep(250)
    const early = await state('#dc-a')
    assert.equal(early.visible, 0, 'Mouse hover must not use keyboard-immediate timing')
    assert.equal(early.anchor.describedby, null, 'ARIA association only when tooltip is shown')
    const shown = await expectShown('#dc-a', fixtureA, 550)
    assert.ok(shown.elapsed >= 350 && shown.elapsed <= 750, `Expected ~450ms; observed ${shown.elapsed}ms`)
    fs.writeFileSync(path.join(reports, 'hover-timing.json'), JSON.stringify({ earlyMs: early.elapsed, shownMs: shown.elapsed }, null, 2) + '\n')
  })

  await test('Tab 聚焦立即显示，Tab 移走清理 ARIA', async () => {
    await evaluate(() => document.querySelector('#dc-tab-start').focus())
    await key('Tab')
    await until(() => evaluate(() => document.activeElement?.id === 'dc-a'), 'native Tab enters fixture', 150)
    await expectShown('#dc-a', fixtureA, 200)
    await key('Tab')
    await until(() => evaluate(() => document.activeElement?.id === 'dc-b'), 'native Tab switches trigger', 150)
    await expectShown('#dc-b', fixtureB, 200)
    assert.deepEqual(tokens((await state('#dc-a')).anchor.describedby), [], 'Prior focused anchor ARIA must be cleared')
    await key('Tab')
    await until(() => evaluate(() => document.activeElement?.id === 'dc-scroll-anchor'), 'Tab traverses real browser tab order', 150)
    await key('Escape')
    await expectHidden('#dc-b', existing)
  })

  await test('嵌套子元素移动不重复；点击不吞自身及冒泡事件', async () => {
    await beginHover('#dc-a-left')
    await expectShown('#dc-a', fixtureA)
    await move('#dc-a-right')
    await expectShown('#dc-a', fixtureA, 200)
    await click('#dc-a-left')
    await until(async () => (await state()).counters.own === 1, 'original button click', 300)
    const s = await state()
    assert.deepEqual(s.counters, { own: 1, bubble: 1, trusted: true, prevented: false }, 'Tooltip must not consume click/default or stop bubbling')
    await expectHidden()
    await noDelayedGhost()
  })

  await test('移动到其他触发器：旧提示立即清理，新提示仍需悬停延迟', async () => {
    await beginHover('#dc-a')
    await expectShown('#dc-a', fixtureA)
    await beginHover('#dc-b', false)
    const early = await state('#dc-b')
    assert.equal(early.visible, 0, 'Prior tooltip must disappear without immediately replacing it')
    assert.deepEqual(tokens((await state('#dc-a')).anchor.describedby), [])
    assert.deepEqual(tokens(early.anchor.describedby), existing, 'Existing descriptions preserved while waiting')
    await expectShown('#dc-b', fixtureB)
    await move('#dc-neutral')
    await expectHidden('#dc-b', existing)
  })

  await test('提前移开取消 pending timer；不会迟发残影', async () => {
    await beginHover('#dc-a')
    await sleep(100)
    await move('#dc-neutral')
    await noDelayedGhost()
  })

  await test('滚动容器：真实滚轮滚动后收提示并清理 ARIA', async () => {
    await beginHover('#dc-scroll-anchor')
    await expectShown('#dc-scroll-anchor', '滚动容器内的帮助')
    const pos = await point('#dc-scroll-anchor')
    wc.sendInputEvent({ type: 'mouseWheel', ...pos, deltaX: 0, deltaY: -180, canScroll: true })
    await until(() => evaluate(() => document.querySelector('#dc-scroll').scrollTop > 0), 'actual Chromium scrollTop changed', 700)
    await expectHidden('#dc-scroll-anchor')
    await noDelayedGhost('#dc-scroll-anchor')
  })

  await test('ARIA 按需追加；保留两个已有描述并在 Escape/移开后恢复', async () => {
    assert.deepEqual(tokens((await state('#dc-b')).anchor.describedby), existing)
    assert.equal((await state('#dc-a')).anchor.describedby, null)
    await beginHover('#dc-b')
    const shown = await expectShown('#dc-b', fixtureB)
    const descriptions = tokens(shown.anchor.describedby)
    assert.equal(new Set(descriptions).size, descriptions.length, 'No duplicate ARIA token')
    assert.ok(existing.every((id) => descriptions.includes(id)), 'Do not overwrite existing aria-describedby')
    assert.equal((await state('#dc-a')).anchor.describedby, null, 'Unrelated trigger must not receive ARIA')
    await key('Escape')
    await expectHidden('#dc-b', existing)
    await noDelayedGhost('#dc-b', existing)
    await beginHover('#dc-b')
    await expectShown('#dc-b', fixtureB)
    await move('#dc-neutral')
    await expectHidden('#dc-b', existing)
  })

  await test('四角及超长多行动态内容：提示框始终在视口内', async () => {
    const checkBounds = (s) => {
      const r = s.tips[0].rect
      assert.ok(r.width > 0 && r.height > 0)
      assert.ok(r.left >= -1 && r.top >= -1 && r.right <= s.viewport.width + 1 && r.bottom <= s.viewport.height + 1, `Tooltip clipped: ${JSON.stringify(s)}`)
    }
    for (const edge of ['tl', 'tr', 'bl', 'br']) {
      const selector = '#dc-edge-' + edge
      await beginHover(selector)
      checkBounds(await expectShown(selector, await tipText(selector)))
      await move('#dc-neutral')
      await expectHidden(selector)
    }
    const longText = '这是需要自动换行的长帮助文本。'.repeat(25) + '\n第二行：' + 'long-unbroken-token-'.repeat(35)
    await evaluate((text) => document.querySelector('#dc-dynamic').setAttribute('data-tip', text), longText)
    await beginHover('#dc-dynamic')
    checkBounds(await expectShown('#dc-dynamic', longText))
  })

  await test('data-tip 动态修改/删除：不能继续展示旧内容或残留 ARIA', async () => {
    await beginHover('#dc-dynamic')
    await expectShown('#dc-dynamic', '动态内容：旧描述')
    await evaluate(() => document.querySelector('#dc-dynamic').setAttribute('data-tip', '动态内容：新描述'))
    // 原位刷新或立即隐藏均可接受，但不可保留旧描述。
    await until(async () => { const s = await state('#dc-dynamic'); return !s.visible || normalize(s.tips[0].text) === '动态内容：新描述' }, 'old description invalidated', 300)
    await beginHover('#dc-dynamic')
    await expectShown('#dc-dynamic', '动态内容：新描述')
    await evaluate(() => document.querySelector('#dc-dynamic').removeAttribute('data-tip'))
    await expectHidden('#dc-dynamic')
    await noDelayedGhost('#dc-dynamic')
    await evaluate(() => document.querySelector('#dc-dynamic').setAttribute('data-tip', 'pending description'))
    await beginHover('#dc-dynamic')
    await sleep(100)
    await evaluate(() => document.querySelector('#dc-dynamic').removeAttribute('data-tip'))
    await noDelayedGhost('#dc-dynamic')
  })

  await test('卸载正在提示及等待中的动态节点：无 DOM/ARIA/定时器残影', async () => {
    await beginHover('#dc-b')
    await expectShown('#dc-b', fixtureB)
    await evaluate(() => { window.__dcRemoved = document.querySelector('#dc-b'); window.__dcRemoved.remove() })
    assert.equal((await state('$removed')).anchor.connected, false)
    await noDelayedGhost('$removed', existing)
    // 初始化后挂载全新触发器，验证事件委托能覆盖动态 DOM。
    await evaluate(() => {
      const button = document.createElement('button')
      button.id = 'dc-late'
      button.textContent = 'late mounted'
      button.setAttribute('data-tip', '新挂载节点帮助')
      button.style.cssText = 'position:fixed;left:720px;top:160px;width:160px;height:36px;pointer-events:auto'
      document.querySelector('#dc-tooltip-fixtures').append(button)
    })
    await beginHover('#dc-late')
    await expectShown('#dc-late', '新挂载节点帮助')
    await move('#dc-neutral')
    await expectHidden('#dc-late')
    await beginHover('#dc-late')
    await sleep(100)
    await evaluate(() => { window.__dcRemoved = document.querySelector('#dc-late'); window.__dcRemoved.remove() })
    await noDelayedGhost('$removed')
  })

  try {
    await reset()
    await evaluate(() => { document.querySelector('#dc-tooltip-fixtures')?.remove(); delete window.__dcRemoved })
    await expectHidden()
  } catch (error) {
    results.push({ name: '最终夹具卸载清理', status: 'fail', error: error.stack || String(error) })
  }
  const failed = results.filter((result) => result.status === 'fail').length
  return { electron: process.versions.electron, chromium: process.versions.chrome, failed, passed: results.length - failed, tests: results }
}

module.exports = { runSuite }
