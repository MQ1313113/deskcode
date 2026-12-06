#!/usr/bin/env node
// Reuse the audited layout launcher/isolation/build rather than fork its framework.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url)), base = resolve(here, '../task-panel-layout')
const generated = join(here, '.harness')
const args = process.argv.slice(2)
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
  ["console.log(`\\n布局回归", "console.log(`\\n查询确认 renderer 回归"],
  ["original product renderer/CSS/preload/main; only store data seeded", "original product renderer/CSS/preload/main; mocked tasks/mode/permission IPC; real settings persistence; native trusted clicks"],
  ["if (args.includes('--build')) {", "if (!args.includes('--check')) assert.ok(existsSync('/tmp/dc0310/engine-ready') || process.env.DC_QUERY_UI_SOURCE_READY === '1', 'Wait for engine-ready, or explicitly confirm stable source via DC_QUERY_UI_SOURCE_READY=1');\nif (args.includes('--build')) {"]
])
adapt('electron.vite.config.mjs', [["resolve(here, '../..')", "resolve(here, '../../..')"]])
adapt('electron-bootstrap.cjs', [
  ["const originalHandle = ipcMain.handle.bind(ipcMain)", "const originalHandle = ipcMain.handle.bind(ipcMain)\nconst fixture = require('../ipc-fixture.cjs')\nconst mocks = fixture.handlers(event)"],
  ["return originalHandle(channel, listener)", "return originalHandle(channel, mocks[channel] || (channel === 'settings:set' ? async (...args) => { event('settings-set', { patch: args[1] }); return listener(...args) } : listener))"]
])
writeFileSync(join(generated, 'suite.cjs'), "module.exports = require('../suite.cjs')\n")
for (const file of ['run.mjs', 'ipc-fixture.cjs', 'suite.cjs']) {
  const r = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}
const r = spawnSync(process.execPath, [join(generated, 'run.mjs'), ...args], { cwd: resolve(here, '../..'), env: process.env, stdio: 'inherit' })
process.exitCode = r.status ?? 1
