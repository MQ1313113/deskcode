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
const files = ['run.mjs', 'electron-bootstrap.cjs', 'electron.vite.config.mjs', 'fixture.cjs', 'suite.cjs']
if (args.includes('--help')) {
  console.log('node tests/message-navigation-ui/run.mjs [--check | --build]\n--check：语法/独立路径/离线controlled promise检查，绝不构建或启动Electron。\n--build：仅构建tests/message-navigation-ui/.build并执行真实Electron离线renderer回归。\n不加参数：运行已有独立构建（会验证源码指纹）。\nDC_MESSAGE_NAV_REPORT_DIR：本测试artifacts或outputs内的新报告目录。\nDC_MESSAGE_NAV_NO_SANDBOX=1：显式关闭Linux Chromium测试沙箱。')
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
  const { makeFixture, navigationItems } = require('./fixture.cjs')
  const fixture = makeFixture({ root: '/offline-check-only', version: 'check-only', userData: '/offline-check-only/profile' })
  const items = navigationItems(fixture.cwd), users = items.filter(i => i.kind === 'user')
  assert.equal(users.length, 61, '确定性顶层 user 数量')
  assert.equal(new Set(items.map(i => i.id)).size, items.length, '所有顶层 id 唯一')
  assert.equal(users.filter(i => i.text === users[4].text).length, 2, '两个重复正文具有独立 id')
  assert.ok(users.some(i => !i.text.trim() && i.images.length), '纯图片夹具')
  assert.ok(users.some(i => !i.text.trim() && i.files?.length), '纯附件夹具')
  fixture.wc = { send() {} }
  const send = fixture.hold('send'), sendResult = fixture.handlers['tasks:send']('a', 'offline', [], [])
  let settled = false; sendResult.then(() => { settled = true })
  await Promise.resolve(); assert.equal(settled, false); assert.equal(send.entered, true)
  fixture.emitState('a', 'idle'); fixture.release('send'); assert.deepEqual(await sendResult, { ok: true })
  fixture.tasks[0].state = 'running'
  const list = fixture.hold('list'), listResult = fixture.handlers['tasks:list']()
  fixture.emitState('a', 'idle'); assert.equal(list.entered, true); fixture.release('list')
  assert.equal((await listResult)[0].state, 'running', '必须能产生过期列表快照')
  assert.equal(fixture.tasks[0].state, 'idle', 'fixture当前状态与过期快照独立')
  console.log('CHECK通过：脚本语法、独立构建路径及send/list controlled promise；未构建、未启动Electron、未验收生产行为。')
  process.exit(0)
}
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
const reports = resolve(process.env.DC_MESSAGE_NAV_REPORT_DIR || join(here, 'artifacts', new Date().toISOString().replace(/[:.]/g, '-')))
assert.ok(['artifacts', 'outputs'].some(dir => reports.startsWith(join(here, dir) + sep)), '报告必须位于本测试artifacts/或outputs/子目录')
assert.ok(!existsSync(reports), '报告目录必须是新的，避免读取旧summary')
mkdirSync(reports, { recursive: true })
const outBefore = manifest(join(repo, 'out')), sourceBefore = manifest(join(repo, 'src'))
const inheritedFiles = ['run.mjs', 'electron-bootstrap.cjs', 'electron.vite.config.mjs', 'build-entry.cjs', 'ipc-fixture.cjs', 'native.cjs', 'suite.cjs', 'README.md', '.gitignore']
const inheritedManifest = () => Object.fromEntries(inheritedFiles.map(file => [file, createHash('sha256').update(readFileSync(join(here, '../task-state-ui', file))).digest('hex')]))
const inheritedBefore = inheritedManifest()
writeFileSync(join(reports, 'inherited-tests-manifest.json'), JSON.stringify(inheritedBefore, null, 2) + '\n')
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
writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'deskcode-message-navigation-ui-offline', version, main: '../electron-bootstrap.cjs' }, null, 2) + '\n')
writeFileSync(join(reports, 'environment.json'), JSON.stringify({ version, node: process.versions.node, host: process.platform, arch: process.arch, args, build, sourceSha256: sourceBefore, productionOutSha256: outBefore, isolation: 'Offline-only custom Electron main; original product preload, renderer, CSS and Zustand store. No production main/engine/SDK imported. Controlled mock IPC, temporary HOME/profile, network/process fail-closed.' }, null, 2) + '\n')
const electron = require('electron')
assert.ok(existsSync(electron), '现有Electron依赖缺失；本脚本不下载依赖')
if (process.platform === 'linux') assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, '需要显示环境，请用 xvfb-run -a')
const root = mkdtempSync(join(tmpdir(), 'deskcode-message-navigation-ui-')), home = join(root, 'home'), userData = join(root, 'profile')
for (const dir of [home, userData, join(home, 'roaming'), join(home, 'local'), join(home, '.claude')]) mkdirSync(dir, { recursive: true })
const env = { ...process.env }
for (const key of Object.keys(env)) if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_MESSAGE_NAV_|PROXY/i.test(key)) delete env[key]
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.platform === 'win32' ? [join(env.SystemRoot || 'C:\\Windows', 'System32'), env.SystemRoot || 'C:\\Windows'].join(';') : '/usr/bin:/bin', SHELL: '/bin/sh', DESKCODE_USERDATA: userData, HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '', DC_MESSAGE_NAV_ROOT: root, DC_MESSAGE_NAV_BUILD_DIR: build, DC_MESSAGE_NAV_REPORT_DIR: reports, DC_MESSAGE_NAV_VERSION: version })
let child, failed = true, log = ''
function stop() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(); rmSync(root, { recursive: true, force: true }); process.exit(130) })
try {
  const launch = []
  if (process.platform === 'linux' && process.env.DC_MESSAGE_NAV_NO_SANDBOX === '1') launch.push('--no-sandbox')
  launch.push(build)
  child = spawn(electron, launch, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', b => { log += b; process.stdout.write(b) }); child.stderr.on('data', b => { log += b; process.stderr.write(b) })
  const timer = setTimeout(() => { log += '\n240秒超时，仅停止本测试Electron进程树\n'; stop() }, 240000)
  try {
    const result = await new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => done({ code, signal })) })
    const file = join(reports, 'summary.json'), summary = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    failed = result.code !== 0 || !summary?.tests?.length || summary.failed !== 0
  } finally { clearTimeout(timer); stop() }
} finally {
  stop(); writeFileSync(join(reports, 'electron.log'), log); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const integrity = { productionOutUnchanged: JSON.stringify(outBefore) === JSON.stringify(manifest(join(repo, 'out'))), sourceUnchangedDuringRun: JSON.stringify(sourceBefore) === JSON.stringify(manifest(join(repo, 'src'))), originalTaskStateTestsUnchanged: JSON.stringify(inheritedBefore) === JSON.stringify(inheritedManifest()), temporaryProfileRemoved: !existsSync(root) }
  writeFileSync(join(reports, 'integrity.json'), JSON.stringify(integrity, null, 2) + '\n')
  if (Object.values(integrity).some(v => !v)) failed = true
}
console.log(`\n消息导航验收${failed ? '失败' : '通过'}；报告：${reports}`)
process.exitCode = failed ? 1 : 0
