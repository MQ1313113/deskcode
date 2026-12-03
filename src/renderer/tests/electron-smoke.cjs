const { app, BrowserWindow, ipcMain, clipboard } = require('electron')
const { spawn } = require('@lydell/node-pty')
const { join } = require('node:path')
const { writeFileSync } = require('node:fs')
const assert = require('node:assert/strict')

app.setPath('userData', join(require('node:os').tmpdir(), `deskcode-renderer-smoke-${process.pid}`))
let win
let tasks = [
  { id: 't1', projectId: 'p1', title: '中文终端', cwd: '/tmp' },
  { id: 't2', projectId: 'p1', title: '第二个任务', cwd: '/tmp' }
]
const calls = { open: [], input: [], stop: [], restart: [], resize: [] }
const sessions = new Map()
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
function append(id, data, duplicate = false) {
  const s = sessions.get(id)
  s.buffer += data
  const event = { id, data, seq: ++s.seq }
  if (!win?.isDestroyed()) { win.webContents.send('smoke:output', event); if (duplicate) win.webContents.send('smoke:output', event) }
}
function launch(id, cols, rows) {
  let s = sessions.get(id)
  if (!s) { s = { buffer: '', seq: 0, running: false }; sessions.set(id, s) }
  s.buffer = ''; s.running = true
  const pty = spawn('/bin/bash', ['--noprofile', '--norc', '-i'], { cwd: '/tmp', cols, rows, name: 'xterm-256color', env: { ...process.env, PS1: 'smoke> ', TERM: 'xterm-256color' } })
  s.pty = pty
  s.exit = new Promise(resolve => {
    pty.onData(data => append(id, data))
    pty.onExit(({ exitCode }) => { s.running = false; win?.webContents.send('smoke:exit', { id, code: exitCode }); resolve() })
  })
  return s
}
function snapshot(s) { return { buffer: s.buffer, running: s.running, seq: s.seq } }
for (const name of ['addProject', 'reveal', 'openFile']) ipcMain.handle(`smoke:${name}`, () => undefined)
ipcMain.handle('smoke:list', () => ({ projects: [{ id: 'p1', name: '桌面测试项目', path: '/tmp' }], tasks, version: '0.4.0' }))
ipcMain.handle('smoke:services', () => [])
ipcMain.handle('smoke:updateState', () => ({ status: 'idle', current: '0.4.0', repo: 'MQ1313113/deskcode', canAutoInstall: false }))
ipcMain.handle('smoke:newTask', (_e, projectId, title) => { const id = `t${tasks.length + 1}`; tasks.push({ id, projectId, title, cwd: '/tmp' }); return { id } })
ipcMain.handle('smoke:renameTask', (_e, id, title) => { tasks = tasks.map(t => t.id === id ? { ...t, title } : t) })
ipcMain.handle('smoke:removeTask', (_e, id) => { tasks = tasks.filter(t => t.id !== id) })
ipcMain.handle('smoke:removeProject', () => undefined)
ipcMain.handle('smoke:open', async (_e, id, cols, rows) => {
  calls.open.push({ id, cols, rows })
  const s = sessions.get(id)?.running ? sessions.get(id) : launch(id, cols, rows)
  append(id, `\r\nSNAPSHOT_${id}\r\n`)
  const result = snapshot(s)
  append(id, `LIVE_${id}\r\n`, true)
  await delay(110) // Deliberately let events overtake open's snapshot response.
  return result
})
ipcMain.handle('smoke:input', (_e, id, data) => { calls.input.push({ id, data }); sessions.get(id)?.pty.write(data) })
ipcMain.handle('smoke:resize', (_e, id, cols, rows) => { calls.resize.push({ id, cols, rows }); if (sessions.get(id)?.running) sessions.get(id).pty.resize(cols, rows) })
ipcMain.handle('smoke:stop', async (_e, id) => { calls.stop.push(id); const s = sessions.get(id); if (s?.running) { s.pty.kill(); await s.exit } })
ipcMain.handle('smoke:restart', async (_e, id, cols, rows) => {
  calls.restart.push(id)
  const previous = sessions.get(id)
  if (previous?.running) { previous.pty.kill(); await previous.exit }
  const s = launch(id, cols, rows)
  const result = snapshot(s)
  await delay(100)
  return result
})

