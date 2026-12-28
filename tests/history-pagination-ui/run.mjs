#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../..')
const require = createRequire(import.meta.url), args = process.argv.slice(2)
const files = ['run.mjs', 'electron-bootstrap.cjs', 'electron.vite.config.mjs', 'build-entry.cjs', 'ipc-fixture.cjs', 'native.cjs', 'suite.cjs', 'contract.cjs', 'self-check.cjs']
if (args.includes('--help')) {
  console.log('node tests/history-pagination-ui/run.mjs [--check | --build]\n--check：语法/独立路径/真实协议/分页夹具自检，绝不构建或启动Electron。\n--build：最终源码已复核，仅构建本目录.build并执行13项真实Electron离线验收。\n不加参数：运行已有独立构建（会验证源码指纹）。\nDC_PAGINATION_UI_REPORT_DIR：本测试artifacts或outputs内的新报告目录。\nDC_STATE_UI_NO_SANDBOX=1（或DC_PAGINATION_UI_NO_SANDBOX=1）：显式关闭Linux Chromium测试沙箱。')
  process.exit(0)
}
assert.ok(args.every(a => ['--build', '--check'].includes(a)), '未知参数；请用 --help')
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}
assert.ok(existsSync(join(here, 'README.md')), '要求README说明验收边界')
const config = readFileSync(join(here, 'electron.vite.config.mjs'), 'utf8')
assert.ok(!/resolve\(repo, 'src\/main/.test(config), '测试不能加载生产main/SDK')
for (const dir of ['main', 'preload', 'renderer']) assert.ok(config.includes(`.build/${dir}`), '必须独立构建：' + dir)
if (args.includes('--check')) {
  const result = await require('./self-check.cjs').selfCheck()
  console.log('CHECK通过：' + JSON.stringify(result) + '\n未构建或启动Electron；仅骨架/夹具自检，不代表生产分页验收。')
  process.exit(0)
}
const { CASE_NAMES, ADAPTER_STATUS } = require('./suite.cjs')
assert.equal(ADAPTER_STATUS, 'final-source-reviewed', '父尚未通知源码稳定且最终接口尚未复核：测试骨架就绪阻断，不是生产失败')
const protocol = require('./contract.cjs').readContract()
const noSandbox = process.platform === 'linux' && (process.env.DC_STATE_UI_NO_SANDBOX === '1' || process.env.DC_PAGINATION_UI_NO_SANDBOX === '1')
function manifest(directory) {
  const result = {}
  function walk(p) {
    if (!existsSync(p)) return
    for (const entry of readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(p, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result[relative(repo, full)] = createHash('sha256').update(readFileSync(full)).digest('hex')
    }
  }
  walk(directory); return result
}
const reports = resolve(process.env.DC_PAGINATION_UI_REPORT_DIR || join(here, 'artifacts', new Date().toISOString().replace(/[:.]/g, '-')))
assert.ok(['artifacts', 'outputs'].some(dir => reports.startsWith(join(here, dir) + sep)), '报告必须位于本测试artifacts/或outputs/子目录')
assert.ok(!existsSync(reports), '报告目录必须是新的，避免读取旧summary')
mkdirSync(reports, { recursive: true })
writeFileSync(join(reports, 'protocol.json'), JSON.stringify(protocol, null, 2) + '\n')
const outBefore = manifest(join(repo, 'out')), sourceBefore = manifest(join(repo, 'src'))
const build = join(here, '.build'), stamp = join(build, 'source-manifest.json')
if (args.includes('--build')) {
  const cli = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
  const result = spawnSync(process.execPath, [cli, 'build', '--config', join(here, 'electron.vite.config.mjs')], { cwd: repo, encoding: 'utf8', timeout: 180000 })
  writeFileSync(join(reports, 'build.log'), (result.stdout || '') + (result.stderr || ''))
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '')
  assert.equal(result.status, 0, '独立测试构建失败')
  assert.deepEqual(manifest(join(repo, 'src')), sourceBefore, '构建期间源码变化，请等并行修复固定后重新运行')
  writeFileSync(stamp, JSON.stringify(sourceBefore, null, 2) + '\n')
}
for (const file of ['preload/index.js', 'renderer/index.html', 'source-manifest.json']) assert.ok(existsSync(join(build, file)), '缺少 ' + file + '；源码固定后运行 --build')
assert.deepEqual(JSON.parse(readFileSync(stamp, 'utf8')), sourceBefore, '独立产物与当前源码不同；重新 --build')
const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version
writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'deskcode-history-pagination-ui-offline', version, main: '../electron-bootstrap.cjs' }, null, 2) + '\n')
writeFileSync(join(reports, 'environment.json'), JSON.stringify({ version, node: process.versions.node, host: process.platform, arch: process.arch, args, build, explicitNoLinuxChromiumSandbox: noSandbox, sourceSha256: sourceBefore, productionOutSha256: outBefore, isolation: '独立离线Electron主进程；真实生产preload、renderer、CSS与store；不导入生产main/engine/SDK；受控history IPC；临时HOME/profile；网络、进程及外部操作fail-closed。' }, null, 2) + '\n')
const electron = require('electron')
assert.ok(existsSync(electron), '现有Electron依赖缺失；本脚本不下载依赖')
if (process.platform === 'linux') assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, '需要显示环境，请用 xvfb-run -a')
const root = mkdtempSync(join(tmpdir(), 'deskcode-history-pagination-ui-')), home = join(root, 'home'), userData = join(root, 'profile')
for (const dir of [home, userData, join(home, 'roaming'), join(home, 'local'), join(home, '.claude')]) mkdirSync(dir, { recursive: true })
const env = { ...process.env }
for (const key of Object.keys(env)) if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_PAGINATION_UI_|PROXY/i.test(key)) delete env[key]
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.platform === 'win32' ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), env.SystemRoot || 'C:\\Windows'].join(';') : '/usr/bin:/bin', SHELL: '/bin/sh', DESKCODE_USERDATA: userData, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '', DC_PAGINATION_UI_ROOT: root, DC_PAGINATION_UI_BUILD_DIR: build, DC_PAGINATION_UI_REPORT_DIR: reports, DC_PAGINATION_UI_VERSION: version })
let child, failed = true, log = ''
function stop() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(); rmSync(root, { recursive: true, force: true }); process.exit(130) })
try {
  const launch = []
  if (noSandbox) launch.push('--no-sandbox')
  launch.push(build)
  child = spawn(electron, launch, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', b => { log += b; process.stdout.write(b) }); child.stderr.on('data', b => { log += b; process.stderr.write(b) })
  const sourceWatcher = setInterval(() => {
    if (JSON.stringify(manifest(join(repo, 'src'))) !== JSON.stringify(sourceBefore)) {
      log += '\n源码在运行中变化，立即停止；环境阻断，须待父固定源码后重新build。\n'
      process.stderr.write('源码变化：立即停止本测试Electron。\n'); stop()
    }
  }, 1000)
  const timer = setTimeout(() => { log += '\n240秒超时，仅停止本测试Electron进程树\n'; stop() }, 240000)
  try {
    const result = await new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => done({ code, signal })) })
    const file = join(reports, 'summary.json'), summary = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    failed = result.code !== 0 || summary?.tests?.length !== CASE_NAMES.length || summary.failed !== 0
  } finally { clearTimeout(timer); clearInterval(sourceWatcher); stop() }
} finally {
  stop(); writeFileSync(join(reports, 'electron.log'), log); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const integrity = { productionOutUnchanged: JSON.stringify(outBefore) === JSON.stringify(manifest(join(repo, 'out'))), sourceUnchangedDuringRun: JSON.stringify(sourceBefore) === JSON.stringify(manifest(join(repo, 'src'))), temporaryProfileRemoved: !existsSync(root) }
  writeFileSync(join(reports, 'integrity.json'), JSON.stringify(integrity, null, 2) + '\n')
  if (Object.values(integrity).some(v => !v)) failed = true
}
console.log(`\n历史分页界面验收${failed ? '失败' : '通过'}；报告：${reports}`)
process.exitCode = failed ? 1 : 0
