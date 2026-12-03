const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { createUi } = require('./ui.cjs')

function descendants() {
  const rows = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return [{ pid: Number(name), ppid: Number(fields[1]), command: fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean) }]
    } catch { return [] }
  })
  const mine = new Set([process.pid])
  for (let i = 0; i < 15; i++) for (const row of rows) if (mine.has(row.ppid)) mine.add(row.pid)
  return rows.filter((row) => row.pid !== process.pid && mine.has(row.pid))
}
const shells = () => descendants().filter((row) => /^(?:bash|sh|zsh|dash|fish|claude|codex|gemini)$/.test(path.basename(row.command[0] || '')))
const document = (task) => path.join(task.cwd, '验收说明.md')
function cliAudit(task) {
  const file = path.join(task.cwd, '.qa-dialogue.jsonl')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
}
const userTexts = (state) => state.entries.filter((entry) => entry.kind === 'user').map((entry) => entry.text)
const output = (state) => state.entries.filter((entry) => entry.kind === 'output').map((entry) => entry.text).join('\n')

async function runSuite(win, context) {
  const { root, reports, fixture, audit, event, phase } = context
  const ui = createUi(win)
  const tests = []
  async function test(name, fn) {
    const start = Date.now()
    try {
      await fn(); tests.push({ name, status: 'pass', durationMs: Date.now() - start }); console.log(`PASS ${name}`); return true
    } catch (error) {
      const item = { name, status: 'fail', durationMs: Date.now() - start, error: error.stack || String(error) }
      tests.push(item); console.error(`FAIL ${name}\n${item.error}`)
      try {
        fs.writeFileSync(path.join(reports, `${phase}-${tests.length}-failure.png`), (await win.webContents.capturePage()).toPNG())
        fs.writeFileSync(path.join(reports, `${phase}-${tests.length}-failure.html`), await ui.evaluate(() => document.documentElement.outerHTML))
      } catch (e) { item.captureError = String(e) }
      return false
    }
  }
  function finish() { const failed = tests.filter((item) => item.status !== 'pass').length; return { phase, electron: process.versions.electron, chromium: process.versions.chrome, passed: tests.length - failed, failed, tests } }
  async function state(task) {
    const s = await ui.chat('state', task.id)
    assert.equal(typeof s.running, 'boolean'); assert.ok(Array.isArray(s.entries))
    for (const item of s.entries) {
      assert.equal(typeof item.id, 'string'); assert.ok(['user', 'output', 'notice'].includes(item.kind)); assert.equal(typeof item.text, 'string'); assert.equal(typeof item.at, 'number')
    }
    return s
  }
  async function waitOutput(task, text) { return ui.until(async () => { const s = await state(task); return output(s).includes(text) && s }, `actual PTY-generated output ${text}`) }
  async function chatView(task) {
    const nativeOpen = await ui.evaluate(() => { const e = document.querySelector('[data-testid="native-drawer"]'); return !!e && !e.hidden && e.getBoundingClientRect().width > 0 })
    if (nativeOpen) await ui.click('[data-testid="native-toggle"]')
    const back = await ui.evaluate(() => {
      const ids = ['chat-mode', 'mode-chat', 'view-chat', 'chat-view-tab', 'chat-back', 'chat-tab']
      for (const id of ids) { const e = document.querySelector(`[data-testid="${id}"]`); if (e && e.getBoundingClientRect().width) return `[data-testid="${id}"]` }
      return null
    })
    if (back) await ui.click(back)
    const visible = await ui.evaluate((id) => { const e = document.querySelector(`[data-testid="chat-pane"][data-task-id="${id}"]`); return !!e && e.getBoundingClientRect().width > 0 }, task.id)
    if (!visible) {
      const button = await ui.locate(['[data-testid="chat-mode-chat"]', '[data-testid="view-chat"]', '[data-testid="chat-back"]'], ['对话', '返回对话', '聊天'])
      await ui.click(button)
    }
    await ui.until(() => ui.evaluate((id) => { const e = document.querySelector(`[data-testid="chat-pane"][data-task-id="${id}"] [data-testid="chat-input"]`); return !!e && !e.disabled && e.getBoundingClientRect().width > 0 }, task.id), 'actual active chat input')
  }
  async function select(task) { await ui.selectTask(task); await chatView(task); await ui.until(async () => { const d = await ui.extras('directories'); return d.cwd === task.cwd }, 'selected task controls actual Extras working directory') }
  async function send(task, text, enter = false) {
    await chatView(task)
    const selector = `[data-testid="chat-pane"][data-task-id="${task.id}"] [data-testid="chat-input"]`
    await ui.observeInput(); await ui.type(selector, text)
    const first = !(await state(task)).running
    const before = audit.ipc.length
    if (enter) await ui.key('Return'); else await ui.click(`[data-testid="chat-pane"][data-task-id="${task.id}"] [data-testid="chat-send"]`)
    // First send starts the explicit tool but MUST NOT deliver the draft until
    // the user has viewed native readiness and clicked the real ready control.
    if (first) {
      await ui.until(() => cliAudit(task).some((item) => item.kind === 'start'), 'first send starts a real PTY only')
      await ui.until(() => ui.evaluate(() => !!document.querySelector('[data-testid="chat-ready-confirm"]')), 'visible first-start manual check')
      await ui.sleep(150)
      assert.deepEqual(cliAudit(task).filter((item) => item.kind === 'input'), [], 'First-start draft must not be sent automatically')
      assert.equal(await ui.evaluate((selector) => document.querySelector(selector)?.value, selector), text)
      assert.ok(await ui.evaluate(() => { const e = document.querySelector('[data-testid="native-drawer"]'); return !!e && !e.hidden }), 'The user must actually see native interaction before ready confirmation')
      await chatView(task)
      await ui.click('[data-testid="chat-ready-confirm"]')
      await ui.until(() => ui.evaluate(() => !document.querySelector('[data-testid="chat-ready-confirm"]')), 'explicit ready check completes')
      await ui.click(`[data-testid="chat-pane"][data-task-id="${task.id}"] [data-testid="chat-send"]`)
    }
    await ui.until(() => audit.ipc.slice(before).some((item) => item.channel === 'desk:chat:send' && item.args[0] === task.id && item.args[1] === text), 'trusted UI input and send reach real chat IPC')
    const events = await ui.trustedEvidence()
    assert.ok(events.some((item) => item.kind === 'input' && item.target === 'chat-input'))
    fs.appendFileSync(path.join(reports, `${phase}-keyboard-evidence.jsonl`), JSON.stringify({ id: task.id, text, enter, events, observedIpc: audit.ipc.slice(before).filter((item) => item.channel.startsWith('desk:chat:')) }) + '\n')
  }
  async function native(task, text) {
    await chatView(task)
    await ui.click(`[data-testid="chat-pane"][data-task-id="${task.id}"] [data-testid="chat-native-link"]`)
    await ui.observeInput()
    const before = audit.ipc.length
    await ui.nativeLine(task.id, text)
    await ui.until(() => cliAudit(task).some((item) => item.kind === 'input' && item.text === text), 'actual CLI receives manual native input')
    const input = audit.ipc.slice(before).filter((item) => item.channel === 'desk:input' && item.args[0] === task.id)
    assert.ok(input.length, 'Native xterm must use real terminal IPC')
    const events = await ui.trustedEvidence()
    assert.ok(events.some((item) => item.kind === 'keypress' && String(item.target).includes('xterm-helper-textarea')))
    fs.appendFileSync(path.join(reports, `${phase}-native-evidence.jsonl`), JSON.stringify({ id: task.id, text, events, input }) + '\n')
  }
  async function fileCard(task) {
    await ui.until(async () => (await ui.extras('artifacts', task.id)).some((file) => file.path === '验收说明.md'), 'real artifact tracker detects task-relative document')
    const filesTab = await ui.locate(['[data-testid="extras-tab-files"]'], ['本次文件'])
    await ui.click(filesTab)
    const selector = await ui.locate(['[data-testid="artifact-item"][data-path="验收说明.md"]', '[data-testid="artifact-card"]', '[data-testid="extras-artifact-card"]', '[data-testid="artifact-open"]', '[data-testid="extras-artifact-open"]'], ['验收说明.md', '预览 验收说明.md', '预览验收说明.md'])
    await ui.click(selector)
    await ui.until(() => ui.evaluate(() => document.querySelector('[data-testid="extras-text-preview"]')?.textContent?.includes('LOCAL_DOCUMENT_PROOF')), 'actual file card opens real static file contents')
    assert.ok(audit.ipc.some((item) => item.channel.endsWith('previewArtifact') && item.args[0] === task.id && item.args[1] === '验收说明.md'))
    return selector
  }
  async function clearSearch() {
    const selector = await ui.locate(['[data-testid="task-search"]', '[data-testid="history-search"]'], ['搜索项目或任务', '搜索任务与历史'], 'input')
    await ui.type(selector, '', true)
  }

  if (!await test('真实产品：预览版本、聊天与产物 API，不使用替代页面', async () => {
    const methods = await ui.evaluate(() => ({ chat: Object.keys(window.desk.chat || {}), extras: Object.keys(window.desk.extras || {}) }))
    for (const name of ['settings', 'configure', 'select', 'state', 'start', 'send', 'search']) assert.ok(methods.chat.includes(name), `Missing chat.${name}`)
    for (const name of ['artifacts', 'previewArtifact']) assert.ok(methods.extras.includes(name), `Missing extras.${name}`)
    assert.equal((await ui.call('list')).version, fixture.version)
  })) return finish()

  if (phase === 'reopen') {
    const saved = JSON.parse(fs.readFileSync(path.join(reports, 'saved.json')))
    const [a, b] = saved.tasks
    if (!await test('重开真实 Electron：任务与逐任务对话持久化，不自动启动/重放', async () => {
      await ui.sleep(350)
      const list = await ui.call('list')
      assert.deepEqual(list.tasks, saved.allTasks); assert.deepEqual(list.projects, saved.projects)
      assert.deepEqual(shells(), []); assert.deepEqual(audit.cp, [])
      for (const task of saved.tasks) {
        const s = await state(task)
        assert.equal(s.running, false)
        assert.deepEqual(userTexts(s), userTexts(saved.states[task.id]))
        for (const entry of saved.states[task.id].entries) assert.ok(s.entries.some((item) => item.id === entry.id && item.text === entry.text && item.kind === entry.kind), 'Saved entries must retain id/kind/text')
        assert.equal(cliAudit(task).filter((item) => item.kind === 'start').length, saved.startCounts[task.id])
        assert.equal(cliAudit(task).filter((item) => item.kind === 'write').length, 1)
      }
    })) return finish()
    if (!await test('重开后实际点击历史任务：显示记录与停止状态，无隐式启动', async () => {
      await select(a)
      assert.equal((await state(a)).running, false)
      assert.ok(await ui.evaluate(() => document.querySelector('[data-testid="chat-context-notice"]')?.textContent?.includes('历史')))
      assert.ok(await ui.evaluate((token) => document.querySelector('[data-testid="chat-messages"]')?.textContent?.includes(token), saved.searchToken))
      assert.deepEqual(shells(), [])
      assert.equal(cliAudit(a).filter((item) => item.kind === 'start').length, saved.startCounts[a.id])
    })) return finish()
    if (!await test('重开后真实历史搜索和文件预览仍可用，但不重放写入', async () => {
      const hits = await ui.chat('search', saved.searchToken)
      assert.ok(hits.some((item) => item.id === a.id)); assert.ok(!hits.some((item) => item.id === b.id))
      await fileCard(a)
      assert.equal(cliAudit(a).filter((item) => item.kind === 'write').length, 1)
      assert.equal((await state(a)).running, false)
    })) return finish()
    if (!await test('重开后明确点击开始才启动新 PTY；旧输入/确认绝不重放', async () => {
      await select(b)
      const start = await ui.locate(['[data-testid="chat-start"]', '[data-testid="chat-empty-start"]', '[data-testid="task-start"]'], ['开始', '重新开始', '启动本机工具'])
      await ui.click(start)
      await ui.until(() => cliAudit(b).filter((item) => item.kind === 'start').length === saved.startCounts[b.id] + 1, 'explicit start creates exactly one fresh PTY')
      await ui.sleep(200)
      assert.equal((await state(b)).running, true)
      assert.deepEqual(cliAudit(b).filter((item) => item.session === saved.startCounts[b.id] + 1 && item.kind === 'input'), [])
      assert.equal(cliAudit(b).filter((item) => item.kind === 'write').length, 1)
      assert.deepEqual(shells(), [])
    })) return finish()
    await test('重开后依然非 SDK、非模型账号链路', async () => {
      assert.deepEqual(audit.modelLoads, []); assert.deepEqual(audit.legacyReads, []); assert.ok(!fs.existsSync(path.join(reports, 'model-cli.log')))
    })
    return finish()
  }

  if (!await test('空启动不运行命令、不找模型、不访问模型或账号文件', async () => {
    await ui.sleep(250)
    const list = await ui.call('list'); assert.deepEqual(list.tasks, []); assert.deepEqual(list.projects, [])
    assert.deepEqual(audit.cp, []); assert.deepEqual(shells(), []); assert.deepEqual(audit.modelLoads, []); assert.deepEqual(audit.legacyReads, [])
    assert.ok(!audit.ipc.some((item) => /desk:(?:input|restart|open)|desk:chat:(?:start|send)/.test(item.channel)))
  })) return finish()
  if (!await test('对话配置拒绝普通 shell/命令启动器，不能靠设置误执行聊天文本', async () => {
    const original = await ui.chat('settings')
    for (const file of ['/bin/bash', '/bin/sh', 'cmd.exe', 'powershell.exe', 'npm', 'npx']) {
      await assert.rejects(ui.chat('configure', file, []), /shell|解释器|启动器|cmd|工具/i)
      assert.deepEqual(await ui.chat('settings'), original)
    }
  })) return finish()

  let tasks
  if (!await test('真实项目选择与任务创建：独立特殊字符目录，元信息不自动启动', async () => {
    await ui.click('[data-testid="add-project"]')
    await ui.until(async () => (await ui.call('list')).projects.length === 1, 'actual native directory selection A')
    // 主进程已加入 A 不代表 React 的 refresh/finally 已完成。等真实项目行和可用按钮。
    await ui.until(() => ui.evaluate(() => !!document.querySelector('[data-testid="project-select"]') && !document.querySelector('[data-testid="add-project"]')?.disabled), 'first project rendered; picker enabled again')
    await ui.click('[data-testid="add-project"]')
    await ui.until(async () => (await ui.call('list')).projects.length === 2, 'actual native directory selection B')
    const list = await ui.call('list')
    const pa = list.projects.find((item) => item.path === fixture.projectA); const pb = list.projects.find((item) => item.path === fixture.projectB)
    assert.ok(pa && pb)
    const ids = []
    for (const [project, title, isolated] of [[pa, '整理验收文档 · 对话 A', true], [pa, '另一个任务 · 对话 B', true], [pb, '普通终端误路由防护', true]]) ids.push((await ui.call('newTask', project.id, title, isolated)).id)
    const created = await ui.call('list'); tasks = ids.map((id) => created.tasks.find((task) => task.id === id))
    assert.ok(tasks[0].cwd.startsWith(fixture.projectA + path.sep)); assert.notEqual(tasks[0].cwd, tasks[1].cwd)
    assert.deepEqual(shells(), []); assert.deepEqual(audit.cp, [])
    await ui.reload()
    await ui.click(await ui.locate(['[data-testid="app-settings"]', '[data-testid="settings-open"]', '[data-testid="setup-open"]'], ['设置本机工具', '本机工具设置', '设置']))
    await ui.until(() => ui.evaluate(() => !!document.querySelector('[data-testid="settings-executable"]')), 'actual settings dialog')
    await ui.type('[data-testid="settings-executable"]', '/usr/bin/python3', true)
    await ui.type('[data-testid="settings-args"]', fixture.program, true)
    await ui.click('[data-testid="dialog-submit"]')
    await ui.until(async () => (await ui.chat('settings')).executable === fs.realpathSync('/usr/bin/python3'), 'actual settings save persists separate canonical executable/argv')
    assert.deepEqual(await ui.chat('settings'), { executable: fs.realpathSync('/usr/bin/python3'), args: [fixture.program] })
    await ui.until(() => ui.evaluate(() => !document.querySelector('[data-testid="dialog-settings"]')), 'actual settings modal closes after UI refresh')
  })) return finish()
  const [a, b, ordinary] = tasks
  const searchToken = 'QA_HISTORY_ONLY_A_' + crypto.randomBytes(5).toString('hex')
  if (!await test('实际点击任务仅选择，不启动；发送按钮 → 真实 PTY 对话回复', async () => {
    await select(a); assert.equal((await state(a)).running, false); assert.deepEqual(cliAudit(a), []); assert.deepEqual(shells(), [])
    await send(a, `你好，请记住这段验收文字：${searchToken}`)
    await waitOutput(a, 'LOCAL_REPLY_PROOF')
    const logs = cliAudit(a); const started = logs.find((item) => item.kind === 'start')
    assert.ok(started?.tty); assert.equal(started.cwd, a.cwd)
    assert.ok(descendants().some((row) => row.pid === started.pid && row.command.includes(fixture.program)), 'Real directly spawned CLI process required')
    assert.deepEqual(shells(), [], 'Chat must directly run the configured program without a shell wrapper')
    assert.ok(await ui.evaluate((token) => document.querySelector('[data-testid="chat-entry-output"]')?.parentElement?.textContent?.includes(token), searchToken))
  })) return finish()
  if (!await test('聊天里的 shell 命令只作为数据，真实程序输出转换证明且不产出副作用', async () => {
    const sentinel = path.join(a.cwd, 'SHOULD-NOT-EXECUTE.txt')
    const command = `touch '${sentinel}'`
    await send(a, command)
    await waitOutput(a, `sha256=${crypto.createHash('sha256').update(command).digest('hex').slice(0, 12)}`)
    assert.ok(!fs.existsSync(sentinel)); assert.deepEqual(shells(), [])
    assert.ok(cliAudit(a).some((item) => item.kind === 'input' && item.text === command))
  })) return finish()
  if (!await test('实际 Enter 发送文档请求后等待人工确认；无自动 y/批准/写文件', async () => {
    await send(a, '请整理一份验收文档', true)
    await waitOutput(a, 'NATIVE_APPROVAL_REQUIRED')
    await ui.sleep(400)
    assert.ok(!fs.existsSync(document(a)))
    const logs = cliAudit(a)
    assert.equal(logs.filter((item) => item.kind === 'write').length, 0)
    assert.ok(!logs.some((item) => item.kind === 'input' && ['y', 'yes', '批准', '确认'].includes(item.text)))
    assert.ok(!audit.ipc.some((item) => item.args.some((arg) => typeof arg === 'string' && /dangerously-skip|bypass-permissions|--yolo|auto-approve/.test(arg))))
  })) return finish()
  if (!await test('真实原生交互先 n 取消不写入，再单独 y 确认才生成文档', async () => {
    await native(a, 'n'); await ui.until(() => cliAudit(a).some((item) => item.kind === 'cancel'), 'native n actually cancels')
    assert.ok(!fs.existsSync(document(a)))
    await chatView(a)
    await send(a, '请重新整理验收文档')
    await waitOutput(a, 'NATIVE_APPROVAL_REQUIRED')
    await native(a, 'y')
    await ui.until(() => fs.existsSync(document(a)), 'manual native confirmation creates actual document')
    assert.equal(cliAudit(a).filter((item) => item.kind === 'write').length, 1)
    await chatView(a)
    assert.ok(fs.readFileSync(document(a), 'utf8').includes('LOCAL_DOCUMENT_PROOF'))
  })) return finish()
  if (!await test('原生交互后再次聊天：不同新内容的真实工具回复必须显示聊天卡片', async () => {
    const text = '原生交互已经完成，请回答这条全新的后续消息：POST_NATIVE_' + crypto.randomBytes(7).toString('hex')
    const proof = 'sha256=' + crypto.createHash('sha256').update(text).digest('hex').slice(0, 12)
    assert.ok(!text.includes(proof), 'Expected transformed output cannot be satisfied by saved user input')
    const previous = (await state(a)).entries.filter((entry) => entry.kind === 'output').length
    await send(a, text)
    await waitOutput(a, proof)
    assert.ok((await state(a)).entries.filter((entry) => entry.kind === 'output').length > previous)
    await ui.until(() => ui.evaluate((proof) => [...document.querySelectorAll('[data-testid="chat-entry-output"]')].some((card) => card.textContent.includes(proof)), proof), 'new post-native tool response rendered in actual chat output card, not only in xterm or user history')
    assert.ok(cliAudit(a).some((item) => item.kind === 'input' && item.text === text))
    fs.writeFileSync(path.join(reports, 'post-native-chat-evidence.json'), JSON.stringify({ text, proof, transformedOutputNotPresentInInput: true, actualRenderedOutputCard: true }, null, 2) + '\n')
  })) return finish()
  if (!await test('真实产出文件卡片 → 静态文档预览与交付真实界面截图', async () => {
    await fileCard(a)
    assert.ok(await ui.evaluate(() => document.querySelector('[data-testid="chat-entry-output"]') !== null))
    await ui.sleep(200)
    fs.writeFileSync(path.join(reports, 'chat-preview.png'), (await win.webContents.capturePage()).toPNG())
    event('real-window-screenshot', { file: path.join(reports, 'chat-preview.png'), noInjectedMessages: true, noImageSynthesis: true })
  })) return finish()
  if (!await test('活动普通 shell 拒绝聊天输入，不落入 desk.input、无副作用', async () => {
    const sentinel = path.join(ordinary.cwd, 'CHAT-MUST-NOT-HIT-SHELL.txt')
    event('explicit-shell-safety-probe', { id: ordinary.id })
    assert.equal((await ui.call('open', ordinary.id, 80, 24)).running, true)
    assert.ok(shells().length >= 1, 'This safety assertion must use a genuinely live ordinary shell')
    const before = audit.ipc.length
    await assert.rejects(ui.chat('send', ordinary.id, `touch '${sentinel}'`))
    await ui.sleep(150)
    assert.ok(!fs.existsSync(sentinel))
    assert.ok(!audit.ipc.slice(before).some((item) => item.channel === 'desk:input'))
    assert.deepEqual(userTexts(await state(ordinary)), [])
    await ui.call('stop', ordinary.id)
    await ui.until(() => shells().length === 0, 'ordinary safety-test shell stopped')
    // The safety probe explicitly called the low-level terminal open API, which
    // changes backend activeId outside React. Switch through B to synchronize
    // the genuine UI selection effect again; never mutate UI state or handlers.
    await select(b)
    await select(a)
  })) return finish()
  if (!await test('切换任务真实 UI：运行 A 保持不重启，B 记录/文件/预览不串', async () => {
    const startsA = cliAudit(a).filter((item) => item.kind === 'start').length
    await select(b)
    assert.equal((await state(b)).running, false); assert.deepEqual(userTexts(await state(b)), [])
    assert.ok(!(await ui.extras('artifacts', b.id)).some((item) => item.path === '验收说明.md'))
    assert.ok(!await ui.evaluate((token) => document.querySelector('[data-testid="chat-messages"]')?.textContent?.includes(token), searchToken))
    assert.ok(!await ui.evaluate(() => document.querySelector('[data-testid="extras-text-preview"]')?.textContent?.includes('LOCAL_DOCUMENT_PROOF')))
    await assert.rejects(ui.extras('previewArtifact', b.id, path.relative(b.cwd, document(a)).split(path.sep).join('/')))
    await send(b, '你好，我是另一个完全独立的任务')
    await waitOutput(b, 'LOCAL_REPLY_PROOF')
    await send(b, '请整理 B 的文档')
    await waitOutput(b, 'NATIVE_APPROVAL_REQUIRED')
    assert.ok(!fs.existsSync(document(b)))
    await native(b, 'y'); await ui.until(() => fs.existsSync(document(b)), 'B manually confirmed document')
    await chatView(b); await fileCard(b)
    assert.notEqual(fs.readFileSync(document(a), 'utf8'), fs.readFileSync(document(b), 'utf8'), 'Same filenames must refer to different per-task file contents')
    await select(a)
    assert.equal((await state(a)).running, true)
    assert.equal(cliAudit(a).filter((item) => item.kind === 'start').length, startsA)
    assert.ok(output(await state(a)).includes(searchToken))
    await fileCard(a)
  })) return finish()
  if (!await test('真实历史搜索框按对话正文找到 A 而非 B，点击结果回看', async () => {
    const search = await ui.locate(['[data-testid="task-search"]', '[data-testid="history-search"]'], ['搜索项目或任务', '搜索任务与历史'], 'input')
    await ui.observeInput(); await ui.type(search, searchToken)
    await ui.until(() => audit.ipc.some((item) => item.channel === 'desk:chat:search' && item.args[0] === searchToken), 'actual UI search delegates to persisted history search')
    const hits = await ui.chat('search', searchToken)
    assert.ok(hits.some((item) => item.id === a.id)); assert.ok(!hits.some((item) => item.id === b.id))
    const result = await ui.locate([`[data-testid="history-result"][data-task-id="${a.id}"]`, `[data-testid="history-search-result"][data-task-id="${a.id}"]`, '[data-testid="history-result"]'], [a.title])
    assert.ok(await ui.evaluate((title) => [...document.querySelectorAll('[data-testid="history-result"]')].every((e) => e.querySelector('strong')?.textContent === title), a.title))
    await ui.click(result)
    await ui.until(() => ui.evaluate((token) => document.querySelector('[data-testid="chat-messages"]')?.textContent?.includes(token), searchToken), 'actual search result navigates to saved chat')
    await ui.trustedEvidence(); await clearSearch(); await select(a)
  })) return finish()
  if (!await test('真实 renderer 重载保留当前 PTY、按任务对话和文件，无重放确认', async () => {
    const before = await state(a)
    const starts = cliAudit(a).filter((item) => item.kind === 'start').length
    await ui.reload(); await select(a)
    assert.equal((await state(a)).running, true)
    assert.deepEqual(userTexts(await state(a)), userTexts(before))
    assert.equal(cliAudit(a).filter((item) => item.kind === 'start').length, starts)
    assert.equal(cliAudit(a).filter((item) => item.kind === 'write').length, 1)
    await fileCard(a)
  })) return finish()
  if (!await test('本机对话程序主动退出后停止，无 fallback shell；直接 send 不自动重启', async () => {
    await send(a, '退出')
    await ui.until(async () => !(await state(a)).running, 'CLI exited and real chat state stopped')
    await waitOutput(a, 'LOCAL_DIALOGUE_EXIT')
    const starts = cliAudit(a).filter((item) => item.kind === 'start').length
    await assert.rejects(ui.chat('send', a.id, '停止后的文字不得执行'))
    await ui.sleep(150)
    assert.equal(cliAudit(a).filter((item) => item.kind === 'start').length, starts)
    assert.deepEqual(shells(), [], 'No shell may appear after the configured program exits')
    assert.ok(!userTexts(await state(a)).includes('停止后的文字不得执行'))
    await ui.until(() => ui.evaluate(() => document.querySelector('[data-testid="chat-status"]')?.textContent === '未启动' && !!document.querySelector('[data-testid="chat-context-notice"]')), 'real UI acknowledges stopped program before final screenshot')
  })) return finish()
  if (!await test('记录/事件与任务隔离、无 SDK/账号读写，保存重开基线', async () => {
    const aState = await state(a); const bState = await state(b)
    assert.ok(!userTexts(bState).some((text) => text.includes(searchToken)))
    assert.ok(!userTexts(aState).some((text) => text.includes('另一个完全独立')))
    assert.deepEqual(audit.modelLoads, []); assert.deepEqual(audit.legacyReads, []); assert.ok(!fs.existsSync(path.join(reports, 'model-cli.log')))
    assert.ok(!audit.cp.some((item) => /claude|codex|gemini|curl|wget/i.test(item.file)))
    assert.equal(cliAudit(a).filter((item) => item.kind === 'write').length, 1); assert.equal(cliAudit(b).filter((item) => item.kind === 'write').length, 1)
    const list = await ui.call('list')
    fs.writeFileSync(path.join(reports, 'saved.json'), JSON.stringify({ tasks: [a, b], allTasks: list.tasks, projects: list.projects, searchToken, states: { [a.id]: aState, [b.id]: bState }, startCounts: { [a.id]: cliAudit(a).filter((item) => item.kind === 'start').length, [b.id]: cliAudit(b).filter((item) => item.kind === 'start').length } }, null, 2) + '\n')
    await fileCard(a)
    await ui.sleep(150)
    fs.writeFileSync(path.join(reports, 'chat-preview.png'), (await win.webContents.capturePage()).toPNG())
    assert.equal((await state(b)).running, true, 'B intentionally remains live so actual app.quit exercises PTY cleanup')
  })) return finish()
  return finish()
}
module.exports = { runSuite }