async function js(source) { return win.webContents.executeJavaScript(source, true) }
async function wait(source, label, timeout = 7000) {
  const until = Date.now() + timeout
  while (Date.now() < until) { if (await js(source)) return; await delay(45) }
  throw new Error(`Timeout: ${label}; DOM: ${await js('document.body.innerText')}`)
}
const visiblePane = `document.querySelector('[data-testid="terminal-pane"]:not([hidden])')`
const visibleText = `${visiblePane}?.querySelector('.xterm-rows')?.innerText || ''`
async function click(selector) { await js(`document.querySelector(${JSON.stringify(selector)})?.click()`); await delay(65) }
async function focusTerminal() { await js(`${visiblePane}.querySelector('textarea').focus()`) }
async function screenshot(name) { const image = await win.webContents.capturePage(); writeFileSync(`/home/ubuntu/renderer-smoke-${name}.png`, image.toPNG()) }

app.whenReady().then(async () => {
  win = new BrowserWindow({ width: 1360, height: 880, show: true, webPreferences: { preload: join(__dirname, 'smoke-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false } })
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(false))
  win.webContents.session.setPermissionCheckHandler(() => false)
  win.webContents.on('console-message', (_event, level, message) => { if (level >= 2) console.log(`Renderer: ${message}`) })
  await win.loadFile(process.env.DC_SMOKE_HTML)
  try {
    await wait(`document.querySelector('[data-testid="home-view"]') && document.querySelectorAll('[data-testid="task-select"]').length === 2`, 'home load')
    assert.equal(calls.open.length, 0); assert.equal(calls.input.length, 0)
    await screenshot('home')
    console.log('PASS home does not open or input any command')
    await click('[data-task-id="t1"] [data-testid="task-select"]')
    await wait(`${visiblePane}?.dataset.phase === 'running'`, 'first PTY open')
    await wait(`(${visibleText}).includes('LIVE_t1')`, 'race output replay')
    let text = await js(visibleText)
    assert.equal((text.match(/SNAPSHOT_t1/g) || []).length, 1)
    assert.equal((text.match(/LIVE_t1/g) || []).length, 1)
    assert.equal(calls.input.length, 0)
    console.log('PASS open race snapshot/live events are neither dropped nor duplicated')
    await focusTerminal()
    win.webContents.insertText(`printf '真实中文_INPUT_OK\\n'`)
    await delay(50)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await wait(`((${visibleText}).match(/真实中文_INPUT_OK/g) || []).length >= 2`, 'actual Chinese input output, not merely command echo')
    assert(/真实中文_INPUT_OK\r?\n/.test(sessions.get('t1').buffer), `PTY must print actual command output: ${JSON.stringify(sessions.get('t1').buffer)}`)
    assert(calls.input.some(call => call.data.includes('真实中文')))
    await screenshot('terminal')
    console.log('PASS actual user text reaches system PTY and Chinese output renders')
    await focusTerminal()
    const beforeCtrl = calls.input.length
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control'] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control'] })
    await delay(100)
    assert(calls.input.slice(beforeCtrl).some(call => call.data === '\x0b'), 'Ctrl+K must reach the terminal editor, not app search')
    console.log('PASS ordinary terminal Ctrl shortcuts are not hijacked by application search')
    const row = await js(`(() => { const row = Array.from(${visiblePane}.querySelector('.xterm-rows').children).find(row => row.textContent.includes('SNAPSHOT_t1')); const r = row.getBoundingClientRect(); return {x:r.left+1,y:r.top+r.height/2,end:r.left+115} })()`)
    win.focus()
    win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: Math.round(row.x), y: Math.round(row.y) })
    win.webContents.sendInputEvent({ type: 'mouseMove', button: 'left', x: Math.round(row.end), y: Math.round(row.y) })
    win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: Math.round(row.end), y: Math.round(row.y) })
    await delay(80)
    await click('[data-testid="terminal-copy"]')
    assert((await clipboard.readText()).includes('SNAPSHOT_t1'), 'Copy selection must work with clipboard permissions denied')
    console.log('PASS native xterm selection and clipboard copy without extra permissions')
    append('t1', '\r\n<img src=x onerror="window.OUTPUT_EXECUTED=true">\r\n')
    await wait(`(${visibleText}).includes('<img src=x')`, 'output is literal terminal text')
    assert.equal(await js(`!!window.OUTPUT_EXECUTED || !!${visiblePane}.querySelector('.xterm-host img')`), false)
    console.log('PASS terminal output is never interpreted as HTML')
    await click('[data-task-id="t2"] [data-testid="task-select"]')
    await wait(`${visiblePane}?.dataset.phase === 'running'`, 'second task open')
    append('t1', '\r\nBACKGROUND_KEEPALIVE\r\n')
    await click('[data-testid="home"]')
    assert.equal(calls.stop.length, 0)
    await click('[data-task-id="t1"] [data-testid="task-select"]')
    await wait(`(${visibleText}).includes('BACKGROUND_KEEPALIVE')`, 'hidden task output retained')
    assert.equal(calls.open.filter(c => c.id === 't1').length, 1)
    console.log('PASS task/home switching neither stops nor reopens the PTY; background output retained')
    const priorCols = calls.resize.at(-1)?.cols
    win.setSize(1120, 780)
    await wait(`document.querySelector('[data-testid="terminal-size"]')?.textContent !== ''`, 'size label')
    await delay(220)
    assert(calls.resize.some(call => call.id === 't1' && call.cols !== priorCols))
    console.log('PASS ResizeObserver forwards new PTY dimensions')
    append('t1', '\x1b[?1049h\x1b[2J\x1b[H全屏终端_APP\r\n')
    await wait(`(${visibleText}).includes('全屏终端_APP')`, 'alternate screen')
    await click('[data-task-id="t2"] [data-testid="task-select"]')
    await click('[data-task-id="t1"] [data-testid="task-select"]')
    await wait(`(${visibleText}).includes('全屏终端_APP')`, 'alternate screen survives switch')
    append('t1', '\x1b[?1049l')
    console.log('PASS full-screen alternate buffer survives task switching')
    await focusTerminal()
    await clipboard.writeText('原生粘贴_TOKEN')
    const beforePaste = calls.input.length
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control', 'shift'] })
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control', 'shift'] })
    await delay(180)
    assert(calls.input.slice(beforePaste).some(call => call.data.includes('原生粘贴_TOKEN')), 'Native paste must work with clipboard-read permissions denied')
    console.log('PASS native user-gesture paste without clipboard-read permissions')
    const beforeUnsafe = calls.input.length
    await js(`window.confirm = () => false; const data = new DataTransfer(); data.setData('text/plain', 'echo SHOULD_NOT_RUN\\n'); ${visiblePane}.querySelector('[data-testid="terminal-host"]').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,clipboardData:data}));`)
    await delay(100)
    assert.equal(calls.input.length, beforeUnsafe)
    console.log('PASS canceled multiline/control-character paste sends no input')
    await js('window.confirm = () => true; true')
    await click('[data-testid="terminal-restart"]')
    await wait(`${visiblePane}?.dataset.phase === 'running'`, 'restart remains running after old exit')
    assert.equal(calls.restart.length, 1)
    await delay(120)
    assert(!(await js(visibleText)).includes('BACKGROUND_KEEPALIVE'))
    console.log('PASS restart clears old output and ignores old process exit via stop barrier')
    await click('[data-testid="terminal-expand"]')
    await delay(120)
    assert.equal(await js(`getComputedStyle(document.querySelector('[data-testid="sidebar"]')).display`), 'none')
    assert.equal(await js(`getComputedStyle(document.querySelector('[data-testid="extras-panel"]')).display`), 'none')
    await click('[data-testid="terminal-expand"]')
    console.log('PASS terminal focus mode preserves mounted panels and restores layout')
    await click('[data-testid="new-task"]')
    await wait(`document.querySelector('[data-testid="new-task-isolated"]')?.checked`, 'default isolated directory')
    console.log('PASS new task defaults to isolated directory')
    const result = { ok: true, date: new Date().toISOString(), actualElectron: process.versions.electron, actualPty: true, extrasReal: process.env.DC_SMOKE_EXTRAS_REAL === '1', calls: Object.fromEntries(Object.entries(calls).map(([key, value]) => [key, value.length])) }
    writeFileSync('/home/ubuntu/renderer-smoke-results.json', JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(error.stack)
    writeFileSync('/home/ubuntu/renderer-smoke-results.json', JSON.stringify({ ok: false, date: new Date().toISOString(), error: error.message }, null, 2) + '\n')
    await screenshot('failure')
    process.exitCode = 1
  } finally {
    for (const s of sessions.values()) if (s.running) s.pty.kill()
    await delay(100)
    app.exit(process.exitCode || 0)
  }
}).catch(error => { console.error(error); app.exit(1) })
