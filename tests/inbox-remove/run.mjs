#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('node tests/inbox-remove/run.mjs [--build] [--store-only | --electron-only] [--check]\n--build 仅构建 tests/inbox-remove/.build，不写生产 out/。\nDC_INBOX_NO_SANDBOX=1：隔离 Linux 测试显式禁用沙箱；无 DISPLAY 时用 xvfb-run -a。')
  process.exit(0)
}
assert.ok(args.every((a) => ['--build', '--store-only', '--electron-only', '--check'].includes(a)), '未知参数，请用 --help')
assert.ok(!(args.includes('--store-only') && args.includes('--electron-only')), '不能同时使用 --store-only 和 --electron-only')
for (const file of ['run.mjs', 'store.test.cjs', 'electron-bootstrap.cjs', 'suite.cjs', 'electron.vite.config.mjs']) {
  const check = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
}
if (args.includes('--check')) { console.log('测试脚本语法检查通过（未宣称行为通过）'); process.exit(0) }
mkdirSync(join(here, 'artifacts'), { recursive: true })
const reports = join(here, 'artifacts', new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(reports, { recursive: true })
if (!args.includes('--electron-only')) {
  const result = spawnSync(process.execPath, ['--test', join(here, 'store.test.cjs')], { cwd: repo, encoding: 'utf8' })
  writeFileSync(join(reports, 'store.tap'), result.stdout + result.stderr)
  process.stdout.write(result.stdout); process.stderr.write(result.stderr)
  assert.equal(result.status, 0, `真实 store 回归失败：${reports}`)
}
if (args.includes('--store-only')) { console.log(`报告：${reports}`); process.exit(0) }
if (args.includes('--build')) {
  const cli = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
  const result = spawnSync(process.execPath, [cli, 'build', '--config', join(here, 'electron.vite.config.mjs')], { cwd: repo, encoding: 'utf8', timeout: 180000 })
  writeFileSync(join(reports, 'build.log'), result.stdout + result.stderr)
  process.stdout.write(result.stdout); process.stderr.write(result.stderr)
  assert.equal(result.status, 0, '测试目录专用构建失败')
}
const build = join(here, '.build')
for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html']) assert.ok(existsSync(join(build, file)), `缺少测试构建 ${file}；先运行 --build。不会使用生产 out/。`)
const packageVersion = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version
writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'deskcode-inbox-remove-test', version: packageVersion, main: '../electron-bootstrap.cjs' }, null, 2) + '\n')
writeFileSync(join(reports, 'environment.json'), JSON.stringify({ packageVersion, node: process.versions.node, platform: process.platform, arch: process.arch, build, args, isolation: 'temporary HOME, userData, Chromium profile; no model or credentials' }, null, 2) + '\n')
const electron = require('electron')
assert.ok(existsSync(electron), '请由主代理恢复项目 Electron 依赖')
if (process.platform === 'linux') assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, '请用 xvfb-run -a node tests/inbox-remove/run.mjs --build')
const root = mkdtempSync(join(tmpdir(), 'deskcode-inbox-remove-'))
const home = join(root, 'home')
const userData = join(root, 'user-data')
for (const dir of [home, join(userData, 'data'), join(home, '.claude'), join(home, 'roaming'), join(home, 'local')]) mkdirSync(dir, { recursive: true })
writeFileSync(join(userData, 'data/settings.json'), JSON.stringify({ setupDone: true, autoCheckUpdate: false, updateMode: 'manual', updateTokenEnc: '', apiKeyEnc: '', apiBaseUrl: '', proxy: '', extraEnv: '', claudePath: join(root, 'NONEXISTENT-CLAUDE'), notifyOS: false, notifySound: false, servicesOnQuit: 'keep', theme: 'dark' }) + '\n')
writeFileSync(join(userData, 'data/tasks.json'), '{}\n')
const env = { ...process.env }
for (const key of Object.keys(env)) if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_INBOX_|PROXY/i.test(key)) delete env[key]
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.platform === 'win32' ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), env.SystemRoot || 'C:\\Windows'].join(';') : '/usr/bin:/bin', SHELL: '/bin/sh', DESKCODE_USERDATA: userData, DESKCODE_UPDATE_DELAY_MS: '600000', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '', DC_INBOX_ROOT: root, DC_INBOX_BUILD_DIR: build, DC_INBOX_REPORT_DIR: reports })
let child
function stop() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(); rmSync(root, { recursive: true, force: true }); process.exit(130) })
try {
  for (const phase of ['primary', 'restart']) {
    const launch = []
    if (process.platform === 'linux' && process.env.DC_INBOX_NO_SANDBOX === '1') launch.push('--no-sandbox')
    launch.push(build)
    env.DC_INBOX_PHASE = phase
    let log = ''
    child = spawn(electron, launch, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.on('data', (b) => { log += b; process.stdout.write(b) })
    child.stderr.on('data', (b) => { log += b; process.stderr.write(b) })
    const timer = setTimeout(() => { log += '\n180 秒超时，终止仅本测试 Electron 进程树\n'; stop() }, 180000)
    const result = await new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => done({ code, signal })) })
    clearTimeout(timer); stop()
    writeFileSync(join(reports, `${phase}-electron.log`), log)
    const summary = join(reports, `${phase}-summary.json`)
    assert.ok(existsSync(summary), `${phase} 无测试报告：${reports}`)
    const parsed = JSON.parse(readFileSync(summary, 'utf8'))
    assert.equal(parsed.failed, 0, `${phase} 测试失败：${reports}`)
    assert.equal(result.code, 0, `${phase} Electron 退出失败：${result.code ?? result.signal}`)
  }
  console.log(`真实 store + Electron/IPC/点击/持久化/重启回归通过；报告：${reports}`)
} finally { stop(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
