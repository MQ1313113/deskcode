#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '../..')
const reports = '/tmp/deskcode040-qa'
const fingerprintFile = path.join(here, 'build-fingerprint.json')
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex')
function tree(directory) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? tree(file) : entry.isFile() ? [file] : []
  })
}
function filesFingerprint(files) {
  return files.map((file) => ({ file: path.relative(project, file), sha256: hash(fs.readFileSync(file)) }))
}
function buildFingerprint() {
  const out = path.join(project, 'out')
  for (const name of ['main/index.js', 'preload/index.js', 'renderer/index.html']) assert.ok(fs.existsSync(path.join(out, name)), `Missing build: out/${name}`)
  const sources = [...tree(path.join(project, 'src')), ...['package.json', 'package-lock.json', 'electron.vite.config.ts', 'tsconfig.node.json', 'tsconfig.web.json'].map((name) => path.join(project, name))]
  // A stamp may only be recorded for an out that is newer than every production input.
  const newestSource = Math.max(...sources.map((file) => fs.statSync(file).mtimeMs))
  const oldestEntry = Math.min(...['main/index.js', 'preload/index.js', 'renderer/index.html'].map((file) => fs.statSync(path.join(out, file)).mtimeMs))
  assert.ok(oldestEntry >= newestSource, 'out predates source/package changes. Run npm run build successfully before --record-build.')
  return { version: JSON.parse(fs.readFileSync(path.join(project, 'package.json'))).version, sources: filesFingerprint(sources), out: filesFingerprint(tree(out)) }
}
if (process.argv.includes('--record-build')) {
  const fingerprint = buildFingerprint()
  assert.equal(fingerprint.version, '0.4.0', 'Do not certify the old release as v0.4.0')
  fs.writeFileSync(fingerprintFile, JSON.stringify({ recordedAt: new Date().toISOString(), ...fingerprint }, null, 2) + '\n')
  console.log(`Fresh v0.4.0 build recorded: ${fingerprintFile}\nThis records provenance only; it does not run Electron.`)
  process.exit(0)
}
if (!process.argv.includes('--run')) {
  console.log('After a SUCCESSFUL npm run build:\n  node tests/workbench/run.mjs --record-build\nWhen authorized to execute:\n  node tests/workbench/run.mjs --run\nArtifacts: /tmp/deskcode040-qa/{summary.json,terminal.png,runs/...}')
  process.exit(0)
}
assert.equal(process.platform, 'linux', 'This harness targets Linux/xvfb')
assert.ok(fs.existsSync(fingerprintFile), 'No certified fresh build. Run --record-build after npm run build.')
const recorded = JSON.parse(fs.readFileSync(fingerprintFile))
const { recordedAt, ...expected } = recorded
assert.deepEqual(buildFingerprint(), expected, 'Production source or out changed since --record-build. Rebuild and record again; do not test stale artifacts.')

