#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../..')
const require = createRequire(import.meta.url)
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('node tests/energy-ui/run.mjs --baseline | --current | --check [--rounds N] [--modes visible,hidden]\n默认 2 轮，两个场景，全部产物在 /tmp/dc315bench；依赖复用 node_modules。\nLinux 无显示时用 xvfb-run -a；必要时显式 DC_ENERGY_UI_NO_SANDBOX=1。')
  process.exit(0)
}
const opts = { rounds: 2, modes: 'visible,hidden' }
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (['--baseline', '--current', '--check'].includes(a)) continue
  assert.ok(['--rounds', '--modes'].includes(a), '未知参数 ' + a)
  assert.ok(args[i + 1], '缺少参数 ' + a)
  opts[a.slice(2)] = args[++i]
}
for (const file of ['run.mjs', 'suite.cjs', 'electron.vite.config.mjs']) {
  const r = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}
if (args.includes('--check')) { console.log('energy-ui 脚本语法通过'); process.exit(0) }
assert.equal(Number(args.includes('--baseline')) + Number(args.includes('--current')), 1, '指定 --baseline 或 --current')
opts.rounds = Number(opts.rounds)
assert.ok(Number.isInteger(opts.rounds) && opts.rounds >= 1 && opts.rounds <= 5)
assert.ok(opts.modes.split(',').every(m => ['visible', 'hidden'].includes(m)))
assert.equal(new Set(opts.modes.split(',')).size, opts.modes.split(',').length)
const root = '/tmp/dc315bench', base = join(root, 'base')
mkdirSync(root, { recursive: true })
const git = (...a) => { const r = spawnSync('git', a, { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
const head = git('rev-parse', 'HEAD')
function manifest(directory) {
  const result = {}
  function walk(p) { if (!existsSync(p)) return; for (const e of readdirSync(p, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) { const full = join(p, e.name); if (e.isDirectory()) walk(full); else if (e.isFile()) result[relative(directory, full)] = createHash('sha256').update(readFileSync(full)).digest('hex') } }
  walk(directory); return result
}
if (args.includes('--baseline') && !existsSync(join(root, 'baseline-source.json'))) {
  // 只使用当前 HEAD 的归档，不复制工作区，也不遍历/复制 git 历史。
  rmSync(base, { recursive: true, force: true }); mkdirSync(base)
  const archive = join(root, 'head.tar')
  git('archive', '--format=tar', '--output=' + archive, head)
  const r = spawnSync('tar', ['-xf', archive, '-C', base], { encoding: 'utf8' })
  rmSync(archive); assert.equal(r.status, 0, r.stderr)
  symlinkSync(join(repo, 'node_modules'), join(base, 'node_modules'), 'dir')
  writeFileSync(join(root, 'baseline-source.json'), JSON.stringify({ head, createdAt: new Date().toISOString(), method: 'git archive HEAD; node_modules symlink; no git history', srcSha256: manifest(join(base, 'src')) }, null, 2) + '\n')
}
const source = args.includes('--baseline') ? base : repo
if (source === base) {
  const saved = JSON.parse(readFileSync(join(root, 'baseline-source.json')))
  assert.deepEqual(manifest(join(base, 'src')), saved.srcSha256, '基线快照已改变；不要将当前源码复制到 base')
}
const label = source === base ? 'baseline' : 'current'
const work = mkdtempSync(join(root, label + '-'))
const build = join(work, 'build'), reports = join(work, 'report'), profile = join(work, 'profile')
mkdirSync(reports); mkdirSync(build)
const before = { src: manifest(join(source, 'src')), out: manifest(join(repo, 'out')), sourceOut: manifest(join(source, 'out')) }
const env = { ...process.env, DC_ENERGY_UI_SOURCE: source, DC_ENERGY_UI_BUILD: build }
const cli = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
console.log(`[${label}] 构建真实源码 ${source} → ${build}`)
const result = spawnSync(process.execPath, [cli, 'build', '--config', join(here, 'electron.vite.config.mjs')], { cwd: source, env, encoding: 'utf8', timeout: 180000 })
writeFileSync(join(reports, 'build.log'), (result.stdout || '') + (result.stderr || ''))
assert.equal(result.status, 0, '临时构建失败：' + join(reports, 'build.log'))
symlinkSync(join(repo, 'node_modules'), join(build, 'node_modules'), 'dir')
// 原样复用 context-ui 的离线 IPC 和安全启动封套，仅重定向测试路径/套件。
const context = join(source, 'tests/context-ui')
let bootstrap = readFileSync(join(context, 'electron-bootstrap.cjs'), 'utf8')
bootstrap = bootstrap.replaceAll('DC_CONTEXT_UI_', 'DC_ENERGY_UI_')
const from = "require('./suite.cjs')"
assert.ok(bootstrap.includes(from), 'context-ui 启动封套约定变化')
bootstrap = bootstrap.replace(from, `require(${JSON.stringify(join(here, 'suite.cjs'))})`)
writeFileSync(join(work, 'electron-bootstrap.cjs'), bootstrap)
writeFileSync(join(work, 'ipc-fixture.cjs'), readFileSync(join(context, 'ipc-fixture.cjs')))
writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'deskcode-energy-ui-bench', version: JSON.parse(readFileSync(join(source, 'package.json'))).version, main: join(work, 'electron-bootstrap.cjs') }, null, 2) + '\n')
const home = join(profile, 'home'), userData = join(profile, 'user-data')
for (const d of [home, join(userData, 'data'), join(home, '.claude'), join(home, 'roaming'), join(home, 'local')]) mkdirSync(d, { recursive: true })
writeFileSync(join(userData, 'data/settings.json'), JSON.stringify({ setupDone: true, autoCheckUpdate: false, updateMode: 'manual', updateTokenEnc: '', apiKeyEnc: '', apiBaseUrl: '', proxy: '', extraEnv: '', claudePath: join(profile, 'NONEXISTENT-CLAUDE'), notifyOS: false, notifySound: false, servicesOnQuit: 'keep', theme: 'dark' }) + '\n')
writeFileSync(join(userData, 'data/tasks.json'), '{}\n')
const launchEnv = { ...process.env }
for (const k of Object.keys(launchEnv)) if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_APPLICATION_CREDENTIALS$|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_CONTEXT_UI_|^DC_ENERGY_UI_|PROXY/i.test(k)) delete launchEnv[k]
Object.assign(launchEnv, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: process.platform === 'win32' ? [join(launchEnv.SystemRoot || 'C:\\Windows', 'System32'), launchEnv.SystemRoot || 'C:\\Windows'].join(';') : '/usr/bin:/bin', SHELL: '/bin/sh', DESKCODE_USERDATA: userData, DESKCODE_UPDATE_DELAY_MS: '600000', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '', DC_ENERGY_UI_ROOT: profile, DC_ENERGY_UI_BUILD_DIR: build, DC_ENERGY_UI_REPORT_DIR: reports, DC_ENERGY_UI_ROUNDS: String(opts.rounds), DC_ENERGY_UI_MODES: opts.modes })
writeFileSync(join(reports, 'environment.json'), JSON.stringify({ label, source, head: source === base ? JSON.parse(readFileSync(join(root, 'baseline-source.json'))).head : head, workingTree: source === repo ? git('status', '--short') : 'archived HEAD', node: process.versions.node, platform: process.platform, arch: process.arch, opts, sourceSha256: before.src, fixtureSha256: createHash('sha256').update(readFileSync(join(context, 'ipc-fixture.cjs'))).digest('hex'), harnessSha256: manifest(here), build, softwareRendering: true, isolation: 'real production main/preload/renderer; only original store exposed; context-ui simulated IPC and network/CLI blockers; temporary HOME/profile/build' }, null, 2) + '\n')
assert.ok(process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY, '用 xvfb-run -a 提供显示环境')
const electron = require('electron')
assert.ok(existsSync(electron), '已有 Electron 缺失')
let child, log = '', failed = true
function stop() { if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return; if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else { try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } } }
for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => { stop(); rmSync(profile, { recursive: true, force: true }); process.exit(130) })
try {
  const launch = process.platform === 'linux' && process.env.DC_ENERGY_UI_NO_SANDBOX === '1' ? ['--no-sandbox', build] : [build]
  console.log(`[${label}] ${opts.rounds} 轮 × ${opts.modes}；每场景约 12 秒流输出`)
  child = spawn(electron, launch, { cwd: profile, env: launchEnv, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', b => { log += b; process.stdout.write(b) })
  child.stderr.on('data', b => { log += b })
  const timer = setTimeout(() => { log += '\n本测试 240 秒超时\n'; stop() }, 240000)
  try { const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) }); const file = join(reports, 'summary.json'); const summary = existsSync(file) ? JSON.parse(readFileSync(file)) : null; failed = code !== 0 || !summary?.cases?.length || summary.failed !== 0 }
  finally { clearTimeout(timer); stop() }
} finally {
  stop(); writeFileSync(join(reports, 'electron.log'), log)
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  const integrity = { sourceUnchanged: JSON.stringify(before.src) === JSON.stringify(manifest(join(source, 'src'))), productionOutUnchanged: JSON.stringify(before.out) === JSON.stringify(manifest(join(repo, 'out'))), sourceOutUnchanged: JSON.stringify(before.sourceOut) === JSON.stringify(manifest(join(source, 'out'))), temporaryProfileRemoved: !existsSync(profile) }
  writeFileSync(join(reports, 'integrity.json'), JSON.stringify(integrity, null, 2) + '\n')
  if (Object.values(integrity).some(v => !v)) failed = true
}
if (!failed) writeFileSync(join(root, label + '-latest.json'), JSON.stringify({ reports, source, at: new Date().toISOString() }, null, 2) + '\n')
console.log(`\n${label} ${failed ? '失败' : '通过'}；报告 ${reports}`)
if (!failed && label === 'current' && existsSync(join(root, 'baseline-latest.json'))) {
  const baseline = JSON.parse(readFileSync(join(root, 'baseline-latest.json')))
  const a = JSON.parse(readFileSync(join(baseline.reports, 'summary.json'))), b = JSON.parse(readFileSync(join(reports, 'summary.json')))
  assert.deepEqual(a.workload, b.workload, '负载不一致，不能比较')
  assert.equal(a.electron, b.electron, 'Electron 版本不一致')
  const comparisons = []
  for (const mode of opts.modes.split(',')) {
    const x = a.aggregates[mode], y = b.aggregates[mode]
    if (!x || !y) continue
    const values = {}
    for (const key of Object.keys(x)) if (typeof x[key] === 'number' && typeof y[key] === 'number') values[key] = { baseline: x[key], current: y[key], changePercent: x[key] ? (y[key] / x[key] - 1) * 100 : null }
    comparisons.push({ mode, values })
  }
  writeFileSync(join(reports, 'comparison.json'), JSON.stringify({ baseline: baseline.reports, current: reports, comparisons, caveat: '同机同软件渲染条件中位数；更新数不是 React commit 数，CPU 不是电功耗。比较环境文件确认源码/fixture/显示环境一致。' }, null, 2) + '\n')
  console.log(JSON.stringify(comparisons, null, 2))
}
process.exitCode = failed ? 1 : 0
