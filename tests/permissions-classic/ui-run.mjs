#!/usr/bin/env node
// Reuse the audited native Electron launcher. No stale readiness marker is accepted.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url)), base = resolve(here, '../task-panel-layout')
const generated = join(here, '.ui-harness')
const qa = '/tmp/dc0313/qa', build = join(qa, 'ui-build')
const args = process.argv.slice(2)
assert.ok(args.every(a => ['--build', '--check'].includes(a)), 'Use --build or --check')
mkdirSync(generated, { recursive: true }); mkdirSync(qa, { recursive: true })
mkdirSync(build, { recursive: true })
if (!existsSync(join(build, 'node_modules'))) symlinkSync(resolve(here, '../../node_modules'), join(build, 'node_modules'), 'dir')
function adapt(file, changes) {
  let text = readFileSync(join(base, file), 'utf8')
  for (const [from, to] of changes) {
    assert.equal(text.split(from).length, 2, `Reusable launcher contract changed: ${file}: ${from}`)
    text = text.replace(from, to)
  }
  writeFileSync(join(generated, file), text)
}
adapt('run.mjs', [
  ["resolve(here, '../..')", "resolve(here, '../../..')"],
  ["join(here, 'artifacts',", `join('${qa}', 'ui',`],
  ["reports.startsWith(here + sep)", `reports.startsWith('${qa}/')`],
  ["const build = join(here, '.build')", `const build = '${build}'`],
  ["main: '../electron-bootstrap.cjs'", `main: '${join(generated, 'electron-bootstrap.cjs')}'`],
  ["console.log(`\\n布局回归", "console.log(`\\n经典权限 UI 回归"],
  ["original product renderer/CSS/preload/main; only store data seeded", "original product renderer/CSS/preload/main; mocked task/permission IPC; real settings persistence; native trusted clicks"]
])
adapt('electron.vite.config.mjs', [
  ["resolve(here, '../..')", "resolve(here, '../../..')"],
  ["resolve(here, '.build/main')", `resolve('${build}/main')`],
  ["resolve(here, '.build/preload')", `resolve('${build}/preload')`],
  ["resolve(here, '.build/renderer')", `resolve('${build}/renderer')`]
])
adapt('electron-bootstrap.cjs', [
  ["const originalHandle = ipcMain.handle.bind(ipcMain)", "const originalHandle = ipcMain.handle.bind(ipcMain)\nconst fixture = require('../ui-ipc-fixture.cjs')\nconst mocks = fixture.handlers(event)"],
  ["return originalHandle(channel, listener)", "return originalHandle(channel, mocks[channel] || (channel === 'settings:set' ? async (...args) => { event('settings-set', { patch: args[1] }); return listener(...args) } : listener))"]
])
writeFileSync(join(generated, 'suite.cjs'), "module.exports = require('../ui-suite.cjs')\n")
for (const file of ['ui-run.mjs', 'ui-ipc-fixture.cjs', 'ui-suite.cjs']) {
  const r = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}
const checkedArgs = args.includes('--check') || args.includes('--build') ? args : [...args, '--build']
const r = spawnSync(process.execPath, [join(generated, 'run.mjs'), ...checkedArgs], { cwd: resolve(here, '../..'), env: process.env, stdio: 'inherit' })
process.exitCode = r.status ?? 1