fs.mkdirSync(path.join(reports, 'runs'), { recursive: true })
fs.rmSync(path.join(reports, 'terminal.png'), { force: true })
const root = fs.mkdtempSync(path.join(reports, 'runs/run-'))
for (const name of ['home', 'userData', 'app', 'launcher', 'blocked-home', 'logs', 'chromium', 'xdg-config', 'xdg-cache', 'xdg-data', 'xdg-runtime', 'bin', 'reports']) fs.mkdirSync(path.join(root, name))
fs.writeFileSync(path.join(root, 'launcher/package.json'), JSON.stringify({ name: 'deskcode', productName: 'DeskCode', version: expected.version, main: `${root}/app/tests/workbench/electron-bootstrap.cjs` }) + '\n')
fs.chmodSync(path.join(root, 'xdg-runtime'), 0o700)
const projectA = path.join(root, '项目 A 中文 $ [括号] \' 单引号 & 空格')
const projectB = path.join(root, '项目 B 隔离 # 非模型工作目录')
for (const directory of [projectA, projectB]) fs.mkdirSync(directory)
fs.writeFileSync(path.join(projectA, '文件 中文 $ [1] \' &.txt'), 'DeskCode QA fixture only\n')
const legacyFiles = []
function sentinel(relative, content) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  legacyFiles.push(file)
}
for (const model of ['.claude', '.codex', '.gemini']) {
  sentinel(`home/${model}/settings.json`, JSON.stringify({ qaSentinel: model, credentials: 'FAKE-NOT-A-REAL-ACCOUNT' }) + '\n')
  sentinel(`home/${model}/projects/旧项目 中文/session.jsonl`, '{"qa":"legacy session must stay untouched"}\n')
}
sentinel('home/.claude.json', '{"qa":"fake legacy account sentinel"}\n')
sentinel('userData/data/settings.json', '{\n  "qaSentinel": "old settings exact bytes",\n  "theme": "dark",\n  "claudePath": "DO-NOT-PROBE-OLD-MODEL"\n}\n')
sentinel('userData/data/tasks.json', '{"legacy-model-task":{"id":"legacy-model-task","title":"old model task must not be imported","cwd":"/nonexistent","model":"legacy"}}\n')
sentinel('userData/data/projects.json', '{"mine":[],"recent":[],"qaSentinel":"legacy-project-settings"}\n')
for (const name of ['claude', 'codex', 'gemini']) {
  const file = path.join(root, 'bin', name)
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${name} invoked' >> '${root}/reports/model-cli.log'\nexit 97\n`)
  fs.chmodSync(file, 0o755)
}
function snapshot() {
  return legacyFiles.map((file) => {
    const stat = fs.statSync(file)
    return { file: path.relative(root, file), sha256: hash(fs.readFileSync(file)), mtimeMs: stat.mtimeMs, mode: stat.mode }
  })
}
const before = snapshot()
fs.writeFileSync(path.join(root, 'fixture.json'), JSON.stringify({ root, reports, projectA, projectB, legacyFiles: legacyFiles.map((file) => path.relative(root, file)), fingerprint: expected }, null, 2) + '\n')
const env = {
  PATH: `${root}/bin:/usr/bin:/bin`, HOME: `${root}/home`, USER: 'deskcode-qa', LOGNAME: 'deskcode-qa', SHELL: '/bin/bash',
  LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'xterm-256color',
  XDG_CONFIG_HOME: `${root}/xdg-config`, XDG_CACHE_HOME: `${root}/xdg-cache`, XDG_DATA_HOME: `${root}/xdg-data`, XDG_RUNTIME_DIR: `${root}/xdg-runtime`,
  DESKCODE_USERDATA: `${root}/userData`, DC_WORKBENCH_ROOT: root,
  ELECTRON_DISABLE_SECURITY_WARNINGS: 'true', TMPDIR: root,
  // No inherited API keys, login tokens, proxy vars, NODE_OPTIONS, renderer URL or real X authority.
}
fs.writeFileSync(path.join(root, 'reports/provenance.json'), JSON.stringify({ recordedAt, ...expected, isolation: 'unshare -Urnm; read-only app bind; /home/ubuntu hidden; curated environment' }, null, 2) + '\n')
async function phase(name) {
  console.log(`Running ${name}: real Electron + native PTY, max 100 seconds; root=${root}`)
  const log = fs.createWriteStream(path.join(root, `reports/${name}.log`))
  const child = spawn('/usr/bin/xvfb-run', ['-a', '-s', '-screen 0 1440x1000x24 -nolisten tcp', '/usr/bin/unshare', '-Urnm', '/bin/bash', path.join(here, 'isolate.sh'), root, project, name], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log.write(data); process.stdout.write(data) })
  const timer = setTimeout(() => { console.error(`${name} exceeded 100 seconds; terminating the namespace process group`); try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 100_000)
  try {
    return await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('exit', (code, signal) => resolve({ code, signal }))
    })
  } finally { clearTimeout(timer); log.end() }
}
const phases = []
let error
try {
  const first = await phase('initial')
  phases.push({ phase: 'initial', ...first })
  if (first.code === 0 || fs.existsSync(path.join(root, 'reports/saved-tasks.json'))) phases.push({ phase: 'reopen', ...await phase('reopen') })
} catch (e) { error = e.stack || String(e) }
const after = snapshot()
const legacyUnchanged = JSON.stringify(before) === JSON.stringify(after)
const summaries = ['initial', 'reopen'].flatMap((name) => {
  const file = path.join(root, `reports/${name}-summary.json`)
  return fs.existsSync(file) ? [JSON.parse(fs.readFileSync(file))] : []
})
const tests = summaries.flatMap((summary) => summary.tests || [])
tests.push({ name: '旧模型目录、旧模型任务和老设置的字节/mtime/mode 不变', status: legacyUnchanged ? 'pass' : 'fail', ...(legacyUnchanged ? {} : { before, after }) })
const failed = tests.filter((test) => test.status !== 'pass').length + (phases.length < 2 || phases.some((phase) => phase.code !== 0) || error ? 1 : 0)
const summary = { version: '0.4.0', root, recordedAt, phases, failed, passed: tests.filter((test) => test.status === 'pass').length, tests, ...(error ? { error } : {}), screenshot: fs.existsSync(path.join(root, 'reports/terminal.png')) ? `${reports}/terminal.png` : null }
fs.writeFileSync(path.join(root, 'reports/summary.json'), JSON.stringify(summary, null, 2) + '\n')
fs.writeFileSync(path.join(reports, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
if (summary.screenshot) fs.copyFileSync(path.join(root, 'reports/terminal.png'), summary.screenshot)
console.log(`QA ${failed ? 'FAILED' : 'PASSED'}: ${summary.passed} passed, ${failed} failed; ${reports}/summary.json`)
process.exitCode = failed ? 1 : 0
