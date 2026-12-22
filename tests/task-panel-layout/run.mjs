#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('node tests/task-panel-layout/run.mjs [--build] [--check]\n--build 只写 tests/task-panel-layout/.build；绝不写生产 out。\nDC_LAYOUT_REPORT_DIR：本测试目录下报告路径。DC_LAYOUT_NO_SANDBOX=1：显式关闭隔离 Linux 测试沙箱。')
  process.exit(0)
}
assert.ok(args.every((a) => ['--build', '--check'].includes(a)), '未知参数；请用 --help')
for (const file of ['run.mjs', 'electron-bootstrap.cjs', 'suite.cjs', 'electron.vite.config.mjs']) {
  const result = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}
if (args.includes('--check')) { console.log('测试脚本语法通过；尚未执行 Electron 行为回归。'); process.exit(0) }
const reports = resolve(process.env.DC_LAYOUT_REPORT_DIR || join(here, 'artifacts', new Date().toISOString().replace(/[:.]/g, '-')))
assert.ok(reports.startsWith(here + sep), '报告必须位于 tests/task-panel-layout 内')
mkdirSync(reports, { recursive: true })
function manifest(directory) {
  const result = {}
  function walk(p) {
    if (!existsSync(p)) return
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result[relative(repo, full)] = createHash('sha256').update(readFileSync(full)).digest('hex')
    }
  }
  walk(directory); return result
}
const outBefore = manifest(join(repo, 'out'))
const sourceBefore = manifest(join(repo, 'src'))
if (args.includes('--build')) {
  const cli = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
  const result = spawnSync(process.execPath, [cli, 'build', '--config', join(here, 'electron.vite.config.mjs')], { cwd: repo, encoding: 'utf8', timeout: 180000 })
  writeFileSync(join(reports, 'build.log'), result.stdout + result.stderr)
  process.stdout.write(result.stdout); process.stderr.write(result.stderr)
  assert.equal(result.status, 0, '测试专用构建失败')
}
const build = join(here, '.build')
for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html']) assert.ok(existsSync(join(build, file)), `缺少 ${file}；先运行 --build`)
writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'deskcode-task-panel-layout-test', version: JSON.parse(readFileSync(join(repo, 'package.json'))).version, main: '../electron-bootstrap.cjs' }, null, 2) + '\n')
const environment = { node: process.versions.node, platform: process.platform, arch: process.arch, build, args, sourceSha256: sourceBefore, productionOutSha256: outBefore, isolation: 'temporary HOME/userData/profile; no remote provider; original product renderer/CSS/preload/main; only store data seeded', nativePlatformCaveat: 'Linux Electron host; win32/darwin are real product CSS branches, not native OS window chrome.' }
writeFileSync(join(reports, 'environment.json'), JSON.stringify(environment, null, 2) + '\n')
const electron = require('electron')
assert.ok(existsSync(electron), '现有 Electron 缺失')
if (process.platform === 'linux') assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, '无显示环境，请用 xvfb-run -a')
const root = mkdtempSync(join(tmpdir(), 'deskcode-task-panel-'))
const home = join(root, 'home'), userData = join(root, 'user-data')
for (const dir of [home, join(userData, 'data'), join(home, '.claude'), join(home, 'roaming'), join(home, 'local')]) mkdirSync(dir, { recursive: true })
writeFileSync(join(userData, 'data/settings.json'), JSON.stringify({ setupDone: true, autoCheckUpdate: false, updateMode: 'manual', updateTokenEnc: '', apiKeyEnc: '', apiBaseUrl: '', proxy: '', extraEnv: '', claudePath: join(root, 'NONEXISTENT-CLAUDE'), notifyOS: false, notifySound: false, servicesOnQuit: 'keep', theme: 'dark' }) + '\n')
writeFileSync(join(userData, 'data/tasks.json'), '{}\n')
const preview = join(root, 'layout-preview.md')
writeFileSync(preview, '# Task panel layout regression\n\nThis is a local offline preview fixture.\n')
// 与 suite 原历史中的顶层 user.id 精确关联；write/show/scan 不冒充交付。
writeFileSync(join(userData, 'data/outputs.json'), JSON.stringify({ 'layout-offline-task': [{ path: preview, ts: 5, src: 'deliver', turnId: 'layout-user' }] }) + '\n')
const env = { ...process.env }
for (const key of Object.keys(env)) if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_LAYOUT_|PROXY/i.test(key)) delete env[key]
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.platform === 'win32' ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), env.SystemRoot || 'C:\\Windows'].join(';') : '/usr/bin:/bin', SHELL: '/bin/sh', DESKCODE_USERDATA: userData, DESKCODE_UPDATE_DELAY_MS: '600000', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '', DC_LAYOUT_ROOT: root, DC_LAYOUT_BUILD_DIR: build, DC_LAYOUT_REPORT_DIR: reports, DC_LAYOUT_PREVIEW: preview })
let child
function stop() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(); rmSync(root, { recursive: true, force: true }); process.exit(130) })
let failed = true
try {
  const launch = []
  if (process.platform === 'linux' && process.env.DC_LAYOUT_NO_SANDBOX === '1') launch.push('--no-sandbox')
  launch.push(build)
  let log = ''
  child = spawn(electron, launch, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (b) => { log += b; process.stdout.write(b) })
  child.stderr.on('data', (b) => { log += b; process.stderr.write(b) })
  const timer = setTimeout(() => { log += '\n240 秒超时，仅停止本测试 Electron 进程树\n'; stop() }, 240000)
  try {
    const result = await new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => done({ code, signal })) })
    const file = join(reports, 'summary.json')
    const summary = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    failed = result.code !== 0 || !summary?.tests?.length || summary.failed !== 0
  } finally { clearTimeout(timer); stop(); writeFileSync(join(reports, 'electron.log'), log) }
} finally {
  stop(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const unchanged = { productionOutUnchanged: JSON.stringify(outBefore) === JSON.stringify(manifest(join(repo, 'out'))), sourceUnchangedDuringRun: JSON.stringify(sourceBefore) === JSON.stringify(manifest(join(repo, 'src'))), temporaryProfileRemoved: !existsSync(root) }
  writeFileSync(join(reports, 'integrity.json'), JSON.stringify(unchanged, null, 2) + '\n')
  if (!unchanged.productionOutUnchanged || !unchanged.sourceUnchangedDuringRun || !unchanged.temporaryProfileRemoved) failed = true
}
console.log(`\n布局回归${failed ? '失败' : '通过'}；报告：${reports}`)
process.exitCode = failed ? 1 : 0
