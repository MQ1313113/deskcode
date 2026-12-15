#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, copyFileSync, symlinkSync, rmSync, statfsSync, realpathSync, readlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFake } from './fake-model.mjs'
const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../..'), require = createRequire(import.meta.url), base = '/tmp/dc0314/sdk'
const args = process.argv.slice(2), childFlag = '--network-child'
assert.ok(args.every(a => ['--check', '--probe', '--keep-going', childFlag].includes(a)), 'Unknown argument')
for (const file of ['run.mjs', 'fake-model.mjs', 'electron-bootstrap.cjs', 'suite.cjs', 'sdk-probe.cjs', 'electron.vite.config.mjs']) {
  const r = spawnSync(process.execPath, ['--check', join(here, file)], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr)
}
if (args.includes('--check')) { console.log('Syntax checked only; no engine/SDK behavior claim.'); process.exit(0) }
// Fail closed: native CLI children inherit a namespace with only the loopback device.
if (!args.includes(childFlag)) {
  const c = spawn('unshare', ['--user', '--map-current-user', '--net', '--keep-caps', '--', process.execPath, fileURLToPath(import.meta.url), ...args, childFlag], { cwd: repo, env: { ...process.env, DC_CONTEXT_PARENT_NET: readlinkSync('/proc/self/ns/net') }, stdio: 'inherit' })
  const code = await new Promise((r, j) => { c.once('error', j); c.once('close', r) }); process.exit(code ?? 1)
}
assert.ok(process.env.DC_CONTEXT_PARENT_NET, 'Network child must be launched by this runner')
assert.notEqual(readlinkSync('/proc/self/ns/net'), process.env.DC_CONTEXT_PARENT_NET, 'Network isolation not active')
const lo = spawnSync('/usr/sbin/ip', ['link', 'set', 'lo', 'up'], { encoding: 'utf8' }); assert.equal(lo.status, 0, lo.stderr)
const net = spawnSync('/usr/sbin/ip', ['-j', 'address'], { encoding: 'utf8' }); assert.equal(net.status, 0)
const interfaces = JSON.parse(net.stdout); assert.deepEqual(interfaces.map(i => i.ifname), ['lo'], 'Non-loopback interface present')
assert.ok(process.env.DISPLAY, 'Use xvfb-run -a node tests/context-sessions/run.mjs')
const disk = statfsSync('/tmp'); assert.ok(disk.bavail * disk.bsize > 160 * 1024 * 1024, 'Need 160 MiB free; do not delete other tests')
mkdirSync(base, { recursive: true }); assert.equal(realpathSync(base), base, 'Temporary base must not be a symlink')
const root = mkdtempSync(join(base, 'context-sessions-')), reports = join(root, 'reports'), build = join(root, 'build'), home = join(root, 'home'), userData = join(root, 'user-data'), temp = join(root, 'tmp')
for (const d of [reports, temp, join(home, '.claude'), join(home, 'roaming'), join(home, 'local'), join(userData, 'data')]) mkdirSync(d, { recursive: true })
writeFileSync(join(base, 'context-sessions-latest'), root + '\n'); console.log('Context sessions root ' + root)
const hashes = (dir, out = {}) => {
  if (!existsSync(dir)) return out
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = join(dir, e.name)
    if (e.isDirectory()) hashes(p, out)
    else if (e.isFile()) out[p.slice(repo.length + 1)] = createHash('sha256').update(readFileSync(p)).digest('hex')
  }
  return out
}
const snapshot = () => ({ ...hashes(join(repo, 'src')), ...hashes(join(repo, 'out')), ...Object.fromEntries(['package.json', 'package-lock.json'].filter(f => existsSync(join(repo, f))).map(f => [f, createHash('sha256').update(readFileSync(join(repo, f))).digest('hex')])) })
const before = snapshot(); writeFileSync(join(reports, 'source-before-sha256.json'), JSON.stringify(before, null, 2) + '\n')
const env = { ...process.env }
for (const k of Object.keys(env)) if (/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_|PROXY/i.test(k)) delete env[k]
const cli = join(repo, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude')
assert.ok(existsSync(cli), 'Official installed native CLI required; no install or fake CLI fallback')
const sdkVersion = JSON.parse(readFileSync(join(repo, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'))).version
assert.equal(sdkVersion, '0.3.332', 'Review SDK upgrade before changing locked evidence')
const cliSha = spawnSync('/usr/bin/sha256sum', [cli], { encoding: 'utf8' }); assert.equal(cliSha.status, 0)
const cliSha256 = cliSha.stdout.split(' ')[0]; assert.equal(cliSha256, 'a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026')
const fake = await startFake(join(reports, 'requests.jsonl'))
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: temp, TMP: temp, TEMP: temp, CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: '/usr/bin:/bin', SHELL: '/bin/bash', DESKCODE_USERDATA: userData, DESKCODE_UPDATE_DELAY_MS: '600000', ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'sk-ant-local-context-qa-not-real', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', DC_CONTEXT_ROOT: root, DC_CONTEXT_BUILD: build, DC_CONTEXT_REPORTS: reports, DC_CONTEXT_CLI: cli })
const localFixture = JSON.stringify({ effortLevel: 'low', modelSettings: { 'claude-opus-5-5': { effortLevel: 'low' } }, disableAutoCompact: false }) + '\n'
writeFileSync(join(home, '.claude/settings.json'), localFixture)
writeFileSync(join(userData, 'data/settings.json'), JSON.stringify({ setupDone: true, autoCheckUpdate: false, updateMode: 'manual', apiKeyEnc: '', apiBaseUrl: fake.url, extraEnv: '', claudePath: cli, notifyOS: false, notifySound: false, servicesOnQuit: 'keep', theme: 'dark', defaultPermissionMode: 'default' }) + '\n')
writeFileSync(join(userData, 'data/tasks.json'), '{}\n')
let child, success = false, phases = [], failure
const stop = () => { if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch {} } }
try {
  const version = spawnSync(cli, ['--version'], { cwd: root, env, encoding: 'utf8', timeout: 20000 }); assert.equal(version.status, 0, version.stderr)
  writeFileSync(join(reports, 'environment.json'), JSON.stringify({ sdkVersion, cliVersion: version.stdout.trim(), cliSha256, cli, node: process.version, root, interfaces, loopback: fake.url, namespace: readlinkSync('/proc/self/ns/net'), noCloudCredentials: true }, null, 2) + '\n')
  const buildCmd = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
  const b = spawnSync(process.execPath, [buildCmd, 'build', '--config', join(here, 'electron.vite.config.mjs')], { cwd: repo, env, encoding: 'utf8', timeout: 180000, maxBuffer: 8 * 1024 * 1024 })
  writeFileSync(join(reports, 'build.log'), (b.stdout || '') + (b.stderr || '')); assert.equal(b.status, 0, b.stderr)
  for (const f of ['main/index.js', 'preload/index.js', 'renderer/index.html']) assert.ok(existsSync(join(build, f)))
  for (const f of ['electron-bootstrap.cjs', 'suite.cjs', 'sdk-probe.cjs']) copyFileSync(join(here, f), join(root, f))
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
  writeFileSync(join(build, 'package.json'), JSON.stringify({ name: 'deskcode-context-sessions-test', version: '0.0.0', main: '../electron-bootstrap.cjs' }) + '\n')
  for (const phase of args.includes('--probe') ? ['probe'] : ['probe', 'primary', 'restart']) {
    if (phase === 'restart' && !existsSync(join(reports, 'restart-expected.json'))) { phases.push({ phase, failed: 1, blocked: 'No persisted primary recovery fixture' }); break }
    let log = '', truncated = false
    child = spawn('/usr/bin/setpriv', ['--no-new-privs', '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all', '--', require('electron'), '--no-sandbox', build], { cwd: root, env: { ...env, DC_CONTEXT_PHASE: phase }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const capture = b => { process.stdout.write(b); if (log.length < 2 * 1024 * 1024) log += b; else truncated = true }
    child.stdout.on('data', capture); child.stderr.on('data', capture)
    const timer = setTimeout(stop, phase === 'primary' ? 300000 : 160000)
    const code = await new Promise((r, j) => { child.once('error', j); child.once('close', r) }); clearTimeout(timer); stop()
    writeFileSync(join(reports, phase + '-electron.log'), log + (truncated ? '\n[log budget truncated]\n' : ''))
    const summaryFile = join(reports, phase + '-summary.json'), s = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile)) : { failed: 1, error: 'Electron exited without summary (timeout/crash)' }
    phases.push({ phase, code, failed: s.failed, passed: s.passed, pid: s.pid })
    if ((s.failed || code) && !args.includes('--keep-going')) break
  }
  success = phases.length === (args.includes('--probe') ? 1 : 3) && phases.every(p => p.failed === 0 && p.code === 0)
} catch (e) { failure = e.stack || String(e); console.error(failure) } finally {
  stop(); await fake.close()
  const after = snapshot(), sourceChangedDuringRun = JSON.stringify(before) !== JSON.stringify(after)
  const localSettingsUnchanged = readFileSync(join(home, '.claude/settings.json'), 'utf8') === localFixture
  success = success && !sourceChangedDuringRun && localSettingsUnchanged && !failure
  writeFileSync(join(reports, 'source-after-sha256.json'), JSON.stringify(after, null, 2) + '\n')
  writeFileSync(join(reports, 'run-result.json'), JSON.stringify({ success, probeOnly: args.includes('--probe'), phases, sourceChangedDuringRun, localSettingsUnchanged, failure, root, reports, scope: 'Official installed SDK/native CLI; production Electron/engine; kernel loopback-only network. No real provider behavior claim.' }, null, 2) + '\n')
  // Keep reports, official transcripts and persisted application data; remove only this run's reproducible output/caches.
  for (const p of [build, join(root, 'chromium'), join(home, '.cache'), join(root, 'logs'), temp]) rmSync(p, { recursive: true, force: true })
  console.log('Context sessions ' + (success ? 'PASS' : 'NOT PASS') + ' ' + reports)
}
process.exit(success ? 0 : 1)
