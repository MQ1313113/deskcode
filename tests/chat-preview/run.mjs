#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const project = path.resolve(here, '../..')
const manifest = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'))
assert.equal(manifest.name, 'deskcode-preview')
assert.match(manifest.version, /^\d+\.\d+\.\d+-preview\.\d+$/)
const reports = `/tmp/deskcode-${manifest.version}-chat-qa`
const delivery = path.resolve(project, '..', `deskcode-${manifest.version}`)
const fingerprintFile = path.join(reports, 'build-fingerprint.json')
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex')
function tree(directory) {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? tree(file) : entry.isFile() ? [file] : []
  })
}
function fingerprint() {
  const out = path.join(project, 'out')
  const entries = ['main/index.js', 'preload/index.js', 'renderer/index.html'].map((name) => path.join(out, name))
  for (const file of entries) assert.ok(fs.existsSync(file), `Missing build ${file}`)
  const sources = [...tree(path.join(project, 'src')), ...['package.json', 'package-lock.json', 'electron.vite.config.ts', 'tsconfig.node.json', 'tsconfig.web.json'].map((name) => path.join(project, name))]
  assert.ok(Math.min(...entries.map((file) => fs.statSync(file).mtimeMs)) >= Math.max(...sources.map((file) => fs.statSync(file).mtimeMs)), 'out is stale. Coordinate a successful npm run build before recording.')
  const files = (list) => list.map((file) => ({ file: path.relative(project, file), sha256: hash(fs.readFileSync(file)) }))
  return { version: JSON.parse(fs.readFileSync(path.join(project, 'package.json'))).version, sources: files(sources), out: files(tree(out)) }
}
if (process.argv.includes('--record-build')) {
  const current = fingerprint()
  assert.equal(current.version, manifest.version)
  fs.mkdirSync(reports, { recursive: true })
  fs.writeFileSync(fingerprintFile, JSON.stringify({ recordedAt: new Date().toISOString(), ...current }, null, 2) + '\n')
  console.log(`Fresh preview build recorded: ${fingerprintFile}; Electron has NOT been run.`)
  process.exit(0)
}
if (!process.argv.includes('--run')) {
  console.log(`构建成功后运行：\n  node tests/chat-preview/run.mjs --record-build\n  node tests/chat-preview/run.mjs --run\n报告：${reports}；交付：${delivery}`)
  process.exit(0)
}
assert.equal(process.platform, 'linux')
assert.ok(fs.existsSync(fingerprintFile), 'Record the fresh coordinated build first')
const { recordedAt, ...expected } = JSON.parse(fs.readFileSync(fingerprintFile))
assert.deepEqual(fingerprint(), expected, 'Source/build changed after recording. Rebuild and record; never test stale out.')
fs.mkdirSync(path.join(reports, 'runs'), { recursive: true })
fs.mkdirSync(delivery, { recursive: true })
for (const name of ['chat-preview.png', 'chat-preview-summary.json']) fs.rmSync(path.join(delivery, name), { force: true })
const root = fs.mkdtempSync(path.join(reports, 'runs/run-'))
for (const name of ['home', 'userData', 'app', 'launcher', 'blocked-home', 'logs', 'chromium', 'xdg-config', 'xdg-cache', 'xdg-data', 'xdg-runtime', 'bin', 'reports', 'fixture']) fs.mkdirSync(path.join(root, name))
fs.chmodSync(path.join(root, 'xdg-runtime'), 0o700)
fs.writeFileSync(path.join(root, 'launcher/package.json'), JSON.stringify({ name: 'deskcode', productName: 'DeskCode', version: expected.version, main: `${root}/app/tests/chat-preview/electron-bootstrap.cjs` }) + '\n')
const projectA = path.join(root, '预览验收项目 中文 $ [括号] 单引号\' & 空格')
const projectB = path.join(root, '另一个任务项目 # 隔离')
for (const file of [projectA, projectB]) fs.mkdirSync(file)
const program = path.join(root, 'fixture/local-dialogue.py')
fs.copyFileSync(path.join(here, 'local-dialogue.py'), program)
fs.chmodSync(program, 0o755)
const legacy = []
function sentinel(relative, content) {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); legacy.push(file)
}
for (const model of ['.claude', '.codex', '.gemini']) {
  sentinel(`home/${model}/settings.json`, '{"credentials":"FAKE-ACCOUNT-SENTINEL-NEVER-REAL"}\n')
  sentinel(`home/${model}/projects/旧中文目录/session.jsonl`, '{"qa":"never import or access"}\n')
}
sentinel('home/.claude.json', '{"qa":"fake-account-only"}\n')
for (const name of ['claude', 'codex', 'gemini']) {
  const file = path.join(root, 'bin', name)
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${name} invoked' >> '${root}/reports/model-cli.log'\nexit 97\n`)
  fs.chmodSync(file, 0o755)
}
function snapshot() { return legacy.map((file) => { const s = fs.statSync(file); return { file: path.relative(root, file), sha256: hash(fs.readFileSync(file)), mtimeMs: s.mtimeMs, mode: s.mode } }) }
const before = snapshot()
fs.writeFileSync(path.join(root, 'fixture.json'), JSON.stringify({ root, projectA, projectB, program, version: expected.version }, null, 2) + '\n')
fs.writeFileSync(path.join(root, 'reports/provenance.json'), JSON.stringify({ recordedAt, ...expected, fixtureSha256: hash(fs.readFileSync(program)), isolation: 'unshare -Urnm, read-only built application, hidden real home, curated no-credentials environment, no network routes' }, null, 2) + '\n')
const env = {
  PATH: `${root}/bin:/usr/bin:/bin`, HOME: `${root}/home`, USER: 'deskcode-qa', LOGNAME: 'deskcode-qa', SHELL: '/bin/bash',
  LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'xterm-256color',
  XDG_CONFIG_HOME: `${root}/xdg-config`, XDG_CACHE_HOME: `${root}/xdg-cache`, XDG_DATA_HOME: `${root}/xdg-data`, XDG_RUNTIME_DIR: `${root}/xdg-runtime`,
  DESKCODE_USERDATA: `${root}/userData`, DC_CHAT_PREVIEW_ROOT: root, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true', TMPDIR: root
}
async function phase(name) {
  console.log(`Running ${name}: real Electron + PTY, timeout 140 seconds; ${root}`)
  const log = fs.createWriteStream(path.join(root, `reports/${name}.log`))
  const child = spawn('/usr/bin/xvfb-run', ['-a', '-s', '-screen 0 1600x1080x24 -nolisten tcp', '/usr/bin/unshare', '-Urnm', '/bin/bash', path.join(here, 'isolate.sh'), root, project, name], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { log.write(data); process.stdout.write(data) })
  const timer = setTimeout(() => { console.error(`${name} timed out`); try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 140_000)
  try { return await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', (code, signal) => resolve({ code, signal })) }) }
  finally { clearTimeout(timer); log.end() }
}
const phases = []
let error
try {
  phases.push({ phase: 'initial', ...await phase('initial') })
  if (fs.existsSync(path.join(root, 'reports/saved.json'))) phases.push({ phase: 'reopen', ...await phase('reopen') })
} catch (e) { error = e.stack || String(e) }
const tests = ['initial', 'reopen'].flatMap((name) => {
  const file = path.join(root, `reports/${name}-summary.json`)
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)).tests || [] : []
})
const unchanged = JSON.stringify(before) === JSON.stringify(snapshot())
tests.push({ name: '合成旧模型/账号文件字节、mtime、mode 保持原样', status: unchanged ? 'pass' : 'fail' })
// Child processes may outlive Electron if a shutdown regression exists. Check the
// exact deterministic PTY PIDs recorded in fixture audit logs, not renderer state.
const pids = new Set()
for (const directory of [projectA, projectB, ...tree(projectA).filter((file) => path.basename(file) === '.qa-dialogue.jsonl').map(path.dirname)]) {
  const file = path.join(directory, '.qa-dialogue.jsonl')
  if (fs.existsSync(file)) for (const row of fs.readFileSync(file, 'utf8').trim().split('\n')) { const item = JSON.parse(row); if (item.kind === 'start') pids.add(item.pid) }
}
await new Promise((resolve) => setTimeout(resolve, 350))
const live = [...pids].filter((pid) => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(program) } catch { return false } })
tests.push({ name: '退出 Electron 后真实本机对话 PTY 进程全部消失', status: live.length ? 'fail' : 'pass', pids: [...pids], live })
const failed = tests.filter((test) => test.status !== 'pass').length + (phases.length !== 2 || phases.some((item) => item.code !== 0) || error ? 1 : 0)
const screenshot = path.join(root, 'reports/chat-preview.png')
const summary = { version: expected.version, root, recordedAt, phases, passed: tests.filter((test) => test.status === 'pass').length, failed, tests, ...(error ? { error } : {}), screenshot: fs.existsSync(screenshot) ? path.join(delivery, 'chat-preview.png') : null, scopeNotes: ['此测试使用确定性本机交互程序，不验证真实第三方模型的安装、登录或对话质量。', 'Linux 原生 PTY/Electron 的主流程验收，不等同于 Windows/macOS 打包和原生兼容性验收。', 'DOCX/PDF/表格解析、路径穿越及文件安全边界由 extras 独立测试层覆盖；这里验收真实 Markdown 卡片与预览以及跨任务拒绝。'] }
for (const target of [path.join(root, 'reports/summary.json'), path.join(reports, 'summary.json'), path.join(delivery, 'chat-preview-summary.json')]) fs.writeFileSync(target, JSON.stringify(summary, null, 2) + '\n')
if (fs.existsSync(screenshot)) fs.copyFileSync(screenshot, path.join(delivery, 'chat-preview.png'))
console.log(`QA ${failed ? 'FAILED' : 'PASSED'}: ${summary.passed} pass / ${failed} fail; ${delivery}/chat-preview-summary.json`)
process.exitCode = failed ? 1 : 0
