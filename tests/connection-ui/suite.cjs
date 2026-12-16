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
  const queries = () => events().filter(e => e.kind === 'fixture-query')
  const controlFile = path.join(root, 'connection-sdk-control.json')
  let nativeTestClicks = 0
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
    inputs.at(-1).buttonLabel = label
    inputs.at(-1).scope = scope
    if (label === '测试连接' && scope === '.connection-test') nativeTestClicks++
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
    try { await fn(); if (tests.length < 9) assert.equal(queries().length, 0, 'original passive scenarios must never query the SDK'); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log('通过 ' + name) }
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
  async function verifyEnv(gateway, source, authStatus = 'neutral') {
    const env = await envReady(), network = env.items.find(i => i.id === 'network'), auth = env.items.find(i => i.id === 'auth')
    assert.equal(network.status, 'neutral'); assert.match(network.detail, new RegExp(gateway.replaceAll('.', '\\.'))); assert.ok(network.detail.includes(source)); assert.ok(network.detail.includes('未发起网络请求；服务可用性尚未验证'))
    const ui = await evaluate(() => ({ text: document.querySelector('.modal').innerText }))
    // Inspect the actual rendered neutral icon/class, not only the IPC report.
    assert.equal(await evaluate(() => { const e = [...document.querySelectorAll('.env-item')].find(e => e.querySelector('.env-title')?.textContent.includes('网关配置')); return e.classList.contains('neutral') && !!e.querySelector('.ico.neutral') && !e.querySelector('.ico.warn') && !e.querySelector('.ico.ok') }), true)
    assert.doesNotMatch(ui.text, /可访问|验证通过|HTTP 200|FAKE_PATH_|FAKE_LOCAL_USER_KEY|FAKE_UI_CUSTOM_KEY|private\//)
    assert.ok(ui.text.includes('自动检测仅做本地检查，不访问接口、不验证凭据或服务可用性'))
    assert.equal(auth.required, false); assert.equal(auth.status, authStatus);
    if (authStatus === 'neutral') assert.equal(await evaluate(() => { const e = [...document.querySelectorAll('.env-item')].find(e => e.querySelector('.env-title')?.textContent.includes('认证配置')); return !!e.querySelector('.ico.neutral') && !e.querySelector('.ico.warn') && !e.querySelector('.ico.ok') }), true);
    else assert.equal(await evaluate(() => { const e = [...document.querySelectorAll('.env-item')].find(e => e.querySelector('.env-title')?.textContent.includes('认证配置')); return e.classList.contains('missing') && !!e.querySelector('.ico.bad') && !e.querySelector('.ico.neutral') && !e.querySelector('.ico.ok') }), true);
    assert.doesNotMatch(auth.detail + network.detail, /钥匙串|未从本地文件确认 OAuth/); assert.equal(env.ready, true)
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
  await test('真实项目settings覆盖用户网关；重新检测展示项目来源、脱敏origin与中性未验证信息', async () => {
    const dir = path.join(root, 'connection-project', '.claude'); fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: values.projectGateway } }) + '\n')
    await button('重新检测'); await verifyEnv('https://project-gateway.example.invalid', 'Claude 项目设置（含本地覆盖）')
    assert.equal(events().filter(e => e.kind === 'real-env-check').at(-1).cwd, path.join(root, 'connection-project'))
    await screenshot('07-project-gateway-local-only')
    await close(); assert.equal(await evaluate(() => window.__taskPanelStore.getState().envOpen), false)
  })
  await test('无本地凭据仍ready，不自动登录；开始使用和Escape均可关闭向导', async () => {
    fs.writeFileSync(path.join(process.env.HOME, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: values.userGateway } }) + '\n')
    await click('.sidebar [aria-label="环境检测"]'); const env = await verifyEnv('https://project-gateway.example.invalid', 'Claude 项目设置（含本地覆盖）', 'missing')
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
  // The original ten cases remain; only these new cases arm the offline SDK.
  const projectFile = path.join(root, 'connection-project', '.claude', 'settings.local.json')
  const userFile = path.join(process.env.HOME, '.claude', 'settings.json')
  const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + '\n')
  const setProject = gateway => json(projectFile, { env: gateway ? { ANTHROPIC_BASE_URL: gateway } : {} })
  const connection = () => evaluate(() => {
    const el = document.querySelector('section.connection-test')
    if (!el) return null
    const button = [...el.querySelectorAll('button')].find(b => b.textContent.trim() === '测试连接')
    return { state: el.dataset.state, text: el.innerText, green: !!el.querySelector('.ico.ok'), disabled: button?.disabled }
  })
  async function contextReady(gateway, model = values.selectedModel) {
    await until(async () => { const c = await connection(); return c && c.text.includes(new URL(gateway).origin) && c.text.includes(model) && c.disabled === false }, 'connection local context ready')
  }
  async function history() {
    return { renderer: await evaluate(() => window.__taskPanelStore.getState().tasks.map(t => t.id).sort()), disk: JSON.parse(fs.readFileSync(path.join(process.env.DESKCODE_USERDATA, 'data/tasks.json'), 'utf8')) }
  }
  const historyBefore = await history()
  async function noSecrets() {
    const c = await connection(); assert.ok(c)
    assert.doesNotMatch(c.text, /FAKE_PATH_|FAKE_LOCAL_USER_KEY|FAKE_UI_CUSTOM_KEY|private\/|Offline SDK fixture reply|fixture-not-persisted/)
  }
  function arm(mode, { gateway = values.projectGateway, model = values.selectedModel, effort = 'high', custom = false } = {}) {
    json(controlFile, { mode, expected: {
      cwd: path.join(root, 'connection-project'), path: path.join(root, 'fake-cli', 'claude'), model, effort,
      env: custom ? { ANTHROPIC_BASE_URL: gateway, ANTHROPIC_AUTH_TOKEN: values.customKey, ANTHROPIC_MODEL: 'fake-offline-model', CONNECTION_UI_FAKE: '1' } : { ANTHROPIC_BASE_URL: gateway, ANTHROPIC_API_KEY: values.userKey },
      absentEnv: custom ? ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'] : ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_MODEL', 'CONNECTION_UI_FAKE']
    } })
  }
  async function send(mode, expected) {
    arm(mode, expected)
    const before = queries().length
    await button('测试连接', '.connection-test') // Native trusted mouse; never direct env:test.
    await until(() => queries().length > before, 'offline fixture query after native click')
    assert.equal(queries().length, before + 1, 'one click must create exactly one SDK query')
    return queries().at(-1).id
  }
  async function finished(status) {
    await until(async () => (await connection())?.state === status, 'connection state ' + status)
    await noSecrets()
    assert.deepEqual(await history(), historyBefore, 'connection tests must not add/change task history')
  }
  async function cleaned(id) {
    await until(() => events().some(e => e.kind === 'fixture-close' && e.id === id) && events().some(e => e.kind === 'fixture-abort' && e.id === id), 'SDK query closed and aborted')
  }
  await test('未点击测试时打开页面、等待和重新检测均保持SDK query计数为0', async () => {
    assert.equal(queries().length, 0)
    await click('.sidebar [aria-label="环境检测"]'); await envReady()
    await until(() => connection(), 'active test section mounted')
    assert.equal((await connection()).state, 'neutral'); assert.equal((await connection()).green, false)
    assert.ok((await evaluate(() => document.querySelector('.modal').innerText)).includes('自动检测仅做本地检查，不访问接口、不验证凭据或服务可用性'))
    await sleep(3200); assert.equal(queries().length, 0)
    await button('重新检测'); await envReady(); await sleep(350)
    assert.equal(queries().length, 0); assert.equal(events().filter(e => e.kind === 'real-env-test').length, 0)
    await noSecrets(); await screenshot('10-passive-zero-sdk-query')
  })
  await test('真实鼠标点击只发送一次hi，选中模型/强度/目录/env/CLI路径经真实后端传入并显示成功', async () => {
    json(userFile, { env: { ANTHROPIC_BASE_URL: values.userGateway, ANTHROPIC_API_KEY: values.userKey } }); setProject(values.projectGateway)
    // Only model selection uses the production draft action; sending remains native mouse input.
    await evaluate(model => { const s = window.__taskPanelStore.getState(); s.patchDraft({ model }); s.patchDraft({ effort: 'high' }) }, values.selectedModel)
    await button('重新检测'); await verifyEnv('https://project-gateway.example.invalid', 'Claude 项目设置（含本地覆盖）')
    await contextReady(values.projectGateway)
    const id = await send('success'); await finished('success'); await cleaned(id)
    const q = queries().at(-1); assert.equal(q.prompt, 'hi'); assert.equal(q.model, values.selectedModel); assert.equal(q.effort, 'high')
    assert.equal((await connection()).green, true)
    const emitted = events().filter(e => e.id === id && ['fixture-assistant', 'fixture-result'].includes(e.kind)); assert.deepEqual(emitted.map(e => e.kind), ['fixture-assistant', 'fixture-result'])
    await sleep(400); assert.equal(queries().at(-1).id, id)
    await screenshot('11-offline-sdk-success')
  })
  await test('离线SDK模拟503保留具体HTTP状态/requestId，真实UI显示错误而非绿灯且不泄露秘密', async () => {
    const id = await send('error503'); await finished('error'); await cleaned(id)
    const c = await connection(); assert.equal(c.green, false); assert.match(c.text, /HTTP 503/); assert.match(c.text, /req_fixture_503/)
    assert.equal(events().filter(e => e.kind === 'real-env-test').at(-1).status, 'error')
    await screenshot('12-offline-sdk-503-error')
  })
  await test('真实鼠标取消慢查询，后端abort与close执行且不会稍后变成成功', async () => {
    const id = await send('slow'); await finished('checking')
    await button('取消测试', '.connection-test'); await finished('cancelled'); await cleaned(id)
    assert.equal(events().filter(e => e.kind === 'real-env-test-cancel').at(-1).cancelled, true)
    assert.equal(events().filter(e => e.kind === 'fixture-result' && e.id === id).length, 0)
    await sleep(500); assert.equal((await connection()).state, 'cancelled'); assert.equal((await connection()).green, false)
    await screenshot('13-offline-sdk-cancelled')
  })
  await test('已成功后切换真实项目配置，旧绿灯在3秒内失效且不会自动重新查询', async () => {
    const id = await send('success'); await finished('success'); await cleaned(id)
    const count = queries().length, started = Date.now(); setProject(values.switchedGateway)
    await until(async () => { const c = await connection(); return c && c.state !== 'success' && !c.green }, 'old green expires within 3 seconds', 3000)
    assert.ok(Date.now() - started <= 3000, 'old success remained visible for more than 3 seconds')
    await contextReady(values.switchedGateway)
    assert.equal(queries().length, count); assert.match((await connection()).text, /变化|失效|重新测试|尚未测试/)
    await noSecrets(); await screenshot('14-config-change-invalidates-success')
  })
  await test('选中模型切换立即废弃旧绿灯，不自动请求并把新模型传给下一次鼠标测试', async () => {
    const id = await send('success', { gateway: values.switchedGateway }); await finished('success'); await cleaned(id)
    const count = queries().length, started = Date.now()
    await evaluate(model => window.__taskPanelStore.getState().patchDraft({ model }), values.secondModel)
    await until(async () => { const c = await connection(); return c && c.state !== 'success' && !c.green }, 'model change invalidates success', 3000)
    assert.ok(Date.now() - started <= 3000); assert.equal(queries().length, count)
    await contextReady(values.switchedGateway, values.secondModel)
    const next = await send('success', { gateway: values.switchedGateway, model: values.secondModel, effort: '' }); await finished('success'); await cleaned(next)
    assert.equal(queries().at(-1).model, values.secondModel)
    await screenshot('15-model-selection-invalidates-success')
  })
  await test('请求期间改配置，离线旧assistant/result不能成为当前配置成功绿灯', async () => {
    const realBefore = events().filter(e => e.kind === 'real-env-test').length
    const id = await send('stale', { gateway: values.switchedGateway, model: values.secondModel, effort: '' })
    assert.equal((await connection()).state, 'checking'); setProject(values.projectGateway)
    await until(() => events().filter(e => e.kind === 'real-env-test').slice(realBefore).some(e => ['stale', 'cancelled'].includes(e.status)), 'real backend rejects or cancels stale result')
    await cleaned(id); await contextReady(values.projectGateway, values.secondModel)
    const c = await connection(); assert.notEqual(c.state, 'success'); assert.equal(c.green, false); assert.match(c.text, /变化|失效|重新测试|尚未测试/)
    await sleep(500); assert.equal((await connection()).green, false)
    await noSecrets(); assert.deepEqual(await history(), historyBefore)
    await screenshot('16-stale-result-not-green')
  })
  await test('未知gateway禁止测试、不回退官方接口且不调用SDK query', async () => {
    const count = queries().length
    json(controlFile, { mode: 'forbid' }); json(userFile, { env: { ANTHROPIC_API_KEY: values.userKey } }); setProject('')
    await until(async () => { const c = await connection(); return c?.disabled && /未确认.*网关|网关.*未确认/.test(c.text) }, 'unknown gateway disables testing')
    const c = await connection(); assert.equal(c.green, false); assert.notEqual(c.state, 'success'); assert.doesNotMatch(c.text, /api\.anthropic\.com/)
    await button('重新检测'); await envReady(); await sleep(350)
    assert.equal(queries().length, count); await noSecrets(); await screenshot('17-unknown-gateway-blocked')
  })
  await test('真实保存custom后主动测试使用自定义Token/额外env及当前模型，来源正确且无秘密显示', async () => {
    await close(); await openSettings(); await button('自定义连接'); await button('保存')
    await until(() => disk().connectionMode === 'custom', 'custom saved for active SDK test')
    await button('打开环境检测'); await verifyEnv('https://custom-gateway.example.invalid', 'DeskCode 自定义')
    await contextReady(values.customGateway, values.secondModel)
    const id = await send('success', { gateway: values.customGateway, model: values.secondModel, effort: '', custom: true }); await finished('success'); await cleaned(id)
    assert.equal((await connection()).green, true); assert.equal(queries().at(-1).gateway, 'https://custom-gateway.example.invalid')
    await screenshot('18-custom-env-model-path')
  })
  await test('独立连接测试不新增或改写任务历史，关闭重开环境页面不自动测试', async () => {
    assert.deepEqual(await history(), historyBefore)
    const count = queries().length; json(controlFile, { mode: 'forbid' })
    await close(); await click('.sidebar [aria-label="环境检测"]'); await envReady(); await sleep(350)
    assert.equal((await connection()).state, 'neutral'); assert.equal((await connection()).green, false); assert.equal(queries().length, count)
    assert.deepEqual(await history(), historyBefore); await noSecrets(); await screenshot('19-history-unchanged')
  })
  await test('安全审计：真实env IPC/假CLI版本与Git探测已执行，无网络/官方CLI/真实SDK/登录尝试', async () => {
    await sleep(450); const all = events()
    assert.deepEqual(all.filter(e => /^(blocked-|forbidden-sdk)/.test(e.kind) && !e.selfTest), [])
    assert.equal(all.find(e => e.kind === 'guard-self-tests')?.passed, 7)
    const permitted = all.filter(e => e.kind === 'allowed-subprocess')
    assert.ok(permitted.some(e => e.operation === 'fake-cli-version')); assert.ok(permitted.some(e => e.operation === 'git-version')); assert.ok(permitted.some(e => e.operation === 'local-shell-env'))
    for (const e of permitted) assert.ok(['fake-cli-version', 'git-version', 'local-shell-env'].includes(e.operation))
    assert.ok(all.filter(e => e.kind === 'real-env-check').length >= 5)
    assert.equal(all.filter(e => e.kind === 'fixture-contract-error').length, 0)
    assert.equal(queries().length, nativeTestClicks, 'no SDK queries beyond explicit trusted test clicks')
    assert.equal(all.filter(e => e.kind === 'real-env-test').length, nativeTestClicks, 'all active requests use the real env:test IPC backend')
    assert.ok(queries().length >= 8)
    for (const q of queries()) {
      assert.equal(q.prompt, 'hi'); assert.equal(q.cwdMatched, true); assert.equal(q.cliPathMatched, true); assert.equal(q.envMatched, true)
      assert.ok(all.some(e => e.kind === 'fixture-close' && e.id === q.id)); assert.ok(all.some(e => e.kind === 'fixture-abort' && e.id === q.id))
    }
    const sdkEvents = all.filter(e => e.kind.startsWith('fixture-'))
    assert.doesNotMatch(JSON.stringify(sdkEvents), /FAKE_PATH_|FAKE_LOCAL_USER_KEY|FAKE_UI_CUSTOM_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|private\//)
    assert.deepEqual(await history(), historyBefore)
    assert.deepEqual(errors, [])
    fs.writeFileSync(path.join(reports, 'offline-audit.json'), JSON.stringify({ realEnvCheckCalls: all.filter(e => e.kind === 'real-env-check').length, realEnvTestCalls: all.filter(e => e.kind === 'real-env-test').length, allowedSubprocesses: permitted, blockedApplicationAttempts: 0, realSdkLoads: 0, fixtureQueries: queries().length, nativeTestClicks, fixtureAborts: all.filter(e => e.kind === 'fixture-abort').length, fixtureCloses: all.filter(e => e.kind === 'fixture-close').length, tasksCountBefore: historyBefore.renderer.length, tasksCountAfter: (await history()).renderer.length, guardSelfTests: 7, encryptionStoragePrefix: saved.apiKeyEnc.split(':')[0], note: 'Offline SDK fixture only simulates service results, not a real model or connectivity check. Real main/preload/renderer/env:test execute. enc is Electron safeStorage; b64 is the product fallback without OS encryption; encryption methods were not stubbed.' }, null, 2) + '\n')
  })
  fs.writeFileSync(path.join(reports, 'native-input.json'), JSON.stringify(inputs, null, 2) + '\n')
  fs.writeFileSync(path.join(reports, 'snapshots.json'), JSON.stringify(snapshots, null, 2) + '\n')
  return { electron: process.versions.electron, chromium: process.versions.chrome, host: process.platform, scope: 'Real Electron main/preload/renderer/CSS and native trusted input; real settings storage/encryption/env:check/env:testContext/env:test/env:testCancel IPC; isolated HOME + fictional --version-only CLI; test-build-only offline model list and engine.loadSdk fixture. The offline SDK fixture only simulates service results; no real model/CLI/SDK/network is used. Strict network/process/action guards remain enabled. Model selection uses the real patchDraft store action; all sends/cancels are trusted native mouse input. No production src/out modifications. Reload is renderer reload, not OS restart.', nativeInputs: inputs.length, nativeTestClicks, fixtureQueries: queries().length, screenshots: snapshots.map(s => s.tag + '.png'), passed: tests.filter(t => t.status === 'pass').length, failed: tests.filter(t => t.status === 'fail').length, tests }
}
module.exports = { runSuite }
