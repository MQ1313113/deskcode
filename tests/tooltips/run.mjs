#!/usr/bin/env node
// 不构建、不安装依赖、不改源码、不使用远程账号、不启动常驻服务。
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
  console.log('node tests/tooltips/run.mjs [--check] [--repeat N]\nDC_TOOLTIP_BUILD_DIR：已有 out/ 构建目录；DC_TOOLTIP_REPORT_DIR：tests/tooltips/ 内的报告目录；DC_TOOLTIP_NO_SANDBOX=1：显式关闭 Linux 沙箱（仅隔离测试环境）。')
  process.exit(0)
}
assert.ok(args.every((a, i) => ['--check', '--repeat'].includes(a) || (i > 0 && args[i - 1] === '--repeat')), '未知参数；请用 --help')
const repeatAt = args.indexOf('--repeat')
const repeat = repeatAt === -1 ? 1 : Number(args[repeatAt + 1])
assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 20, '--repeat 必须为 1..20')
const build = resolve(process.env.DC_TOOLTIP_BUILD_DIR || join(repo, 'out'))
const electron = require('electron')
for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html']) {
  assert.ok(existsSync(join(build, file)), `缺少已有产物：${join(build, file)}。请先协调构建；本脚本不会执行构建。`)
}
assert.ok(existsSync(electron), '现有 Electron 运行时缺失；请单独协调依赖安装。')
for (const file of ['run.mjs', 'electron-bootstrap.cjs', 'suite.cjs']) {
  const result = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}
if (args.includes('--check')) {
  console.log(`语法与前置检查通过\nElectron：${electron}\n已有构建：${build}\n未启动应用；尚未执行提示行为回归。`)
  process.exit(0)
}
if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  throw new Error('没有图形显示环境。请用：xvfb-run -a node tests/tooltips/run.mjs')
}
const reports = resolve(process.env.DC_TOOLTIP_REPORT_DIR || join(here, 'artifacts', new Date().toISOString().replace(/[:.]/g, '-')))
assert.ok(reports.startsWith(here + '/') || (process.platform === 'win32' && reports.startsWith(here + '\\')), '报告必须位于 tests/tooltips/ 内')
mkdirSync(reports, { recursive: true })

function isolatedEnv(root, report) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_TOOLTIP_|PROXY/i.test(key)) delete env[key]
  }
  const home = join(root, 'home')
  const userData = join(root, 'user-data')
  for (const folder of [home, userData, join(userData, 'data'), join(home, '.claude'), join(home, 'roaming'), join(home, 'local')]) mkdirSync(folder, { recursive: true })
  // 不使用真实 CLI、登录 shell 配置、项目、任务或服务。
  writeFileSync(join(userData, 'data/settings.json'), JSON.stringify({ setupDone: true, autoCheckUpdate: false, updateMode: 'manual', updateTokenEnc: '', apiKeyEnc: '', apiBaseUrl: '', proxy: '', extraEnv: '', claudePath: join(root, 'nonexistent-claude'), notifyOS: false, notifySound: false, servicesOnQuit: 'keep', theme: 'dark' }) + '\n')
  writeFileSync(join(userData, 'data/tasks.json'), '{}\n')
  const systemPath = process.platform === 'win32'
    ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), env.SystemRoot || 'C:\\Windows'].join(';')
    : '/usr/bin:/bin'
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: systemPath,
    // 临时 HOME 不含用户登录配置；封套还会禁止读取机器登录 shell 配置。
    SHELL: '/bin/sh', DESKCODE_USERDATA: userData, DESKCODE_UPDATE_DELAY_MS: '600000',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '',
    DC_TOOLTIP_BUILD_DIR: build, DC_TOOLTIP_REPO: repo, DC_TOOLTIP_ROOT: root, DC_TOOLTIP_REPORT_DIR: report }
}

let current
async function stopOwned() {
  const child = current
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await stopOwned(); process.exit(130) })
let failed = false
for (let index = 1; index <= repeat; index++) {
  const root = mkdtempSync(join(tmpdir(), 'deskcode-tooltip-'))
  const report = join(reports, `run-${index}`)
  mkdirSync(report, { recursive: true })
  const env = isolatedEnv(root, report)
  const launchArgs = []
  if (process.platform === 'linux' && process.env.DC_TOOLTIP_NO_SANDBOX === '1') launchArgs.push('--no-sandbox')
  launchArgs.push(join(here, 'electron-bootstrap.cjs'))
  console.log(`\n[悬停回归] ${index}/${repeat}：现有 Electron + ${build}`)
  let log = ''
  let timer
  try {
    current = spawn(electron, launchArgs, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    current.stdout.on('data', (bytes) => { log += bytes; process.stdout.write(bytes) })
    current.stderr.on('data', (bytes) => { log += bytes; process.stderr.write(bytes) })
    const done = new Promise((resolveExit, reject) => {
      current.once('error', reject)
      current.once('close', (code, signal) => resolveExit({ code, signal }))
    })
    timer = setTimeout(() => { log += '\n测试超时（180s）；仅终止本测试进程树。\n'; void stopOwned() }, 180_000)
    const exit = await done
    const summaryFile = join(report, 'summary.json')
    const summary = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, 'utf8')) : null
    if (exit.code !== 0 || !summary || summary.failed || !summary.tests?.length) {
      failed = true
      console.error(`[悬停回归] 失败（${exit.code ?? exit.signal}）；证据：${report}`)
    } else console.log(`[悬停回归] 通过 ${summary.tests.length} 项；证据：${report}`)
  } catch (error) {
    failed = true
    log += '\n' + error.stack + '\n'
    console.error(error)
  } finally {
    clearTimeout(timer)
    await stopOwned()
    writeFileSync(join(report, 'electron.log'), log)
    current = null
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}
console.log(`\n报告目录：${reports}`)
process.exitCode = failed ? 1 : 0
