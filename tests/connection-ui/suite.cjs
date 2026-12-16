const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { safeStorage } = require('electron')
const { values } = require('./fixture.cjs')
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function runSuite(win, reports, { root }) {
  const wc = win.webContents, tests = [], inputs = [], snapshots = [], errors = []
  const settingsFile = path.join(process.env.DESKCODE_USERDATA, 'data/settings.json')
  const disk = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
  const events = () => fs.readFileSync(path.join(reports, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s))
  const saves = () => events().filter(e => e.kind === 'settings-save')
  wc.on('console-message', (_event, ...args) => { if (args.some(a => /Uncaught|Maximum update depth|Invalid hook/.test(String(a)))) errors.push(args.map(String)) })
  async function evaluate(fn, ...args) {
    const r = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!r.ok) throw Error(r.error)
    return r.value
  }
  async function until(fn, label, timeout = 6000) {
    const end = Date.now() + timeout
    while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(25) }
    throw Error('Timeout: ' + label)
  }
  const settle = async () => { await sleep(80); await evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))) }
  async function record() {
    await until(() => evaluate(() => window.__taskPanelStore?.getState().ready && !window.__taskPanelStore.getState().envBusy && window.__taskPanelStore.getState().env), 'real product init/env', 20000)
    await evaluate(() => {
      if (window.__connectionRecorder) return
      document.addEventListener('click', e => { window.__connectionClick = { trusted: e.isTrusted, matched: !!window.__connectionTarget?.contains(e.target) } }, true)
      document.addEventListener('keydown', e => { window.__connectionKey = { trusted: e.isTrusted, key: e.key } }, true)
      document.addEventListener('input', e => { window.__connectionInput = { trusted: e.isTrusted, tag: e.target.tagName, password: e.target.type === 'password' } }, true)
      window.__connectionRecorder = true
    })
    await settle()
  }
  async function click(selector) {
    const p = await evaluate(s => {
      const el = document.querySelector(s); if (!el) throw Error('Missing target: ' + s)
      el.scrollIntoView({ block: 'center', behavior: 'instant' })
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !el.contains(document.elementFromPoint(x, y))) throw Error('Target not hittable: ' + s)
      window.__connectionTarget = el; window.__connectionClick = null
      return { x, y }
    }, selector)
    const z = wc.getZoomFactor(), point = { x: Math.round(p.x * z), y: Math.round(p.y * z) }
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, ...(type === 'mouseMove' ? {} : { button: 'left', clickCount: 1 }) })
    const e = await until(() => evaluate(() => window.__connectionClick?.trusted && window.__connectionClick?.matched && window.__connectionClick), 'trusted click ' + selector)
    inputs.push({ type: 'click', selector, ...e }); await settle()
  }
  async function button(label, scope = '.modal') {
    const s = await evaluate((text, scope) => {
      const el = [...document.querySelectorAll(scope + ' button')].find(e => e.textContent.trim() === text)
      if (!el) throw Error('Missing button ' + text)
      for (const e of document.querySelectorAll('[data-connection-pick]')) e.removeAttribute('data-connection-pick')
      el.dataset.connectionPick = 'true'; return '[data-connection-pick="true"]'
    }, label, scope)
    await click(s)
  }
  async function key(keyCode, modifiers = []) {
    await evaluate(() => { window.__connectionKey = null })
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    const e = await until(() => evaluate(() => window.__connectionKey?.trusted && window.__connectionKey), 'trusted key')
    inputs.push({ type: 'key', ...e }); await settle()
  }
  async function type(selector, text) {
    await click(selector); await key('a', ['control']); await key('Backspace')
    await evaluate(() => { window.__connectionInput = null })
    await wc.insertText(text); await settle()
    const e = await evaluate(() => window.__connectionInput)
    assert.equal(e?.trusted, true); inputs.push({ type: 'input', selector, ...e })
    assert.equal(await evaluate(s => document.querySelector(s).value, selector), text)
  }
  const base = '.modal input[placeholder^="有效的 http(s)"]', password = '.modal input[type="password"]', extra = '.modal textarea'
  const field = label => evaluate(text => { const f = [...document.querySelectorAll('.modal .field')].find(f => f.querySelector('label')?.textContent === text); return !!f }, label)
  async function openSettings() { await click('.sidebar [aria-label="设置"]'); await until(() => evaluate(() => [...document.querySelectorAll('.modal-title')].some(e => e.textContent === '设置')), 'actual settings modal') }
  async function close() { await click('.modal [aria-label="关闭"]'); await until(() => evaluate(() => !document.querySelector('.modal')), 'modal closed') }
  async function kind(label) {
    const s = await evaluate(() => { const f = [...document.querySelectorAll('.modal .field')].find(f => f.querySelector('label')?.textContent === 'API Key / Token'); const b = f?.querySelector('.chip'); if (!b) throw Error('No credential type Select'); b.dataset.connectionKind = 'true'; return '[data-connection-kind="true"]' })
    await click(s); await button(label, '.modal .pop')
  }
  async function screenshot(tag) {
    fs.writeFileSync(path.join(reports, tag + '.png'), (await wc.capturePage()).toPNG())
    snapshots.push({ tag, ui: await evaluate(() => ({ mode: window.__taskPanelStore.getState().settings.connectionMode, env: window.__taskPanelStore.getState().env, modalText: document.querySelector('.modal')?.innerText || '', credentialFieldPresent: !!document.querySelector('.modal input[type="password"]') })) })
  }
  async function test(name, fn) {
    const start = Date.now()
    try { await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log('通过 ' + name) }
    catch (e) { tests.push({ name, status: 'fail', durationMs: Date.now() - start, error: e.stack || String(e) }); console.error('失败 ' + name + '\n' + e.stack); await screenshot('failure-' + tests.length); fs.writeFileSync(path.join(reports, 'failure-' + tests.length + '.html'), await evaluate(() => document.documentElement.outerHTML)) }
  }
  let saved
  await record()
  await test('真实设置默认跟随本机 Claude / CC Switch，隐藏自定义地址、Key、额外 env', async () => {
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().settings.connectionMode), 'follow')
    assert.equal(await evaluate(root => window.__taskPanelStore.getState().draft.cwd === root + '/connection-project', root), true)
    await openSettings()
    assert.equal(await evaluate(() => [...document.querySelectorAll('.modal .seg button.on')].some(e => e.textContent === '跟随本机 Claude / CC Switch')), true)
    assert.equal(await field('自定义 API 地址'), false); assert.equal(await field('API Key / Token'), false); assert.equal(await field('额外环境变量'), false)
    assert.equal(await field('网络代理'), true); assert.equal(await field('claude 路径'), true)
    await button('跟随本机 Claude / CC Switch'); await screenshot('01-default-follow')
  })
  await test('自定义显示三项；Key类型和草稿在保存前不落库，关闭后丢弃', async () => {
    await sleep(400); const before = disk(), count = saves().length
    await button('自定义连接')
    for (const label of ['自定义 API 地址', 'API Key / Token', '额外环境变量']) assert.equal(await field(label), true)
    await kind('Auth Token'); await type(password, 'FAKE_UNSAVED_KEY')
    await type(base, 'https://unsaved.example.invalid'); await type(extra, 'UNSAVED_FAKE=1')
    await sleep(500)
    assert.deepEqual(disk(), before); assert.equal(saves().length, count)
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().settings.apiKeyKind), 'apiKey')
    await screenshot('02-unsaved-custom'); await close(); await openSettings(); await button('自定义连接')
    assert.equal(await evaluate(s => document.querySelector(s).value, password), '')
    assert.equal(await evaluate(s => document.querySelector(s).value, base), '')
    assert.equal(await evaluate(() => document.querySelector('[data-connection-kind]')?.textContent || [...document.querySelectorAll('.modal .chip')].find(e => e.textContent.includes('API Key'))?.textContent), 'API Key')
  })
  await test('真实保存自定义网关/Token/额外env，凭据经真实存储编码且IPC脱敏', async () => {
    await type(base, '  ' + values.customGateway + '  '); await type(password, values.customKey); await type(extra, values.extra); await kind('Auth Token')
    await button('保存')
    await until(() => disk().connectionMode === 'custom' && disk().apiKeyKind === 'authToken', 'custom persisted')
    saved = disk(); assert.equal(saved.apiBaseUrl, values.customGateway); assert.equal(saved.extraEnv, values.extra)
    assert.match(saved.apiKeyEnc, /^(enc|b64):/); assert.notEqual(saved.apiKeyEnc, values.customKey)
    const decoded = saved.apiKeyEnc.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(saved.apiKeyEnc.slice(4), 'base64')) : Buffer.from(saved.apiKeyEnc.slice(4), 'base64').toString('utf8')
    assert.equal(decoded, values.customKey)
    assert.equal(fs.readFileSync(settingsFile, 'utf8').includes(values.customKey), false)
    assert.equal(await evaluate(() => window.api.settings.get().then(s => s.apiKeyEnc)), '__set__')
    assert.equal(await evaluate(s => document.querySelector(s).value, password), '')
    await screenshot('03-saved-custom')
  })
  await test('切回跟随即隐藏；保存后旧加密凭据/网关/env逐字保留且不清除', async () => {
    const count = saves().length
    await button('跟随本机 Claude / CC Switch')
    for (const label of ['自定义 API 地址', 'API Key / Token', '额外环境变量']) assert.equal(await field(label), false)
    assert.equal(saves().length, count); assert.equal(disk().connectionMode, 'custom')
    await button('保存'); await until(() => disk().connectionMode === 'follow', 'follow persisted')
    for (const k of ['apiKeyEnc', 'apiKeyKind', 'apiBaseUrl', 'extraEnv']) assert.equal(disk()[k], saved[k], k)
    const last = saves().at(-1); assert.deepEqual(last.keys.sort(), ['claudePath', 'connectionMode', 'proxy']); assert.equal(last.hasFakeKeyDraft, false)
    await screenshot('04-saved-follow')
  })
  await test('关闭重开再切custom，已有地址/env/Key类型与已加密占位保留', async () => {
    await close(); await openSettings(); await button('自定义连接')
    assert.equal(await evaluate(s => document.querySelector(s).value, base), values.customGateway)
    assert.equal(await evaluate(s => document.querySelector(s).value, extra), values.extra)
    assert.equal(await evaluate(s => document.querySelector(s).getAttribute('placeholder'), password), '已加密保存，留空则不修改')
    assert.equal(await evaluate(s => document.querySelector(s).value, password), '')
    assert.equal(await evaluate(() => [...document.querySelectorAll('.modal .chip')].some(e => e.textContent === 'Auth Token')), true)
    // Changing Key kind remains a draft even when an encrypted credential exists.
    const count = saves().length; await kind('API Key'); await sleep(450)
    assert.equal(saves().length, count); assert.equal(disk().apiKeyKind, 'authToken'); assert.equal(disk().apiKeyEnc, saved.apiKeyEnc)
    await screenshot('05-restored-custom'); await close(); await openSettings()
  })
  async function envReady() { await until(() => evaluate(() => !window.__taskPanelStore.getState().envBusy && !!document.querySelector('.env-list .env-item')), 'real env:check completed'); return evaluate(() => window.__taskPanelStore.getState().env) }
  async function verifyEnv(gateway, source) {
    const env = await envReady(), network = env.items.find(i => i.id === 'network'), auth = env.items.find(i => i.id === 'auth')
    assert.equal(network.status, 'warn'); assert.match(network.detail, new RegExp(gateway.replaceAll('.', '\\.'))); assert.ok(network.detail.includes(source)); assert.ok(network.detail.includes('未发起网络请求；服务可用性尚未验证'))
    const ui = await evaluate(() => ({ text: document.querySelector('.modal').innerText }))
    // Inspect the actual rendered warning icon/class, not only the IPC report.
    assert.equal(await evaluate(() => { const e = [...document.querySelectorAll('.env-item')].find(e => e.querySelector('.env-title')?.textContent.includes('网关配置')); return e.classList.contains('warn') && !!e.querySelector('.ico.warn') && !e.querySelector('.ico.ok') }), true)
    assert.doesNotMatch(ui.text, /可访问|验证通过|HTTP 200|FAKE_PATH_|FAKE_LOCAL_USER_KEY|FAKE_UI_CUSTOM_KEY|private\//)
    assert.ok(ui.text.includes('仅做本地检查，不访问接口、不验证凭据或服务可用性'))
    assert.equal(auth.required, false); assert.notEqual(auth.status, 'ok'); assert.equal(env.ready, true)
    return env
  }
  await test('从设置打开真实env:check，用户/CC Switch网关来源正确且无可访问假绿灯', async () => {
    const before = events().filter(e => e.kind === 'real-env-check').length
    await button('打开环境检测'); await envReady()
    await verifyEnv('https://user-gateway.example.invalid', 'Claude 用户设置（CC Switch 可写入）')
    assert.ok(events().filter(e => e.kind === 'real-env-check').length > before)
    assert.equal(await evaluate(() => [...document.querySelectorAll('.env-act button')].some(e => e.textContent.includes('自行登录'))), false)
    await screenshot('06-user-gateway-local-only')
  })
  await test('真实项目settings覆盖用户网关；重新检测展示项目来源、脱敏origin与未验证警告', async () => {
    const dir = path.join(root, 'connection-project', '.claude'); fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: values.projectGateway } }) + '\n')
    await button('重新检测'); await verifyEnv('https://project-gateway.example.invalid', 'Claude 项目设置（含本地覆盖）')
    assert.equal(events().filter(e => e.kind === 'real-env-check').at(-1).cwd, path.join(root, 'connection-project'))
    await screenshot('07-project-gateway-local-only')
    await close(); assert.equal(await evaluate(() => window.__taskPanelStore.getState().envOpen), false)
  })
  await test('无本地凭据仍ready，不自动登录；开始使用和Escape均可关闭向导', async () => {
    fs.writeFileSync(path.join(process.env.HOME, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: values.userGateway } }) + '\n')
    await click('.sidebar [aria-label="环境检测"]'); const env = await verifyEnv('https://project-gateway.example.invalid', 'Claude 项目设置（含本地覆盖）')
    assert.equal(env.items.find(i => i.id === 'auth').status, 'missing')
    assert.equal(env.items.find(i => i.id === 'auth').required, false)
    assert.equal(await evaluate(() => [...document.querySelectorAll('.modal-foot button')].some(e => e.textContent === '开始使用' && !e.disabled)), true)
    await screenshot('08-no-credentials-no-login-gate'); await button('开始使用')
    await until(() => evaluate(() => !document.querySelector('.modal')), 'start using closes')
    await click('.sidebar [aria-label="环境检测"]'); await envReady(); await key('Escape')
    assert.equal(await evaluate(() => document.querySelector('.modal') === null), true)
  })
  await test('renderer真实重载保留follow与旧加密凭据，自定义值可恢复', async () => {
    wc.reload(); await record(); await openSettings()
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().settings.connectionMode), 'follow'); assert.equal(await field('API Key / Token'), false)
    await button('自定义连接'); assert.equal(await evaluate(s => document.querySelector(s).value, base), values.customGateway)
    assert.equal(await evaluate(s => document.querySelector(s).value, extra), values.extra)
    assert.equal(disk().apiKeyEnc, saved.apiKeyEnc); assert.equal(disk().apiKeyKind, saved.apiKeyKind)
    await screenshot('09-reloaded-retained-custom'); await close()
  })
  await test('安全审计：真实env IPC/假CLI版本与Git探测已执行，无网络/官方CLI/SDK/登录尝试', async () => {
    await sleep(450); const all = events()
    assert.deepEqual(all.filter(e => /^(blocked-|forbidden-sdk)/.test(e.kind) && !e.selfTest), [])
    assert.equal(all.find(e => e.kind === 'guard-self-tests')?.passed, 7)
    const permitted = all.filter(e => e.kind === 'allowed-subprocess')
    assert.ok(permitted.some(e => e.operation === 'fake-cli-version')); assert.ok(permitted.some(e => e.operation === 'git-version')); assert.ok(permitted.some(e => e.operation === 'local-shell-env'))
    for (const e of permitted) assert.ok(['fake-cli-version', 'git-version', 'local-shell-env'].includes(e.operation))
    assert.ok(all.filter(e => e.kind === 'real-env-check').length >= 5)
    assert.deepEqual(errors, [])
    fs.writeFileSync(path.join(reports, 'offline-audit.json'), JSON.stringify({ realEnvCheckCalls: all.filter(e => e.kind === 'real-env-check').length, allowedSubprocesses: permitted, blockedApplicationAttempts: 0, sdkLoads: 0, guardSelfTests: 7, encryptionStoragePrefix: saved.apiKeyEnc.split(':')[0], note: 'enc is Electron safeStorage; b64 is the product fallback on a host without OS encryption. No encryption methods were stubbed.' }, null, 2) + '\n')
  })
  fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(inputs, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
  return { electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Real Electron main/preload/renderer/CSS and native trusted input; real settings storage/encryption/env:check IPC; isolated fake HOME + fictional --version-only CLI; test-build-only offline model list and SDK deny guard. No production src/out modifications. Reload is renderer reload, not OS restart.', nativeInputs: inputs.length, screenshots: snapshots.map(s => s.tag + '.png'), passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests }
}
module.exports = { runSuite }
