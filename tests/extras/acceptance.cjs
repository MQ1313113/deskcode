// Real built application, real preload/IPC, real service subprocesses. Only native chooser/confirm dialogs use fixtures.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app, BrowserWindow, dialog, shell } = require('electron')
const root = process.env.DESKCODE_EXTRAS_TEST_DIR
assert.ok(root && root.startsWith('/tmp/deskcode-extras-'), 'Run via tests/extras/run.mjs in a temporary isolated environment')
const cwd = path.join(root, 'service-中文 空格')
fs.mkdirSync(cwd, { recursive: true })
const textFile = path.join(cwd, 'unsafe.html')
fs.writeFileSync(textFile, '<h1>静态预览</h1><script>window.__extrasInjected = 1</script>')
const pdfFile = path.join(cwd, 'sample.pdf')
fs.writeFileSync(pdfFile, '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')
const secret = path.join(cwd, 'secret.txt')
fs.writeFileSync(secret, 'NOT_AUTHORIZED_SECRET')
let selectedFile = textFile
let pdfOpened = ''
let confirmation = 1
let folderSelections = 0
let fileSelections = 0
const reports = []
const report = (name, details = {}) => { reports.push({ name, ...details }); console.log('PASS ' + name) }
dialog.showOpenDialog = async (_win, options) => {
  if (options.properties.includes('openDirectory')) { folderSelections++; return { canceled: false, filePaths: [cwd] } }
  fileSelections++; return { canceled: false, filePaths: [selectedFile] }
}
dialog.showMessageBox = async (_win, options) => ({ response: options.title === '敏感文件确认' ? 1 : confirmation, checkboxChecked: false })
shell.openPath = async (value) => { pdfOpened = value; return '' }
process.env.ANTHROPIC_API_KEY = 'MUST_NOT_BE_INJECTED'
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'MUST_NOT_BE_INJECTED'
process.env.NODE_OPTIONS = ''
require('../../out/main/index.js')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(fn, name, timeout = 20000) {
  const end = Date.now() + timeout
  while (Date.now() < end) { const result = await fn(); if (result) return result; await sleep(100) }
  throw new Error('Timeout: ' + name)
}
app.whenReady().then(async () => {
  const win = await until(() => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()), 'product window')
  await until(() => !win.webContents.isLoadingMainFrame(), 'renderer loaded')
  const evaluate = (code) => win.webContents.executeJavaScript(code, true)
  await until(() => evaluate('Boolean(window.desk?.extras && document.querySelector("[data-testid=extras-tab-preview]"))'), 'actual renderer extras panel')
  assert.deepEqual(await evaluate('window.desk.extras.services()'), [])
  report('empty startup does not start or import service definitions')
  await assert.rejects(() => evaluate(`window.desk.extras.addService({name:'bad',command:'true',cwd:${JSON.stringify(cwd)}})`), /未授权/)
  report('ungranted directory rejected in main process')
  const grant = await evaluate('window.desk.extras.chooseServiceDirectory()')
  assert.equal(grant.path, cwd); assert.equal(folderSelections, 1)
  const cmd = `python3 -u -c "import os,time; print('EXTRA_SERVICE_READY'); print('SECRET_ENV='+str(os.environ.get('ANTHROPIC_API_KEY'))); time.sleep(90)"`
  const def = await evaluate(`window.desk.extras.addService(${JSON.stringify({ name: '验收常驻服务', command: cmd, cwd })},${JSON.stringify(grant.token)})`)
  assert.equal(def.status, 'idle'); assert.equal(def.pid, undefined)
  await sleep(200)
  assert.equal((await evaluate('window.desk.extras.services()'))[0].status, 'idle')
  report('save definition does not execute command', { id: def.id })
  confirmation = 0
  const canceled = await evaluate(`window.desk.extras.startService(${JSON.stringify(def.id)})`)
  assert.equal(canceled.canceled, true)
  assert.equal((await evaluate('window.desk.extras.services()'))[0].status, 'idle')
  report('native start cancellation runs nothing')
  confirmation = 1
  assert.equal((await evaluate(`window.desk.extras.startService(${JSON.stringify(def.id)})`)).ok, true)
  const output = await until(async () => { const text = await evaluate(`window.desk.extras.serviceLogs(${JSON.stringify(def.id)})`); return text.includes('EXTRA_SERVICE_READY') && text }, 'real service stdout')
  assert.ok(output.includes('SECRET_ENV=None'), output)
  const running = (await evaluate('window.desk.extras.services()'))[0]
  assert.equal(running.status, 'running'); assert.ok(running.pid > 0)
  process.kill(running.pid, 0)
  report('real service starts and emits stdout; legacy model secrets not inherited', { pid: running.pid, output })
  assert.equal((await evaluate(`window.desk.extras.stopService(${JSON.stringify(def.id)})`)).ok, true)
  assert.throws(() => process.kill(running.pid, 0), /ESRCH/)
  assert.equal((await evaluate('window.desk.extras.services()'))[0].status, 'exited')
  report('real service stops; PID no longer live')
  await evaluate('document.querySelector("[data-testid=extras-tab-preview]").click(); document.querySelector("[data-testid=extras-pick-file]")?.click()')
  // React event batch may update the section asynchronously.
  await until(() => evaluate('Boolean(document.querySelector("[data-testid=extras-pick-file]"))'), 'preview chooser control')
  if (fileSelections === 0) await evaluate('document.querySelector("[data-testid=extras-pick-file]").click()')
  await until(() => evaluate('document.querySelector("[data-testid=extras-text-preview]")?.textContent.includes("window.__extrasInjected")'), 'literal HTML preview')
  assert.equal(await evaluate('window.__extrasInjected'), undefined)
  assert.equal(await evaluate('document.querySelectorAll(".ex-preview script, .ex-preview iframe, .ex-preview object").length'), 0)
  report('real chooser path; HTML rendered as inert React text without script or iframe')
  const selected = await evaluate('window.desk.extras.pickFile()')
  assert.equal(selected.preview.type, 'text')
  assert.ok(selected.preview.text.includes('<script>'))
  await assert.rejects(() => evaluate(`window.desk.extras.refreshFile(${JSON.stringify(secret)})`), /授权已失效/)
  await evaluate(`window.desk.extras.releaseFile(${JSON.stringify(selected.token)})`)
  await assert.rejects(() => evaluate(`window.desk.extras.refreshFile(${JSON.stringify(selected.token)})`), /授权已失效/)
  report('arbitrary paths and revoked tokens cannot read files')
  const replace = await evaluate('window.desk.extras.pickFile()')
  fs.unlinkSync(textFile); fs.symlinkSync(secret, textFile)
  await assert.rejects(() => evaluate(`window.desk.extras.refreshFile(${JSON.stringify(replace.token)})`), /路径已变化|已被替换/)
  report('file replacement and symlink substitution rejected')
  selectedFile = pdfFile
  const pdf = await evaluate('window.desk.extras.pickFile()')
  assert.equal(pdf.preview.type, 'pdf')
  assert.equal((await evaluate(`window.desk.extras.openPdf(${JSON.stringify(pdf.token)})`)).ok, true)
  assert.ok(pdfOpened.endsWith('selected.pdf') && pdfOpened !== pdfFile)
  assert.equal(fs.readFileSync(pdfOpened, 'utf8').slice(0, 5), '%PDF-')
  report('PDF has explicit fallback; system opening uses validated private PDF snapshot')
  const secondary = new BrowserWindow({ show: false, webPreferences: { preload: path.resolve(__dirname, '../../out/preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  await secondary.loadFile(path.resolve(__dirname, '../../out/renderer/index.html'))
  await assert.rejects(() => secondary.webContents.executeJavaScript('window.desk.extras.services()', true), /非主窗口/)
  secondary.destroy()
  report('same preload in non-owner window cannot call Extras IPC')
  const state = await evaluate('window.desk.extras.updateState()')
  assert.equal(state.status, 'idle'); assert.equal(state.repo, 'MQ1313113/deskcode')
  report('updater defaults to public source and never auto-checks or auto-downloads')
  assert.equal((await evaluate(`window.desk.extras.startService(${JSON.stringify(def.id)})`)).ok, true)
  await until(async () => (await evaluate(`window.desk.extras.serviceLogs(${JSON.stringify(def.id)})`)).includes('EXTRA_SERVICE_READY'), 'second manual start')
  const finalPid = (await evaluate('window.desk.extras.services()'))[0].pid
  confirmation = 0
  win.close()
  await sleep(350)
  assert.equal(win.isDestroyed(), false)
  process.kill(finalPid, 0)
  assert.equal((await evaluate('window.desk.extras.services()'))[0].status, 'running')
  report('canceling window quit preserves the live service and workbench')
  const file = path.join(root, 'results.json')
  app.once('will-quit', () => {
    try {
      assert.throws(() => process.kill(finalPid, 0), /ESRCH/)
      report('real window quit stops service only after native confirmation')
      fs.writeFileSync(file, JSON.stringify({ ok: true, build: 'real out/main and out/preload', tests: reports, finalServicePid: finalPid, fixtureNativeDialogs: true, fixturePdfShellOpen: true, actualPdfReaderNotLaunched: true }, null, 2))
      console.log('RESULT ' + file)
    } catch (error) { fs.writeFileSync(file, JSON.stringify({ ok: false, error: error.stack, tests: reports }, null, 2)); console.error(error.stack) }
  })
  confirmation = 1
  win.close() // real product close coordinator, not app.exit / a replaced handler.
}).catch((error) => {
  console.error(error.stack)
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify({ ok: false, error: error.stack, tests: reports }, null, 2))
  app.exit(1)
})
