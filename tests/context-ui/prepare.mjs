import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const base = join(here, '../effort-ui')
function adapt(file, edits) {
  let text = readFileSync(join(base, file), 'utf8')
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `参考框架约定已改变: ${file}: ${from}`)
    text = text.replaceAll(from, to)
  }
  text = text.replaceAll('EFFORT_UI', 'CONTEXT_UI').replaceAll('effort-ui', 'context-ui').replaceAll('__effortStore', '__contextStore').replaceAll('推理强度渲染回归', '上下文与会话界面回归')
  writeFileSync(join(here, file), text)
}
adapt('run.mjs', [
  ["import { tmpdir } from 'node:os'", ""],
  ["'ipc-fixture.cjs', 'electron.vite.config.mjs'", "'ipc-fixture.cjs', 'electron.vite.config.mjs', 'native.cjs', 'prepare.mjs'"],
  ["rmSync, writeFileSync }", "rmSync, symlinkSync, writeFileSync }"],
  ["const build = join(here, '.build')", "const build = '/tmp/dc0314/uitest/context-ui/build'"],
  ["for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html'])", "if (!existsSync(join(build, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(build, 'node_modules'), 'dir')\nfor (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html'])"],
  ["main: '../electron-bootstrap.cjs'", "main: join(here, 'electron-bootstrap.cjs')"],
  ["mkdtempSync(join(tmpdir(), 'deskcode-effort-ui-'))", "mkdtempSync('/tmp/dc0314/uitest/context-ui/profile-')"],
  ["--build 只写 tests/effort-ui/.build；绝不写生产 out。", "--build 只写 /tmp/dc0314/uitest/context-ui/build；绝不写生产 out。"],
  ["const environment = {", "mkdirSync('/tmp/dc0314/uitest/context-ui', { recursive: true })\nconst environment = {"],
  ["temporary HOME/userData/profile; no remote provider; original product renderer/CSS/preload/main; controlled offline task/model IPC fixtures and seeded store data", "temporary HOME/userData/profile under /tmp/dc0314/uitest/context-ui; all remote network blocked; real production renderer/CSS/preload/main; only original store exposed for fixture seeding; task/model/context/recovery IPC simulated"]
])
adapt('electron.vite.config.mjs', [
  ["resolve(here, '.build/main')", "'/tmp/dc0314/uitest/context-ui/build/main'"],
  ["resolve(here, '.build/preload')", "'/tmp/dc0314/uitest/context-ui/build/preload'"],
  ["resolve(here, '.build/renderer')", "'/tmp/dc0314/uitest/context-ui/build/renderer'"],
  ["name: 'effort-ui-test-store'", "name: 'context-ui-test-store'"],
  ["name: 'context-ui-test-store'", "name: 'context-ui-test-store'"]
])
adapt('electron-bootstrap.cjs', [
  ["const fixture = require('./ipc-fixture.cjs').makeFixture()", "const fixture = require('./ipc-fixture.cjs').makeFixture()\nconst registered = new Set()"],
  ["ipcMain.handle = (channel, listener) => {", "ipcMain.handle = (channel, listener) => {\n  registered.add(channel)"],
  ["require(path.join(build, 'main/index.js'))", "require(path.join(build, 'main/index.js'))\napp.whenReady().then(() => {\n  for (const [channel, handler] of Object.entries(fixture.handlers)) {\n    if (!registered.has(channel)) originalHandle(channel, (_event, ...args) => handler(...args))\n  }\n})"],
  ["{ preview: process.env.DC_EFFORT_UI_PREVIEW, root, fixture }", "{ root, fixture }"]
])
console.log('已准备真实生产 renderer + 仿真 IPC 框架；所有生成文件仅位于 tests/context-ui，构建目录固定 /tmp/dc0314/uitest/context-ui/build。')
