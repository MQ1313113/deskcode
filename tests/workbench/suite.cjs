const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { createUi } = require('./ui.cjs')
const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`
const token = () => crypto.randomBytes(10).toString('hex')
const strip = (text) => text.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '')
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function shellDescendants() {
  const rows = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return [{ pid: Number(name), ppid: Number(fields[1]), command: fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0') }]
    } catch { return [] }
  })
  const mine = new Set([process.pid])
  for (let i = 0; i < 12; i++) for (const row of rows) if (mine.has(row.ppid)) mine.add(row.pid)
  return rows.filter((row) => row.pid !== process.pid && mine.has(row.pid) && /^(?:bash|sh|zsh|python\d?|claude|codex|gemini|curl|wget)$/.test(path.basename(row.command[0] || '')))
}

async function runSuite(win, context) {
  const { root, reports, fixture, audit, event, phase } = context
  const ui = createUi(win)
  const tests = []
  const known = []
  async function test(name, fn) {
    const start = Date.now()
    try {
      await fn()
      tests.push({ name, status: 'pass', durationMs: Date.now() - start })
      console.log(`PASS ${name}`)
      return true
    } catch (error) {
      const entry = { name, status: 'fail', durationMs: Date.now() - start, error: error.stack || String(error) }
      tests.push(entry)
      console.error(`FAIL ${name}\n${entry.error}`)
      try {
        fs.writeFileSync(path.join(reports, `${phase}-${tests.length}-failure.png`), (await win.webContents.capturePage()).toPNG())
        fs.writeFileSync(path.join(reports, `${phase}-${tests.length}-failure.html`), await ui.evaluate(() => document.documentElement.outerHTML))
      } catch (e) { entry.captureError = String(e) }
      return false
    }
  }
  async function subscribe() {
    await ui.evaluate(() => {
      for (const off of window.__qaOff || []) off()
      window.__qaOutput = []
      window.__qaExit = []
      window.__qaOff = [window.desk.onOutput((item) => window.__qaOutput.push(item)), window.desk.onExit((item) => window.__qaExit.push(item))]
    })
  }
  const outputs = (id) => ui.evaluate((id) => window.__qaOutput.filter((item) => item.id === id), id)
  async function waitForLine(id, marker, timeout = 7000) {
    const regex = new RegExp(`(?:^|\\n)${escapeRegex(marker)}:([^\\n]*)\\n`)
    return ui.until(async () => {
      const data = strip((await outputs(id)).map((item) => item.data).join(''))
      const match = data.match(regex)
      return match ? { value: match[1], text: data } : null
    }, `actual shell output ${marker} (not echoed command text)`, timeout)
  }
  function pythonCommand(code, marker) {
    // The expected contiguous marker is NOT present in the command. Shell echo
    // cannot satisfy the framed output assertion; the interpreter must execute it.
    const prefix = marker.slice(0, 3)
    const suffix = marker.slice(3)
    return `python3 -c ${quote(`import os,sys,json,base64; ${code}; print('\\n' + ${JSON.stringify(prefix)} + ${JSON.stringify(suffix)} + ':' + base64.b64encode(json.dumps(result,ensure_ascii=False).encode()).decode(), flush=True)`)}\r`
  }
  async function probe(id, code, setup = '') {
    const marker = `QA_${token()}`
    const command = setup + pythonCommand(code, marker)
    assert.ok(!command.includes(marker), 'Expected output marker must never be literal input/echo')
    await ui.call('input', id, command)
    const line = await waitForLine(id, marker)
    return JSON.parse(Buffer.from(line.value, 'base64').toString('utf8'))
  }
  function validateSnapshot(snapshot) {
    assert.equal(typeof snapshot?.buffer, 'string')
    assert.equal(typeof snapshot?.running, 'boolean')
    assert.ok(Number.isInteger(snapshot?.seq) && snapshot.seq >= 0, 'open/restart seq must be a nonnegative integer')
  }
  async function cleanup() {
    for (const task of known) { try { await ui.call('stop', task.id) } catch {} }
    await ui.sleep(400)
  }
  async function finish() {
    await cleanup()
    const failed = tests.filter((item) => item.status !== 'pass').length
    return { phase, electron: process.versions.electron, chromium: process.versions.chrome, passed: tests.length - failed, failed, tests }
  }
  const ready = await test('受测新版能力：window.desk 固定终端合同与版本', async () => {
    const methods = await ui.evaluate(() => Object.keys(window.desk).filter((name) => typeof window.desk[name] === 'function'))
    for (const name of ['list', 'addProject', 'newTask', 'open', 'input', 'resize', 'stop', 'restart', 'onOutput', 'onExit', 'reveal', 'openFile']) assert.ok(methods.includes(name), `Missing real preload capability: ${name}`)
    const list = await ui.call('list')
    assert.ok(Array.isArray(list.projects) && Array.isArray(list.tasks), 'list() must return {projects,tasks,version}')
    assert.equal(list.version, '0.4.0')
  })
  if (!ready) return finish()

  if (phase === 'reopen') {
    const saved = JSON.parse(fs.readFileSync(path.join(reports, 'saved-tasks.json')))
    known.push(...saved.tasks)
    if (!await test('重新打开保存任务：标题/目录/编号存在，启动不找模型、不跑/重放命令', async () => {
      await ui.sleep(250)
      const list = await ui.call('list')
      assert.deepEqual(list.tasks, saved.tasks)
      assert.deepEqual(list.projects, saved.projects)
      assert.deepEqual(shellDescendants(), [], 'App relaunch must not create a shell for saved tasks')
      assert.deepEqual(audit.cp, [], 'No command/probe child_process calls at app relaunch')
      assert.deepEqual(audit.modelLoads, [])
      assert.deepEqual(audit.legacyReads, [])
      assert.ok(!audit.ipc.some((item) => item.channel === 'desk:input' || item.channel === 'desk:restart'))
      for (const task of saved.tasks) {
        const snapshot = await ui.call('open', task.id, 80, 24)
        validateSnapshot(snapshot)
        assert.equal(snapshot.running, false, 'A previously started task must remain stopped until explicit restart')
        assert.equal(snapshot.buffer, '', 'Transient terminal output must not be persisted/replayed on app restart')
      }
      assert.equal(fs.readFileSync(saved.counter, 'utf8'), '1\n', 'Old command must not be replayed')
    })) return finish()
    await subscribe()
    if (!await test('重开保存任务 UI 保持已停止，用户点击重新打开后才得到新 shell', async () => {
      const task = saved.tasks[0]
      const pane = await ui.selectTask(task, 'stopped')
      const before = audit.ipc.filter((item) => item.channel === 'desk:restart').length
      await ui.click(`${pane} [data-testid="terminal-restart"]`)
      await ui.until(() => ui.evaluate((id) => document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"]`)?.getAttribute('data-phase') === 'running', task.id), 'explicit UI restart')
      assert.equal(audit.ipc.filter((item) => item.channel === 'desk:restart').length, before + 1)
      const result = await probe(task.id, 'result={"tty":sys.stdin.isatty(),"state":os.environ.get("DC_QA_STATE"),"cwd":os.getcwd()}')
      assert.deepEqual(result, { tty: true, state: null, cwd: task.cwd })
      assert.equal(fs.readFileSync(saved.counter, 'utf8'), '1\n')
    })) return finish()
    return finish()
  }

  if (!await test('空启动：无任务、不运行命令、不定位模型/读取旧帐号设置', async () => {
    await ui.sleep(350)
    const list = await ui.call('list')
    assert.deepEqual(list.projects, [])
    assert.deepEqual(list.tasks, [])
    assert.deepEqual(audit.cp, [], 'An empty workbench must not exec even an environment/model probe')
    assert.deepEqual(shellDescendants(), [], 'Empty UI must not start a shell')
    assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1, 'Network namespace must have no configured IPv4 routes')
    assert.deepEqual(audit.modelLoads, [], 'Must not load model SDKs')
    assert.deepEqual(audit.legacyReads, [], 'Must not touch fake legacy model/account/settings files')
    assert.ok(!audit.ipc.some((item) => /models:|env:|desk:(?:open|input|restart)/.test(item.channel)), 'Empty renderer must not probe models or open/input a terminal')
    assert.ok(!fs.existsSync(path.join(reports, 'model-cli.log')))
  })) return finish()

  if (!await test('中文与特殊字符项目路径；新任务只保存，不自动启动 shell', async () => {
    await ui.call('addProject')
    await ui.call('addProject')
    const list = await ui.call('list')
    assert.equal(list.projects.length, 2)
    assert.deepEqual(list.projects.map((item) => item.path).sort(), [fixture.projectA, fixture.projectB].sort())
    const pa = list.projects.find((item) => item.path === fixture.projectA)
    const pb = list.projects.find((item) => item.path === fixture.projectB)
    const plans = [[pa.id, '验收 A · 中文 $ 特殊字符', false], [pa.id, '验收 B · 独立目录', true], [pb.id, '验收 C · 不同项目', false]]
    const ids = []
    for (const args of plans) { const created = await ui.call('newTask', ...args); assert.equal(typeof created.id, 'string'); ids.push(created.id) }
    const tasks = (await ui.call('list')).tasks
    known.push(...ids.map((id) => tasks.find((item) => item.id === id)))
    assert.ok(known.every(Boolean))
    assert.equal(known[0].cwd, fixture.projectA)
    assert.equal(known[2].cwd, fixture.projectB)
    assert.ok(known[1].cwd.startsWith(fixture.projectA + path.sep) && known[1].cwd !== fixture.projectA)
    assert.deepEqual(shellDescendants(), [], 'newTask is metadata only, not implicit shell launch')
    assert.deepEqual(audit.cp, [])
  })) return finish()
  const [a, b, c] = known
  // A real UI reload refreshes newly created IPC metadata; no React store/test setter.
  await ui.reload()
  await subscribe()
  if (!await test('实际 UI 打开任务：真实交互式 TTY 与隔离 HOME', async () => {
    await ui.selectTask(a)
    const snapshot = await ui.call('open', a.id, 96, 28)
    validateSnapshot(snapshot)
    assert.equal(snapshot.running, true)
    const result = await probe(a.id, 'result={"stdin":sys.stdin.isatty(),"stdout":sys.stdout.isatty(),"stderr":sys.stderr.isatty(),"cwd":os.getcwd(),"home":os.path.expanduser("~")}')
    assert.deepEqual(result, { stdin: true, stdout: true, stderr: true, cwd: a.cwd, home: path.join(root, 'home') })
  })) return finish()

  if (!await test('真实来回交互：Python read() 接收中文，输出反转结果而非命令回显', async () => {
    const marker = `QA_${token()}`
    const readyMarker = `READY_${token()}`
    const payload = '往返中文 $ [1] & 空格'
    const code = `import sys; print('\\n'+'${readyMarker.slice(0, 3)}'+'${readyMarker.slice(3)}'+':ready',flush=True); value=input(); print('\\n'+'${marker.slice(0, 3)}'+'${marker.slice(3)}'+':'+value[::-1],flush=True)`
    const command = `python3 -c ${quote(code)}\r`
    assert.ok(!command.includes(marker) && !command.includes(readyMarker))
    await ui.call('input', a.id, command)
    await waitForLine(a.id, readyMarker)
    await ui.call('input', a.id, payload + '\r')
    assert.equal((await waitForLine(a.id, marker)).value, [...payload].reverse().join(''))
  })) return finish()

  if (!await test('真实 UI 键盘 → xterm → 原生 shell → 输出，并保存交付截图', async () => {
    const marker = `UI_${token()}`
    const code = 'result={"source":"trusted xterm keyboard","tty":sys.stdin.isatty(),"cwd":os.getcwd()}'
    const command = pythonCommand(code, marker).replace(/\r$/, '')
    assert.ok(!command.includes(marker))
    const before = audit.ipc.length
    const keyboard = await ui.keyboardLine(a, command)
    const result = JSON.parse(Buffer.from((await waitForLine(a.id, marker)).value, 'base64').toString('utf8'))
    assert.deepEqual(result, { source: 'trusted xterm keyboard', tty: true, cwd: a.cwd })
    const nativeInput = audit.ipc.slice(before).filter((item) => item.channel === 'desk:input' && item.args[0] === a.id)
    assert.ok(nativeInput.length > 0, 'Real xterm must route the trusted keyboard through actual IPC')
    fs.writeFileSync(path.join(reports, 'keyboard-evidence.json'), JSON.stringify({ keyboard, observedIpcCount: nativeInput.length, marker, actualResult: result, commandDoesNotContainMarker: true }, null, 2) + '\n')
    await ui.sleep(120)
    fs.writeFileSync(path.join(reports, 'terminal.png'), (await win.webContents.capturePage()).toPNG())
    event('screenshot', { file: path.join(reports, 'terminal.png') })
  })) return finish()

  await test('系统剪贴板实际粘贴按钮：不额外回车；多行先确认且取消不发送', async () => {
    const { clipboard } = require('electron')
    const pane = `[data-testid="terminal-pane"][data-task-id="${a.id}"]`
    await ui.evaluate(() => {
      window.__qaSystemPaste = []
      document.addEventListener('paste', (event) => window.__qaSystemPaste.push({ trusted: event.isTrusted, target: event.target?.getAttribute('data-testid'), text: event.clipboardData?.getData('text/plain') }), true)
    })
    async function pasteThroughPanel(text) {
      clipboard.writeText(text)
      await ui.click(`${pane} [data-testid="terminal-paste"]`)
      await ui.until(() => ui.evaluate(() => Boolean(document.querySelector('[data-testid="paste-dialog"]'))), 'visible explicit paste dialog')
      await ui.click(`${pane} [data-testid="paste-input"]`)
      // Native Electron Edit > Paste emits a trusted Chromium paste event from the
      // real OS clipboard. No textarea.value assignment or synthetic paste event.
      win.webContents.paste()
      await ui.until(() => ui.evaluate((text) => document.querySelector('[data-testid="paste-input"]')?.value === text, text), 'real system clipboard populates visible paste panel')
      await ui.click(`${pane} [data-testid="paste-confirm"]`)
    }
    const marker = `PASTE_${token()}`
    const command = `printf '\\n%s%s:%s\\n' 'PASTE_' '${marker.slice(6)}' 'ok'`
    assert.ok(!command.includes(marker))
    await pasteThroughPanel(command)
    await ui.until(() => {
      const lastInput = audit.ipc.filter((item) => item.channel === 'desk:input' && item.args[0] === a.id).at(-1)
      return lastInput?.args[1]?.includes(command)
    }, 'explicit panel send reaches xterm with real system clipboard; browser permission must not be stubbed', 2000)
    await ui.sleep(100)
    assert.ok(!strip((await outputs(a.id)).map((item) => item.data).join('')).includes(marker + ':ok'), 'Single-line paste must not add Return or execute immediately')
    await ui.key('Return')
    assert.equal((await waitForLine(a.id, marker)).value, 'ok')
    const multi = `MULTI_${token()}`
    const text = `printf '\\n%s%s:%s\\n' 'MULTI_' '${multi.slice(6)}' 'confirmed'\n`
    await ui.evaluate(() => {
      window.__qaPasteConfirm = []
      window.confirm = (message) => { window.__qaPasteConfirm.push({ message, approved: false }); return false }
    })
    const before = audit.ipc.filter((item) => item.channel === 'desk:input' && item.args[0] === a.id).length
    await pasteThroughPanel(text)
    const cancelled = await ui.until(() => ui.evaluate(() => window.__qaPasteConfirm.length && window.__qaPasteConfirm), 'multiline paste confirmation before sending', 2000)
    assert.ok(/换行|控制字符/.test(cancelled[0].message))
    assert.equal(audit.ipc.filter((item) => item.channel === 'desk:input' && item.args[0] === a.id).length, before, 'Cancelled multiline paste must not send any bytes')
    assert.equal(await ui.evaluate(() => document.querySelector('[data-testid="paste-input"]')?.value), text, 'Cancelled unsafe paste remains visible for review')
    await ui.evaluate(() => { window.confirm = (message) => { window.__qaPasteConfirm.push({ message, approved: true }); return true } })
    await ui.click(`${pane} [data-testid="paste-confirm"]`)
    await ui.until(() => ui.evaluate(() => window.__qaPasteConfirm.some((item) => item.approved)), 'explicit multiline paste approval')
    await ui.key('Return')
    assert.equal((await waitForLine(a.id, multi)).value, 'confirmed')
    const confirmations = await ui.evaluate(() => window.__qaPasteConfirm)
    const pasteEvents = await ui.evaluate(() => window.__qaSystemPaste)
    assert.equal(pasteEvents.length, 2)
    assert.ok(pasteEvents.every((event) => event.trusted && event.target === 'paste-input'), 'Panel pastes must be trusted Chromium system paste events')
    assert.deepEqual(pasteEvents.map((event) => event.text), [command, text])
    fs.writeFileSync(path.join(reports, 'clipboard-evidence.json'), JSON.stringify({ markers: [marker, multi], confirmations, pasteEvents, pasteDriver: 'Electron webContents.paste', explicitPanelSend: true, realSystemClipboard: true, browserPermissionUnchanged: true }, null, 2) + '\n')
    clipboard.clear()
  })

  // A failed real permission/paste assertion must not leave a pending input line
  // that would contaminate the remaining independent terminal acceptance checks.
  if (await ui.evaluate(() => Boolean(document.querySelector('[data-testid="paste-dialog"]')))) await ui.key('Escape')
  await ui.click(`[data-testid="terminal-pane"][data-task-id="${a.id}"] .xterm-screen`)
  await ui.key('C', ['control'])
  require('electron').clipboard.clear()
  await ui.evaluate(() => { window.confirm = () => true })
  await ui.sleep(60)

  const secret = `state-${token()}`
  if (!await test('任务切换保持终端与 shell 状态；同项目独立目录及跨项目状态隔离', async () => {
    assert.equal((await probe(a.id, 'result=os.environ.get("DC_QA_STATE")', `export DC_QA_STATE=${quote(secret)}; `)), secret)
    const beforeA = await ui.call('open', a.id, 96, 28)
    await ui.selectTask(b)
    assert.deepEqual(await probe(b.id, 'result={"cwd":os.getcwd(),"state":os.environ.get("DC_QA_STATE")}'), { cwd: b.cwd, state: null })
    await ui.selectTask(c)
    assert.deepEqual(await probe(c.id, 'result={"cwd":os.getcwd(),"state":os.environ.get("DC_QA_STATE")}'), { cwd: c.cwd, state: null })
    await ui.selectTask(a)
    const afterA = await ui.call('open', a.id, 96, 28)
    assert.equal(afterA.running, true)
    assert.ok(afterA.buffer.includes(secret), 'Switch must retain scrollback')
    assert.ok(afterA.seq >= beforeA.seq)
    assert.equal(await probe(a.id, 'result=os.environ.get("DC_QA_STATE")'), secret, 'Switch must not replace the shell')
    assert.ok(!audit.ipc.some((item) => item.channel === 'desk:stop' || item.channel === 'desk:restart'), 'Task switching must not stop or restart a terminal')
  })) return finish()

  if (!await test('终端尺寸传到真实 TTY；可见 UI resize 跟随窗口', async () => {
    await ui.call('resize', b.id, 113, 37)
    assert.deepEqual(await probe(b.id, 'result=[os.get_terminal_size(0).columns,os.get_terminal_size(0).lines]'), [113, 37])
    const before = await ui.evaluate((id) => document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"] [data-testid="terminal-size"]`)?.textContent, a.id)
    win.setContentSize(1180, 760)
    const next = await ui.until(() => ui.evaluate((id, before) => {
      const text = document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"] [data-testid="terminal-size"]`)?.textContent
      return text && text !== before && text
    }, a.id, before), 'xterm fit responds to actual window resize')
    const dimensions = next.match(/(\d+)\s*[×x]\s*(\d+)/)
    assert.ok(dimensions, `Expected UI size C × R, got ${next}`)
    const size = await probe(a.id, 'result=[os.get_terminal_size(0).columns,os.get_terminal_size(0).lines]')
    assert.deepEqual(size, [Number(dimensions[1]), Number(dimensions[2])])
    win.setContentSize(1360, 880)
    await ui.sleep(150)
  })) return finish()

  if (!await test('实际 UI Ctrl+C 中断前台程序后，shell 仍能接收下一条键盘输入', async () => {
    const started = `WAIT_${token()}`
    const marker = `AFTER_${token()}`
    const command = `python3 -c ${quote(`import time; print('\\n'+'${started.slice(0, 3)}'+'${started.slice(3)}'+':sleeping',flush=True); time.sleep(30)`)}\r`
    await ui.call('input', a.id, command)
    await waitForLine(a.id, started)
    await ui.click(`[data-testid="terminal-pane"][data-task-id="${a.id}"] .xterm-screen`)
    await ui.until(() => ui.evaluate((id) => {
      const pane = document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"]`)
      return pane?.contains(document.activeElement) && document.activeElement?.classList.contains('xterm-helper-textarea')
    }, a.id), 'actual terminal focus before Ctrl+C; sidebar focus is not terminal input')
    const beforeInterrupt = audit.ipc.length
    await ui.key('C', ['control'])
    await ui.until(() => audit.ipc.slice(beforeInterrupt).some((item) => item.channel === 'desk:input' && item.args[0] === a.id && item.args[1] === '\x03'), 'native Ctrl+C must pass through xterm to actual PTY IPC')
    await ui.until(async () => strip((await outputs(a.id)).map((item) => item.data).join('')).includes('KeyboardInterrupt'), 'actual foreground Python received Ctrl+C and returned to shell')
    const output = pythonCommand('result={"alive":True,"tty":sys.stdin.isatty()}', marker).replace(/\r$/, '')
    await ui.keyboardLine(a, output)
    assert.deepEqual(JSON.parse(Buffer.from((await waitForLine(a.id, marker)).value, 'base64').toString('utf8')), { alive: true, tty: true })
    assert.equal((await ui.call('open', a.id, 96, 28)).running, true)
  })) return finish()

  const counter = path.join(a.cwd, 'qa-executed-once.txt')
  if (!await test('保存任务元信息但不保存可重放命令：一次性副作用哨兵', async () => {
    const code = `p=${JSON.stringify(counter)}; n=int(open(p).read()) if os.path.exists(p) else 0; open(p,"w").write(str(n+1)+"\\n"); result=n+1`
    assert.equal(await probe(a.id, code), 1)
    assert.equal(fs.readFileSync(counter, 'utf8'), '1\n')
    const saved = await ui.call('list')
    fs.writeFileSync(path.join(reports, 'saved-tasks.json'), JSON.stringify({ tasks: saved.tasks, projects: saved.projects, counter }, null, 2) + '\n')
  })) return finish()

  if (!await test('停止终端不自动重启：onExit、切换/重复 open 仍 stopped、输入不可执行', async () => {
    const pane = `[data-testid="terminal-pane"][data-task-id="${a.id}"]`
    // Renderer-native JS confirmation is the only UI function fixture. No input/terminal handler changes.
    await ui.evaluate(() => { window.confirm = () => true })
    await ui.click(`${pane} [data-testid="terminal-stop"]`)
    await ui.until(() => ui.evaluate((id) => window.__qaExit.find((item) => item.id === id), a.id), 'real terminal onExit')
    const exit = await ui.evaluate((id) => window.__qaExit.find((item) => item.id === id), a.id)
    assert.equal(typeof exit.code, 'number')
    const stopped = await ui.call('open', a.id, 96, 28)
    validateSnapshot(stopped)
    assert.equal(stopped.running, false)
    const unwanted = `NO_${token()}`
    try { await ui.call('input', a.id, pythonCommand('result="must not execute"', unwanted)) } catch { /* Explicit stopped-input rejection is also valid. */ }
    await ui.selectTask(b)
    await ui.selectTask(a, 'stopped')
    await ui.sleep(220)
    const again = await ui.call('open', a.id, 96, 28)
    assert.equal(again.running, false)
    assert.equal(again.seq, stopped.seq)
    assert.equal(again.buffer, stopped.buffer)
    assert.ok(!strip((await outputs(a.id)).map((item) => item.data).join('')).includes(unwanted + ':'), 'Stopped input must not queue execution or restart')
  })) return finish()

  if (!await test('用户明确点击重启：新 shell、无前次环境或命令重放、seq 单调', async () => {
    const pane = `[data-testid="terminal-pane"][data-task-id="${a.id}"]`
    const before = await ui.call('open', a.id, 96, 28)
    const starts = audit.ipc.filter((item) => item.channel === 'desk:restart').length
    await ui.click(`${pane} [data-testid="terminal-restart"]`)
    await ui.until(() => ui.evaluate((id) => document.querySelector(`[data-testid="terminal-pane"][data-task-id="${id}"]`)?.getAttribute('data-phase') === 'running', a.id), 'user explicitly restarted terminal')
    assert.equal(audit.ipc.filter((item) => item.channel === 'desk:restart').length, starts + 1)
    const after = await ui.call('open', a.id, 96, 28)
    validateSnapshot(after)
    assert.equal(after.running, true)
    assert.ok(after.seq >= before.seq)
    assert.deepEqual(await probe(a.id, 'result={"state":os.environ.get("DC_QA_STATE"),"tty":sys.stdin.isatty(),"cwd":os.getcwd()}'), { state: null, tty: true, cwd: a.cwd })
    assert.equal(fs.readFileSync(counter, 'utf8'), '1\n', 'Explicit restart must not replay any previous command')
  })) return finish()

  await test('输出订阅按任务路由、seq 严格递增，旧模型/老设置未访问', async () => {
    const all = await ui.evaluate(() => window.__qaOutput)
    for (const task of known) {
      const events = all.filter((item) => item.id === task.id)
      assert.ok(events.length > 0)
      for (let i = 0; i < events.length; i++) {
        assert.equal(typeof events[i].data, 'string')
        assert.ok(Number.isInteger(events[i].seq) && events[i].seq > 0)
        if (i) assert.ok(events[i].seq > events[i - 1].seq, `Duplicate/out-of-order seq for ${task.id}`)
      }
    }
    assert.ok(all.every((item) => known.some((task) => task.id === item.id)), 'No unknown task output')
    assert.deepEqual(audit.modelLoads, [])
    assert.deepEqual(audit.legacyReads, [])
    assert.ok(!fs.existsSync(path.join(reports, 'model-cli.log')))
    fs.writeFileSync(path.join(reports, 'output-events.json'), JSON.stringify(all, null, 2) + '\n')
  })
  return finish()
}
module.exports = { runSuite }
