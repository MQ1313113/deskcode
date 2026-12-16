#!/usr/bin/env node
// Reuse task-panel-layout's isolated real-Electron launcher; never write src/out.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url)), base = resolve(here, '../task-panel-layout')
const generated = join(here, '.harness'), args = process.argv.slice(2)
assert.ok(args.every(a => ['--build', '--check'].includes(a)), 'Use --build or --check')
mkdirSync(generated, { recursive: true })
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
  ["join(here, 'artifacts',", "join(here, '../artifacts',"],
  ["reports.startsWith(here + sep)", "reports.startsWith(resolve(here, '..') + sep)"],
  ["console.log(`\\n布局回归", "console.log(`\\n连接设置回归"],
  ['original product renderer/CSS/preload/main; only store data seeded', 'original product renderer/CSS/preload/settings/env IPC; model capability list isolated to offline fallback in test build; fake version-only CLI; strict network/process deny-by-default']
])
adapt('electron.vite.config.mjs', [
  ["resolve(here, '../..')", "resolve(here, '../../..')"],
  ["main: { resolve:", "main: { plugins: [(await import('../build-isolation.mjs')).default(repo)], resolve:"]
])
let bootstrap = readFileSync(join(base, 'electron-bootstrap.cjs'), 'utf8')
const start = bootstrap.indexOf('// 默认拒绝所有网络访问'), end = bootstrap.indexOf('\nlet finished = false')
assert.ok(start > 0 && end > start)
bootstrap = bootstrap.slice(0, start) + "require('../safety.cjs').install({ root, reports, event, app, ipcMain, session, shell })\n" + bootstrap.slice(end)
bootstrap = bootstrap.replace("require(path.join(build, 'main/index.js'))", "require('../fixture.cjs').seed(root, process.env.DESKCODE_USERDATA)\nrequire(path.join(build, 'main/index.js'))")
writeFileSync(join(generated, 'electron-bootstrap.cjs'), bootstrap)
writeFileSync(join(generated, 'suite.cjs'), "module.exports = require('../suite.cjs')\n")
for (const file of ['run.mjs', 'fixture.cjs', 'sdk-fixture.cjs', 'suite.cjs', 'safety.cjs', 'build-isolation.mjs']) {
  const r = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}
const r = spawnSync(process.execPath, [join(generated, 'run.mjs'), ...args], { cwd: resolve(here, '../..'), env: process.env, stdio: 'inherit' })
process.exitCode = r.status ?? 1
