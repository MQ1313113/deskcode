const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TAB_IDS = ['services', 'changes', 'files', 'plan', 'activity']
const TAB_LABELS = ['服务', '改动', '文件', '进度', '记录']

async function runSuite(win, reports, fixture) {
  const wc = win.webContents, tests = [], geometries = []
  const evaluate = async (fn, ...args) => {
    const result = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!result.ok) throw new Error(result.error)
    return result.value
  }
  async function until(fn, message, timeout = 2500) {
    let last; const end = Date.now() + timeout
    while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(20) }
    throw new Error(`Timeout: ${message}; last=${JSON.stringify(last)}`)
  }
  async function settle() { await sleep(140); await evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))) }
  async function screenshot(name) { fs.writeFileSync(path.join(reports, name + '.png'), (await wc.capturePage()).toPNG()) }
  async function test(name, fn) {
    const start = Date.now()
    try { await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log(`通过 ${name}`) }
    catch (e) {
      const entry = { name, status: 'fail', durationMs: Date.now() - start, error: e.stack || String(e) }; tests.push(entry)
      console.error(`失败 ${name}\n${entry.error}`)
      try {
        const prefix = `${String(tests.length).padStart(2, '0')}-failure`
        await screenshot(prefix)
        fs.writeFileSync(path.join(reports, prefix + '.json'), JSON.stringify(await geometry(), null, 2) + '\n')
        fs.writeFileSync(path.join(reports, prefix + '.html'), await evaluate(() => document.documentElement.outerHTML))
      } catch (captureError) { entry.captureError = String(captureError) }
    }
  }
  const state = () => evaluate(() => {
    const s = window.__taskPanelStore.getState()
    return { open: s.rightOpen, tab: s.rightTab, preview: s.preview, previewFull: s.previewFull, panels: document.querySelectorAll('.right-panel').length, previews: document.querySelectorAll('.preview').length }
  })
  async function nativeClick(selector) {
    const p = await evaluate((selector) => {
      const el = document.querySelector(selector)
      if (!el) throw new Error('Missing ' + selector)
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      if (r.width < 8 || r.height < 8 || x < 0 || x >= innerWidth || y < 0 || y >= innerHeight || !el.contains(hit)) throw new Error(`Not hittable: ${selector}; rect=${JSON.stringify(r.toJSON())}; hit=${hit?.outerHTML.slice(0, 200)}`)
      window.__layoutClick = null
      window.__layoutClickTarget = el
      return { x, y }
    }, selector)
    const zoom = wc.getZoomFactor(), input = { x: Math.round(p.x * zoom), y: Math.round(p.y * zoom) }
    wc.sendInputEvent({ type: 'mouseMove', ...input })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...input })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...input })
    await until(() => evaluate(() => window.__layoutClick?.trusted && window.__layoutClick?.matched), 'trusted Chromium click: ' + selector)
    await settle()
  }
  const toggleSelector = () => evaluate(() => {
    const buttons = [...document.querySelectorAll('.task-view .topbar button')]
    const el = buttons.find((b) => /展开右侧面板|收起右侧面板|任务面板|收起面板|展开面板/.test(b.getAttribute('aria-label') || ''))
    if (!el) throw new Error('No single task panel toggle button in product toolbar')
    el.setAttribute('data-layout-toggle', 'true')
    return '[data-layout-toggle="true"]'
  })
  async function seed(platform, state = 'waiting') {
    await evaluate((platform, taskState, previewPath, root) => {
      const store = window.__taskPanelStore, old = store.getState(), id = 'layout-offline-task'
      const cwd = root + '/very-long-project-directory-' + '目录名称-'.repeat(12) + 'final'
      const task = { id, cwd, home: cwd, group: cwd, title: '为超长任务标题验证任务面板布局与原生窗口安全区 — ' + 'LongTaskTitleWithoutSpaces'.repeat(6), state: taskState, pendingCount: 0, permissionMode: 'default', model: '', source: 'desk', pinned: false, archived: false, unread: false, createdAt: Date.now(), updatedAt: Date.now(), memory: 'project' }
      const items = [
        { kind: 'user', id: 'layout-user', text: '请检查任务面板，并保留中间对话区。', images: [], ts: 1 },
        { kind: 'text', id: 'layout-text', text: '本地界面回归：五项内容可以直接在面板内切换。此会话不连接远端供应商，不运行 Claude。', streaming: false, ts: 2 },
        { kind: 'tool', id: 'layout-write', name: 'Write', input: { file_path: previewPath, content: '# Local preview' }, result: 'Local test fixture', status: 'done', ts: 3 },
        { kind: 'tool', id: 'layout-todo', name: 'TodoWrite', input: { todos: [{ content: '检查五个面板页签', activeForm: '检查五个面板页签', status: 'in_progress' }, { content: '确认标题、安全区与缩放', status: 'pending' }] }, result: '', status: 'done', ts: 4 }
      ]
      document.documentElement.dataset.platform = platform
      document.documentElement.dataset.theme = 'dark'
      if (!old.ready) throw new Error('必须由真实产品初始化完成 ready，布局 fixture 不伪造启动状态')
      if (typeof window.api.tasks.historyPage !== 'function') throw new Error('真实 main/preload 必须支持新增 historyPage IPC')
      store.setState({ app: { ...old.app, platform }, settings: { ...old.settings, sidebarWidth: 288 }, view: 'task', activeId: id, tasks: [task], timelines: { [id]: items }, loadingHistory: {}, historyPaging: {}, git: { [cwd]: { branch: 'feature/very-long-unbroken-branch-name-' + 'branch'.repeat(24), dirty: 123 } }, outputs: { [id]: [{ path: previewPath, ts: 3, src: 'write' }] }, perms: [], services: [], bgTasks: [], settingsOpen: false, envOpen: false, rightOpen: false, rightTab: 'changes', preview: null, previewFull: false, toastMsg: null, update: null, findOpen: false, projects: [], organize: null })
      if (!window.__layoutRecorder) {
        document.addEventListener('click', (e) => { window.__layoutClick = { trusted: e.isTrusted, matched: !!window.__layoutClickTarget?.contains(e.target) } }, true)
        window.__layoutRecorder = true
      }
    }, platform, state, fixture.preview, fixture.root)
    // 交付由原主进程磁盘种子经真实 outputs IPC 加载，不注入预览或修改默认文件范围。
    await evaluate(() => window.__taskPanelStore.getState().loadOutputs('layout-offline-task'))
    await settle()
    await until(() => evaluate(() => Boolean(document.querySelector('.task-h'))), 'actual TaskView rendered')
  }
  async function geometry() {
    return evaluate(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
      const record = (el) => {
        const r = rect(el), style = getComputedStyle(el), x = r.x + r.width / 2, y = r.y + r.height / 2, hit = document.elementFromPoint(x, y)
        const textRects = []
        for (const child of el.childNodes) if (child.nodeType === Node.TEXT_NODE && child.textContent.trim()) {
          for (let i = 0; i < child.length; i++) if (child.textContent[i].trim()) { const range = document.createRange(); range.setStart(child, i); range.setEnd(child, i + 1); textRects.push(...[...range.getClientRects()].map((r) => ({ top: r.top, bottom: r.bottom, width: r.width, height: r.height }))) }
        }
        return { tag: el.tagName, class: el.className, text: el.textContent.trim().slice(0, 140), label: el.getAttribute('aria-label'), rect: r, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, whiteSpace: style.whiteSpace, overflowX: style.overflowX, writingMode: style.writingMode, appRegion: style.webkitAppRegion, hit: hit?.className || hit?.tagName, hittable: !!hit && el.contains(hit), textRects }
      }
      const selectors = ['html', 'body', '.app', '.main', '.sidebar', '.task-view', '.task-main', '.task-view .topbar', '.top-left', '.top-right', '.task-directory', '.task-git', '.task-memory', '.task-h', '.state-chip', '.right-panel', '.right-head', '.right-head .tabs', '.right-body', '.preview', '.pv-head']
      return { platform: document.documentElement.dataset.platform, viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio }, elements: Object.fromEntries(selectors.map((s) => [s, document.querySelector(s) ? record(document.querySelector(s)) : null])), controls: [...document.querySelectorAll('.task-view .topbar button, .right-head button, .pv-head button')].map(record) }
    })
  }
  function checkGeometry(g, zoom, stateLabel) {
    const error = (s) => `${s}; platform=${g.platform}, viewport=${g.viewport.width}x${g.viewport.height}, zoom=${zoom}`
    for (const selector of ['html', 'body', '.app', '.task-view', '.task-view .topbar', '.top-right', '.task-directory', '.task-git', '.right-head', '.right-head .tabs', '.pv-head']) {
      const el = g.elements[selector]; if (!el) continue
      assert.ok(el.scrollWidth <= el.clientWidth + 2, error(`${selector} has horizontal overflow: ${el.scrollWidth}/${el.clientWidth}`))
    }
    const chip = g.elements['.state-chip']
    assert.ok(chip && chip.rect.width > 35 && chip.rect.height <= 30, error('State label squeezed or vertical'))
    assert.equal(chip.text, stateLabel)
    assert.equal(chip.writingMode, 'horizontal-tb')
    const tops = chip.textRects.map((r) => r.top)
    assert.ok(tops.length > 0 && Math.max(...tops) - Math.min(...tops) <= 2, error('State label glyphs wrapped into multiple rows'))
    assert.ok(chip.rect.left >= 0 && chip.rect.right <= g.viewport.width + 1, error('State label clipped outside viewport'))
    const title = g.elements['.task-h'], toolbar = g.elements['.task-view .topbar']
    assert.ok(title.rect.width >= 16 && title.rect.right <= chip.rect.left + 1, error('Title must truncate before, not overlap, state label'))
    assert.ok(chip.rect.top >= toolbar.rect.top - 1 && chip.rect.bottom <= toolbar.rect.bottom + 1, error('State label escapes toolbar'))
    const safe = g.platform === 'win32' ? { left: g.viewport.width - 138 / zoom, right: g.viewport.width, top: 0, bottom: 44 / zoom } : { left: 0, right: 78 / zoom, top: 0, bottom: 44 / zoom }
    for (const control of g.controls) {
      const r = control.rect
      assert.ok(r.width >= 20 && r.height >= 20, error(`Control squeezed: ${control.label || control.text}`))
      assert.ok(r.left >= -1 && r.right <= g.viewport.width + 1 && r.top >= -1 && r.bottom <= g.viewport.height + 1, error(`Control outside viewport: ${control.label || control.text}`))
      assert.ok(control.hittable, error(`Control center covered: ${control.label || control.text}; hit=${control.hit}`))
      assert.ok(!(r.left < safe.right && r.right > safe.left && r.top < safe.bottom && r.bottom > safe.top), error(`Control intersects native title safe area: ${control.label || control.text}`))
    }
    for (const selector of ['.right-panel', '.preview']) {
      const el = g.elements[selector]; if (!el) continue
      assert.ok(el.rect.width >= 260 && el.rect.left >= -1 && el.rect.right <= g.viewport.width + 1, error(`${selector} clipped or too narrow`))
      const main = g.elements['.task-main']
      assert.ok(main.rect.width >= 180, error(`Conversation squeezed below 180px: ${main.rect.width}`))
    }
    return { safeAreaCssPixels: safe, labelWidth: chip.rect.width, labelHeight: chip.rect.height, documentScrollWidth: g.elements.html.scrollWidth, viewportWidth: g.viewport.width }
  }
  async function checkCurrent(tag, expected = '等待你确认') {
    const g = await geometry(); geometries.push({ tag, zoom: wc.getZoomFactor(), windowBounds: win.getBounds(), contentBounds: win.getContentBounds(), geometry: g })
    const checked = checkGeometry(g, wc.getZoomFactor(), expected)
    fs.writeFileSync(path.join(reports, 'geometry.json'), JSON.stringify(geometries, null, 2) + '\n')
    return checked
  }
  async function setWindow(width, height, zoom) {
    wc.setZoomFactor(zoom); win.setSize(width, height); await settle()
  }
  const minimum = win.getMinimumSize()
  fs.writeFileSync(path.join(reports, 'window.json'), JSON.stringify({ minimum, initialBounds: win.getBounds(), electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, note: 'setSize(minimum) uses the original real BrowserWindow minimum; macOS/Windows CSS is exercised on Linux, native OS chrome is not claimed.' }, null, 2) + '\n')
  await test('真实最小窗口来自产品 BrowserWindow，而非伪造视口', async () => {
    assert.deepEqual(minimum, [980, 620])
    await setWindow(minimum[0], minimum[1], 1)
    assert.deepEqual([win.getBounds().width, win.getBounds().height], minimum)
    assert.ok((await evaluate(() => innerWidth)) <= minimum[0])
  })
  const cases = [
    { name: 'minimum-100', width: minimum[0], height: minimum[1], zoom: 1 },
    { name: 'normal-100', width: 1280, height: 800, zoom: 1 },
    { name: 'wide-100', width: 1440, height: 900, zoom: 1 },
    { name: 'minimum-125', width: minimum[0], height: minimum[1], zoom: 1.25 },
    { name: 'normal-125', width: 1280, height: 800, zoom: 1.25 },
    { name: 'minimum-90', width: minimum[0], height: minimum[1], zoom: 0.9 }
  ]
  for (const platform of ['win32', 'darwin']) for (const c of cases) {
    await test(`${platform}/${c.name}：展开收起、五项原生点击与重复点击、长文本/运行及等待标签/安全区`, async () => {
      await setWindow(c.width, c.height, c.zoom); await seed(platform)
      await checkCurrent(`${platform}/${c.name}/collapsed`)
      const toggle = await toggleSelector()
      const outside = await evaluate(() => [...document.querySelectorAll('.task-view .topbar button')].map((b) => b.getAttribute('aria-label') || ''))
      for (const label of outside) assert.ok(!/^(打开服务面板|收起服务面板|打开文件改动面板|收起文件改动面板|打开任务文件列表|收起任务文件列表|查看任务进度|收起任务进度|查看任务操作记录|收起任务操作记录)$/.test(label), 'Five obsolete external panel buttons must be removed: ' + label)
      await nativeClick(toggle)
      assert.equal((await state()).panels, 1, 'Single toggle must expand the real RightPanel')
      for (let i = 0; i < TAB_IDS.length; i++) {
        const selector = `.right-head .tabs button:nth-child(${i + 1})`
        assert.ok((await evaluate((selector) => document.querySelector(selector)?.textContent, selector)).includes(TAB_LABELS[i]))
        await nativeClick(selector)
        let s = await state(); assert.equal(s.open, true); assert.equal(s.panels, 1); assert.equal(s.tab, TAB_IDS[i]); assert.equal(s.previews, 0)
        await checkCurrent(`${platform}/${c.name}/${TAB_IDS[i]}`)
        const marker = await evaluate(() => { const el = document.querySelector('.right-panel'); el.dataset.layoutIdentity = 'same-panel'; return document.querySelector('.right-body').textContent })
        assert.ok(marker.trim(), 'Selected tab must render actual content')
        await nativeClick(selector)
        s = await state(); assert.equal(s.open, true); assert.equal(s.panels, 1); assert.equal(s.tab, TAB_IDS[i])
        assert.equal(await evaluate(() => document.querySelector('.right-panel')?.dataset.layoutIdentity), 'same-panel', 'Active tab click must not close/remount panel')
      }
      await evaluate(() => window.__taskPanelStore.setState((s) => ({ tasks: s.tasks.map((t) => ({ ...t, state: 'running' })) })))
      await settle(); await checkCurrent(`${platform}/${c.name}/running`, '运行中')
      await nativeClick('.right-head > button')
      assert.equal((await state()).panels, 0)
      await nativeClick(toggle)
      assert.equal((await state()).tab, 'activity', 'Collapse/expand must preserve last selected tab')
      assert.equal((await state()).panels, 1)
      await nativeClick(toggle)
      assert.equal((await state()).panels, 0)
    })
  }
  for (const platform of ['win32', 'darwin']) for (const c of [cases[0], cases[1], cases[3]]) {
    await test(`${platform}/${c.name}：真实本地文件预览、全屏安全区、统一开关收预览及返回文件`, async () => {
      await setWindow(c.width, c.height, c.zoom); await seed(platform)
      const toggle = await toggleSelector(); await nativeClick(toggle)
      await nativeClick('.right-head .tabs button:nth-child(3)')
      await until(() => evaluate(() => Boolean(document.querySelector('.frow-main'))), 'real FilesTab stats')
      await nativeClick('.frow-main')
      await until(() => evaluate(() => document.querySelector('.pv-body')?.textContent.includes('Task panel layout regression')), 'real PreviewPane reads temporary markdown file')
      await checkCurrent(`${platform}/${c.name}/preview`)
      await nativeClick('.pv-head button[aria-label="全屏预览文件"]')
      assert.equal((await state()).previewFull, true)
      // Full preview covers TaskView intentionally: only inspect its visible header.
      const full = await geometry(), head = full.elements['.pv-head']
      assert.ok(head.scrollWidth <= head.clientWidth + 2, 'Full preview header must not overflow')
      const safe = platform === 'win32' ? { left: full.viewport.width - 138 / c.zoom, right: full.viewport.width, bottom: 44 / c.zoom } : { left: 0, right: 78 / c.zoom, bottom: 44 / c.zoom }
      for (const b of full.controls.filter((b) => b.rect.top >= head.rect.top && b.rect.bottom <= head.rect.bottom && b.hittable)) assert.ok(!(b.rect.left < safe.right && b.rect.right > safe.left && b.rect.top < safe.bottom), 'Full preview control inside title safe area')
      await nativeClick('.pv-head button[aria-label="退出全屏预览"]')
      await nativeClick(toggle)
      assert.equal((await state()).previews, 0); assert.equal((await state()).panels, 0)
      await nativeClick(toggle); await nativeClick('.right-head .tabs button:nth-child(3)'); await nativeClick('.frow-main')
      await until(() => evaluate(() => Boolean(document.querySelector('.pv-head'))), 'preview reopened')
      await nativeClick('.pv-head > button:first-child')
      assert.equal((await state()).previews, 0); assert.equal((await state()).tab, 'files'); assert.equal((await state()).panels, 1)
    })
  }
  for (const platform of ['win32', 'darwin']) for (const width of [980, 1280]) for (const sideWidth of [220, 460]) {
    await test(`${platform}/${width}：原生拖动项目侧栏至${sideWidth}px后五项均可点击`, async () => {
      await setWindow(width, 800, 1); await seed(platform)
      const pos = await evaluate(() => {
        const el = document.querySelector('.sidebar .resizer'), r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        if (!el.contains(document.elementFromPoint(x, y))) throw new Error('Sidebar separator not hittable')
        window.__layoutDragTrusted = false
        el.addEventListener('mousedown', (e) => { window.__layoutDragTrusted = e.isTrusted }, { once: true })
        return { x: Math.round(x), y: Math.round(y) }
      })
      wc.sendInputEvent({ type: 'mouseMove', ...pos })
      wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...pos })
      for (let n = 1; n <= 5; n++) { wc.sendInputEvent({ type: 'mouseMove', x: Math.round(pos.x + (sideWidth - pos.x) * n / 5), y: pos.y, modifiers: ['leftButtonDown'] }); await sleep(20) }
      wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: sideWidth, y: pos.y })
      await until(() => evaluate((sideWidth) => window.__layoutDragTrusted && Math.abs(document.querySelector('.sidebar').getBoundingClientRect().width - sideWidth) < 2 && window.__taskPanelStore.getState().settings.sidebarWidth === sideWidth, sideWidth), 'native sidebar resize and original settings IPC persistence')
      await nativeClick(await toggleSelector())
      for (let i = 0; i < TAB_IDS.length; i++) {
        await nativeClick(`.right-head [data-panel-tab="${TAB_IDS[i]}"]`)
        assert.equal((await state()).tab, TAB_IDS[i]); assert.equal((await state()).panels, 1)
        await checkCurrent(`${platform}/${width}/sidebar-${sideWidth}/${TAB_IDS[i]}`)
      }
    })
  }
  for (const c of [cases[0], cases[1]]) {
    await test(`展示截图 ${c.name}（真实 Electron 内容，无 CSS 替换）`, async () => {
      await setWindow(c.width, c.height, 1); await seed('win32', 'running')
      await nativeClick(await toggleSelector()); await nativeClick('.right-head .tabs button:nth-child(4)')
      await checkCurrent(`showcase/${c.name}`, '运行中')
      wc.sendInputEvent({ type: 'mouseMove', x: 8, y: 590 }); await sleep(80)
      await screenshot(`showcase-${c.name}`)
    })
  }
  fs.writeFileSync(path.join(reports, 'geometry.json'), JSON.stringify(geometries, null, 2) + '\n')
  return { electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, nativePlatformCaveat: 'win32/darwin product CSS tested in real Linux Chromium; native title-bar hit regions still require respective OS acceptance.', minimum, cases, passed: tests.filter((t) => t.status === 'pass').length, failed: tests.filter((t) => t.status === 'fail').length, tests }
}
module.exports = { runSuite }
