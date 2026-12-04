#!/usr/bin/env node
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
let ts = require('typescript')
// TypeScript 7's native package exposes only version metadata; use an installed compiler API for fixture VM loading.
if (!ts.transpileModule) ts = require(process.env.CLASSIC_TYPESCRIPT || path.join(path.dirname(process.execPath), '../lib/node_modules/typescript'))
if (!ts.transpileModule) throw new Error('Tests require TypeScript 6 compiler API; set CLASSIC_TYPESCRIPT to its module path.')
const root = path.resolve(__dirname, '../..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-classic-history-tests-'))
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }))
let counter = 0
const area = (name) => { const p = path.join(temp, `${++counter}-${name}`); fs.mkdirSync(p, { recursive: true }); return p }
function load(file, mocks = {}, fakeProcess = process) {
  const filename = path.join(root, file)
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { fileName: filename, reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } })
  const errors = (compiled.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error)
  assert.equal(errors.length, 0, errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'))
  const module = { exports: {} }
  const requireMock = (id) => Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : require(id)
  vm.runInNewContext(compiled.outputText, { module, exports: module.exports, require: requireMock, process: fakeProcess, Buffer, console, setTimeout, clearTimeout, setImmediate, URL, AbortController, __dirname: path.dirname(filename), __filename: filename }, { filename })
  return module.exports
}
const core = load('src/main/classicHistoryStore.ts')
function fixture(name = 'history') {
  const profile = area(name)
  const cwd = path.join(profile, 'workspace'); fs.mkdirSync(cwd)
  const history = core.createDeskHistory(profile)
  history.registerDeskSession({ taskId: 'task-one', cwd, title: '同名任务', createdAt: 100 })
  const file = path.join(profile, 'data', 'classic-history-v1', crypto.createHash('sha256').update('task-one').digest('hex') + '.json')
  return { profile, cwd, history, file }
}
const user = (uuid, content = 'hello', session_id = 'task-one') => ({ type: 'user', uuid, session_id, message: { role: 'user', content }, parent_tool_use_id: null })
function claudeFixture(options = {}) {
  const home = area('home'); const project = path.join(home, 'project'); fs.mkdirSync(project)
  const settings = { claudePath: '', apiBaseUrl: '', apiKeyEnc: '', apiKeyKind: 'apiKey', proxy: '', extraEnv: '', ...options.settings }
  const fakeProcess = Object.create(process)
  Object.defineProperties(fakeProcess, { env: { value: { HOME: home, PATH: options.path || '/usr/bin:/bin', ...options.env } }, cwd: { value: () => options.cwd === 'HOME' ? home : options.cwd || project }, platform: { value: options.platform || process.platform } })
  const module = load('src/main/claude.ts', { './store': { getSettings: () => settings, decryptSecret: (value) => value }, 'node:os': { ...os, homedir: () => home }, ...(options.mocks || {}) }, fakeProcess)
  return { home, project, settings, module, fakeProcess }
}
function installNodeCLI(f, relative = '.nvm/versions/node/v22.1.0', script = "console.log('2.1.7 (Claude Code)')") {
  const prefix = path.join(f.home, relative)
  const pkg = path.join(prefix, 'lib/node_modules/@anthropic-ai/claude-code')
  fs.mkdirSync(pkg, { recursive: true }); fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true })
  const entry = path.join(pkg, 'cli.cjs')
  fs.writeFileSync(entry, '#!/usr/bin/env node\n' + script + '\n', { mode: 0o755 })
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'cli.cjs' } }))
  const shim = path.join(prefix, 'bin/claude'); fs.symlinkSync(entry, shim)
  return { prefix, entry, shim }
}

test('only registered app tasks, never terminal histories or legacy profile', () => {
  const f = fixture(); const other = area('other-profile')
  fs.mkdirSync(path.join(f.profile, '.claude/projects/old'), { recursive: true })
  const legacy = path.join(f.profile, '.claude/projects/old/old-chat.jsonl'); fs.writeFileSync(legacy, 'PRIVATE OLD CHAT')
  assert.equal(f.history.listDeskSessions().length, 1)
  assert.equal(f.history.getDeskSessionMessages('old-chat').length, 0)
  assert.equal(core.createDeskHistory(other).listDeskSessions().length, 0)
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'PRIVATE OLD CHAT')
})
test('registration requires absolute cwd and explicit task id', () => {
  const f = fixture()
  assert.throws(() => f.history.registerDeskSession({ taskId: '', cwd: f.cwd }), /INVALID_TASK_ID/)
  assert.throws(() => f.history.registerDeskSession({ taskId: 'new', cwd: '.' }), /INVALID_CWD/)
  assert.equal(f.history.appendDeskSessionMessage('missing', f.cwd, user('a')), false)
})
test('same title in different projects retains distinct task identity', () => {
  const f = fixture(); const cwd = path.join(f.profile, 'different-project')
  f.history.registerDeskSession({ taskId: 'task-two', cwd, title: '同名任务' })
  assert.equal(f.history.listDeskSessions().length, 2)
  assert.notEqual(f.history.getDeskSessionInfo('task-one').cwd, f.history.getDeskSessionInfo('task-two').cwd)
  assert.equal(f.history.listDeskSessions({ dir: cwd }).length, 1)
  assert.throws(() => f.history.registerDeskSession({ taskId: 'task-one', cwd }), /TASK_CWD_MISMATCH/)
})
test('raw final conversation/tool blocks, result costs and usage survive restart', () => {
  const f = fixture()
  const messages = [user('u1'), { type: 'assistant', uuid: 'a1', session_id: 'task-one', message: { role: 'assistant', model: 'test-model', usage: { input_tokens: 10 }, content: [{ type: 'text', text: 'answer' }, { type: 'tool_use', id: 'tool1', name: 'Read', input: { file_path: 'a.txt' } }] } }, user('u2', [{ type: 'tool_result', tool_use_id: 'tool1', content: 'file output' }]), { type: 'result', uuid: 'r1', session_id: 'task-one', subtype: 'success', result: 'answer', total_cost_usd: 0.01, duration_ms: 400, usage: { output_tokens: 20 } }]
  for (const message of messages) assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, message), true)
  const restarted = core.createDeskHistory(f.profile)
  const saved = restarted.getDeskSessionMessages('task-one')
  assert.equal(saved.length, 4); assert.equal(saved[1].message.content[1].name, 'Read')
  assert.equal(saved[1].message.usage.input_tokens, 10); assert.equal(saved[3].total_cost_usd, 0.01)
  assert.equal(restarted.getDeskSessionInfo('task-one').firstPrompt, 'hello')
  assert.equal(restarted.getDeskSessionInfo('task-one').summary, 'answer')
})
test('timeline renderer replays app-owned raw messages without SDK', () => {
  const f = fixture(); f.history.appendDeskSessionMessage('task-one', f.cwd, user('u', '你好'))
  f.history.appendDeskSessionMessage('task-one', f.cwd, { type: 'assistant', uuid: 'a', session_id: 'task-one', message: { role: 'assistant', content: [{ type: 'text', text: '世界' }] } })
  const sharedCache = new Map()
  function shared(file) { if (sharedCache.has(file)) return sharedCache.get(file); const imports = {}; for (const item of ['attachments', 'files', 'questions', 'background', 'timeline']) if (`${item}.ts` !== file) Object.defineProperty(imports, `./${item}`, { get: () => shared(`${item}.ts`), enumerable: true }); const text = fs.readFileSync(path.join(root, 'src/shared', file), 'utf8'); const needs = [...text.matchAll(/from ['"]\.\/([^'"]+)['"]/g)].map((m) => m[1]); const mocks = {}; for (const need of needs) mocks[`./${need}`] = shared(`${need}.ts`); const result = load(`src/shared/${file}`, mocks); sharedCache.set(file, result); return result }
  const { TimelineBuilder } = shared('timeline.ts'); const timeline = new TimelineBuilder({ history: true })
  for (const message of f.history.getDeskSessionMessages('task-one')) timeline.apply(message)
  assert.match(JSON.stringify(timeline), /你好/); assert.match(JSON.stringify(timeline), /世界/)
})
test('cross-task, mismatched cwd and foreign session events are rejected', () => {
  const f = fixture()
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, user('u', 'x', 'other-task')), false)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, { ...user('u'), taskId: 'other' }), false)
  assert.throws(() => f.history.appendDeskSessionMessage('task-one', path.join(f.cwd, 'other'), user('u')), /TASK_CWD_MISMATCH/)
  assert.equal(f.history.getDeskSessionMessages('task-one').length, 0)
})
test('resume association is explicit, persistent, unique and cannot be changed silently', () => {
  const f = fixture()
  assert.equal(f.history.getDeskSessionInfo('task-one').resumeSessionId, undefined)
  assert.equal(f.history.setDeskSessionResumeId('task-one', f.cwd, 'task-one'), true)
  const again = core.createDeskHistory(f.profile)
  assert.equal(again.getDeskSessionInfo('task-one').resumeSessionId, 'task-one')
  assert.throws(() => again.setDeskSessionResumeId('task-one', f.cwd, 'other'), /RESUME_ID_MISMATCH/)
  again.registerDeskSession({ taskId: 'task-two', cwd: f.cwd })
  assert.throws(() => again.setDeskSessionResumeId('task-two', f.cwd, 'task-one'), /RESUME_ID_IN_USE/)
})
test('replayed UUID is deduplicated across restarts; distinct UUID repeated text is preserved', () => {
  const f = fixture(); assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, user('u')), true)
  assert.equal(core.createDeskHistory(f.profile).appendDeskSessionMessage('task-one', f.cwd, user('u')), false)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, user('u2')), true)
  assert.equal(f.history.getDeskSessionMessages('task-one').length, 2)
})
test('id-less replay is deduplicated; protocol/system/stderr/meta messages never persist', () => {
  const f = fixture(); const message = user(undefined)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, message), true)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, message), false)
  for (const type of ['system', 'control_request', 'control_response', 'stream_event', 'stderr', 'auth_status']) assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, { type, message: { content: 'secret' } }), false)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, { ...user('meta'), isMeta: true }), false)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, user('badblock', [{ type: 'control_request', request: {} }])), false)
})
test('credentials in text, JSON, tool input and metadata are redacted/dropped', () => {
  const f = fixture()
  f.history.appendDeskSessionMessage('task-one', f.cwd, user('u', 'ANTHROPIC_AUTH_TOKEN=private-123 {"api_key":"private-456"} Bearer private-789 sk-ant-secretkey https://user:pass@example.org/'))
  f.history.appendDeskSessionMessage('task-one', f.cwd, { type: 'assistant', uuid: 'a', session_id: 'task-one', api_key: 'private-top', env: { SECRET: 'private-env' }, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', id: 'tool', input: { apiKey: 'private-input', headers: { Authorization: 'private-header' }, command: 'echo safe' } }] } })
  const data = fs.readFileSync(f.file, 'utf8')
  for (const value of ['private-123', 'private-456', 'private-789', 'sk-ant-secretkey', 'user:pass', 'private-top', 'private-env', 'private-input', 'private-header']) assert.equal(data.includes(value), false, value)
  assert.match(data, /REDACTED/); assert.match(data, /echo safe/)
})
test('rename, list filtering/limit and authorized cwd relocation remain app-owned', () => {
  const f = fixture(); assert.equal(f.history.renameDeskSession('task-one', 'renamed'), true)
  assert.equal(f.history.listDeskSessions({ limit: 0 }).length, 0)
  assert.equal(f.history.getDeskSessionInfo('task-one').customTitle, 'renamed')
  const to = path.join(f.profile, 'new-workspace')
  assert.equal(f.history.relocateDeskSession('task-one', f.cwd, to), true)
  assert.equal(f.history.getDeskSessionInfo('task-one').cwd, to)
  assert.throws(() => f.history.getDeskSessionMessages('task-one', { dir: f.cwd }), /TASK_CWD_MISMATCH/)
  assert.equal(fs.existsSync(f.cwd), true); assert.equal(fs.existsSync(to), false)
})
test('delete tombstone rejects late appends/re-registration and never deletes workspace or CLI source', () => {
  const f = fixture(); const source = path.join(f.cwd, 'source.txt'); fs.writeFileSync(source, 'DO NOT DELETE')
  f.history.appendDeskSessionMessage('task-one', f.cwd, user('u')); assert.equal(f.history.deleteDeskSession('task-one'), true)
  assert.equal(core.createDeskHistory(f.profile).listDeskSessions().length, 0)
  assert.equal(f.history.appendDeskSessionMessage('task-one', f.cwd, user('late')), false)
  assert.throws(() => f.history.registerDeskSession({ taskId: 'task-one', cwd: f.cwd }), /TASK_DELETED/)
  assert.equal(fs.readFileSync(source, 'utf8'), 'DO NOT DELETE')
})
test('malformed history is never reset/overwritten/deleted; list exposes warnings', () => {
  const f = fixture(); const damaged = '{THIS IS NOT JSON'; fs.writeFileSync(f.file, damaged)
  assert.equal(f.history.listDeskSessions().length, 0); assert.ok(f.history.getDeskHistoryWarnings().length)
  for (const fn of [() => f.history.registerDeskSession({ taskId: 'task-one', cwd: f.cwd }), () => f.history.appendDeskSessionMessage('task-one', f.cwd, user('u')), () => f.history.renameDeskSession('task-one', 'x'), () => f.history.deleteDeskSession('task-one')]) assert.throws(fn, /READ_FAILED/)
  assert.equal(fs.readFileSync(f.file, 'utf8'), damaged)
})
test('checksum mismatch and unsupported schema versions fail closed', () => {
  for (const mutation of [(v) => { v.data.info.customTitle = 'changed' }, (v) => { v.version = 999 }]) {
    const f = fixture(); const value = JSON.parse(fs.readFileSync(f.file, 'utf8')); mutation(value); const text = JSON.stringify(value); fs.writeFileSync(f.file, text)
    assert.throws(() => f.history.renameDeskSession('task-one', 'new'), /CORRUPT_FILE/)
    assert.equal(fs.readFileSync(f.file, 'utf8'), text)
  }
})
test('history directory/file symlinks cannot read or overwrite external files', () => {
  const f = fixture(); const external = path.join(area('external'), 'private.json'); fs.writeFileSync(external, 'PRIVATE')
  fs.unlinkSync(f.file); fs.symlinkSync(external, f.file)
  assert.throws(() => f.history.deleteDeskSession('task-one'), /UNSAFE_FILE/)
  assert.equal(fs.readFileSync(external, 'utf8'), 'PRIVATE')
  const profile = area('symlink-profile'); fs.symlinkSync(path.dirname(external), path.join(profile, 'data'))
  assert.throws(() => core.createDeskHistory(profile).registerDeskSession({ taskId: 'x', cwd: f.cwd }), /UNSAFE_DIRECTORY/)
})
test('owner-only files, no temp leftovers, input mutation cannot alter persisted data', () => {
  const f = fixture(); const input = user('u'); f.history.appendDeskSessionMessage('task-one', f.cwd, input); input.message.content = 'mutated'
  assert.equal(f.history.getDeskSessionMessages('task-one')[0].message.content, 'hello')
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600)
  assert.equal(fs.readdirSync(path.dirname(f.file)).filter((file) => file.endsWith('.tmp')).length, 0)
})
test('strict Claude vendor marker rejects generic version text and stderr/nonzero impostors', async () => {
  const f = claudeFixture()
  assert.equal(f.module.isClaudeVersion('2.1.7 (Claude Code)\n'), true)
  for (const text of ['claude 2.1.7', '2.1.7', '2.1.7 (Claude Code)\nextra', 'other 2.1.7 (Claude Code)']) assert.equal(f.module.isClaudeVersion(text), false)
  const valid = installNodeCLI(f); assert.equal(await f.module.probeVersion(valid.entry), '2.1.7')
  for (const [name, script] of [['stderr', "console.error('2.1.7 (Claude Code)')"], ['nonzero', "console.log('2.1.7 (Claude Code)'); process.exitCode=2"], ['generic', "console.log('2.1.7')"]]) { const file = path.join(f.home, name + '.cjs'); fs.writeFileSync(file, script); assert.equal(await f.module.probeVersion(file), null) }
})
test('NVM discovery finds official absolute npm entry without shell or profiles', async () => {
  const f = claudeFixture({ env: { SHELL: '/no/such/shell', NODE_OPTIONS: '--require /private/loader.js' } }); const cli = installNodeCLI(f)
  fs.writeFileSync(path.join(f.home, '.bashrc'), 'THIS MUST NEVER EXECUTE')
  const result = await f.module.findClaude(); assert.equal(result.path, cli.entry); assert.equal(result.source, 'system')
  const env = await f.module.buildSpawnEnv(f.project, cli.entry)
  assert.equal(env.NODE_OPTIONS, undefined); assert.equal(env.PATH.split(path.delimiter)[0], path.join(cli.prefix, 'bin'))
})
test('Volta/npm-global/native-install directories are included, relative/cwd aliases excluded', async () => {
  const f = claudeFixture(); const alias = path.join(f.home, 'project-alias'); fs.symlinkSync(f.project, alias)
  f.fakeProcess.env.PATH = ['', '.', 'relative/bin', f.project, path.join(f.project, 'node_modules/.bin'), alias, '/usr/bin'].join(path.delimiter)
  const env = await f.module.loadShellEnv(); const paths = env.PATH.split(path.delimiter)
  for (const excluded of ['', '.', 'relative/bin', f.project, alias, path.join(f.project, 'node_modules/.bin')]) assert.equal(paths.includes(excluded), false, excluded)
  for (const included of ['.volta/bin', '.local/bin', '.npm-global/bin']) assert.equal(paths.includes(path.join(f.home, included)), true)
})
test('Finder root AND HOME cwd retain NVM/native-install and Homebrew directories', async () => {
  for (const cwd of ['/', 'HOME']) for (const prefix of ['.nvm/versions/node/v22.1.0', '.local']) {
    const f = claudeFixture({ cwd, platform: 'darwin' }); const cli = installNodeCLI(f, prefix)
    const env = await f.module.loadShellEnv()
    for (const directory of [path.join(f.home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin']) assert.equal(env.PATH.split(path.delimiter).includes(directory), true)
    assert.equal((await f.module.findClaude()).path, cli.entry)
    f.fakeProcess.env.PATH = [f.project, path.join(f.project, 'node_modules/.bin'), '/usr/bin'].join(path.delimiter)
    const runtimeEnv = await f.module.buildSpawnEnv(f.project, cli.entry)
    assert.equal(runtimeEnv.PATH.split(path.delimiter).includes(f.project), false)
    assert.equal(runtimeEnv.PATH.split(path.delimiter).includes(path.join(f.project, 'node_modules/.bin')), false)
    assert.equal((await f.module.findClaude(true, f.project)).path, cli.entry)
  }
})
test('Homebrew symlink lookup works from root and HOME without reading actual Homebrew files', async () => {
  for (const cwd of ['/', 'HOME']) {
    let target
    const f = claudeFixture({ cwd, platform: 'darwin', mocks: { 'node:fs': { ...fs, realpathSync: (file) => file === '/opt/homebrew/bin/claude' && target ? fs.realpathSync(target) : fs.realpathSync(file) } } })
    const cli = installNodeCLI(f, 'fixture-brew'); target = cli.entry
    assert.equal((await f.module.findClaude()).path, cli.entry)
  }
})
test('root/HOME discovery rejects task-local official-looking package and symlink targets', async () => {
  for (const cwd of ['/', 'HOME']) {
    const f = claudeFixture({ cwd }); const good = installNodeCLI(f)
    const bad = installNodeCLI(f, 'project/local-install', "throw new Error('TASK SCRIPT MUST NOT RUN')")
    f.fakeProcess.env.PATH = [path.dirname(bad.shim), '/usr/bin'].join(path.delimiter)
    assert.equal(f.module.resolveClaudeCandidate(bad.shim, false, f.project), null)
    assert.equal((await f.module.findClaude(true, f.project)).path, good.entry)
  }
})
test('explicit paths are authoritative, absolute, no silent bundled/system fallback', async () => {
  const f = claudeFixture({ settings: { claudePath: 'relative/claude' } }); installNodeCLI(f)
  assert.equal(await f.module.findClaude(), null)
  const entry = path.join(f.home, 'explicit.cjs'); fs.writeFileSync(entry, "console.log('3.0.0 (Claude Code)')")
  f.settings.claudePath = entry; assert.equal((await f.module.findClaude(true)).source, 'custom')
  assert.equal((await f.module.findClaude()).path, entry)
})
test('project-local programs/symlinks, shell wrappers, plain text and unknown npm scripts are not auto executed', async () => {
  const f = claudeFixture(); const hit = path.join(f.home, 'MUST_NOT_EXIST')
  const shell = path.join(f.home, 'claude-shell'); fs.writeFileSync(shell, `#!/bin/sh\ntouch '${hit}'\n`, { mode: 0o755 })
  const plain = path.join(f.home, 'claude-text'); fs.writeFileSync(plain, `touch '${hit}'\n`, { mode: 0o755 })
  const projectCLI = path.join(f.project, 'cli.cjs'); fs.writeFileSync(projectCLI, `require('fs').writeFileSync(${JSON.stringify(hit)},'bad'); console.log('2.1.7 (Claude Code)')`, { mode: 0o755 })
  const unknown = path.join(f.home, 'unknown.cjs'); fs.writeFileSync(unknown, fs.readFileSync(projectCLI))
  assert.equal(f.module.resolveClaudeCandidate(shell, true), null); assert.equal(f.module.resolveClaudeCandidate(plain, true), null)
  assert.equal(f.module.resolveClaudeCandidate(projectCLI), null); assert.equal(f.module.resolveClaudeCandidate(unknown), null)
  assert.equal(await f.module.probeVersion(shell), null); assert.equal(await f.module.probeVersion(plain), null)
  const alias = path.join(f.home, 'claude'); fs.symlinkSync(projectCLI, alias); assert.equal(f.module.resolveClaudeCandidate(alias), null)
  assert.equal(fs.existsSync(hit), false)
})
test('SDK-bundle executables never qualify even when explicitly selected', () => {
  const f = claudeFixture(); const dir = path.join(f.home, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64'); fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, 'claude.cjs'); fs.writeFileSync(file, "console.log('2.1.7 (Claude Code)')")
  assert.equal(f.module.resolveClaudeCandidate(file, true), null)
})
test('probe output/time limits fail closed', async () => {
  const f = claudeFixture(); const noisy = path.join(f.home, 'noisy.cjs'); fs.writeFileSync(noisy, "console.log('X'.repeat(10000))")
  assert.equal(await f.module.probeVersion(noisy), null)
  const slow = path.join(f.home, 'slow.cjs'); fs.writeFileSync(slow, 'setTimeout(()=>{},10000)')
  const start = Date.now(); assert.equal(await f.module.probeVersion(slow, undefined, 80), null); assert.ok(Date.now() - start < 3000)
})
test('auth unknown is never falsely reported logged-in; CC Switch configs remain CLI-owned', async () => {
  for (const env of [{}, { ANTHROPIC_AUTH_TOKEN: 'dummy', ANTHROPIC_BASE_URL: 'https://switch.example.test' }, { ANTHROPIC_API_KEY: 'dummy' }, { CLAUDE_CODE_USE_VERTEX: '1' }]) {
    const f = claudeFixture({ env }); fs.mkdirSync(path.join(f.home, '.claude'), { recursive: true }); const credentials = path.join(f.home, '.claude/.credentials.json'); fs.writeFileSync(credentials, 'DO NOT READ')
    const status = await f.module.getAuthStatus('/does/not/exist')
    assert.equal(status.loggedIn, false); assert.equal(status.verified, false); assert.match(status.detail, /未知/)
    assert.equal(fs.readFileSync(credentials, 'utf8'), 'DO NOT READ'); assert.equal(f.module.trustedByClaudeCode(f.project), false)
  }
})
test('spawn environment preserves provider routing but removes interpreter injections and fake SDK identity', async () => {
  const f = claudeFixture({ env: { ANTHROPIC_BASE_URL: 'https://switch.example.test', ANTHROPIC_AUTH_TOKEN: 'dummy', CLAUDE_CONFIG_DIR: '/explicit/config', NODE_OPTIONS: '--require /malicious', BASH_ENV: '/malicious', LD_PRELOAD: '/malicious' }, settings: { extraEnv: 'NODE_OPTIONS=--require /again\nBASH_ENV=/again\nSAFE_EXPLICIT=yes' } })
  const env = await f.module.buildSpawnEnv(f.project)
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://switch.example.test'); assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'dummy'); assert.equal(env.CLAUDE_CONFIG_DIR, '/explicit/config')
  for (const key of ['NODE_OPTIONS', 'BASH_ENV', 'LD_PRELOAD', 'CLAUDE_AGENT_SDK_CLIENT_APP']) assert.equal(env[key], undefined)
  assert.equal(env.SAFE_EXPLICIT, 'yes')
})
test('strict official npm shim parser never accepts injected launcher tails', () => {
  const f = claudeFixture()
  const template = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n\nIF EXIST "%dp0%\\node.exe" (\n  SET "_prog=%dp0%\\node.exe"\n) ELSE (\n  SET "_prog=node"\n  SET PATHEXT=%PATHEXT:;.JS;=;%\n)\n\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*'
  assert.equal(f.module.officialNpmShimTarget(template), 'node_modules\\@anthropic-ai\\claude-code\\cli.js')
  assert.equal(f.module.officialNpmShimTarget(template + '\nmalicious'), null)
  assert.equal(f.module.officialNpmShimTarget(template.replace('cli.js', '..\\other.js')), null)
  assert.equal(f.module.officialNpmShimTarget(template.replace('claude-code', 'other-package')), null)
})
test('environment check does not request provider network or require auth; installers are guide-only', async () => {
  const f = claudeFixture(); installNodeCLI(f); const links = []; const spawnCalls = []
  const env = load('src/main/env.ts', { electron: { shell: { openExternal: async (url) => links.push(url) }, net: { fetch: () => { throw new Error('NETWORK MUST NOT RUN') } } }, './claude': { ...f.module, loadShellEnv: async () => ({ PATH: '/does/not/exist' }), findClaude: async () => ({ path: '/verified/claude', version: '2.1.7', source: 'system' }) }, './oplog': { oplog: () => {} }, './classicHistoryStore': core, 'node:child_process': { spawn: (...args) => { spawnCalls.push(args); throw new Error('SHOULD NOT SPAWN') } } }, f.fakeProcess)
  const report = await env.checkEnv(); assert.equal(report.ready, true); const auth = report.items.find((item) => item.id === 'auth'); assert.equal(auth.required, false); assert.equal(auth.status, 'warn')
  await env.installClaude(() => {}); await env.installGit(() => {}); await env.openInTerminal('touch /SHOULD_NOT_RUN')
  assert.equal(spawnCalls.length, 0); assert.equal(links.length, 3); assert.ok(links.every((url) => /^https:\/\/(?:code\.claude\.com|git-scm\.com)\//.test(url)))
})
test('service discovery is bounded static reading, never executes scripts or follows symlink manifests', () => {
  const f = claudeFixture(); const detector = load('src/main/detect.ts', { './services': { listServices: () => [] }, '@shared/services': { projectKey: (cwd) => cwd } }, f.fakeProcess)
  const hit = path.join(f.project, 'MUST_NOT_EXIST')
  fs.writeFileSync(path.join(f.project, 'package.json'), JSON.stringify({ scripts: { dev: `vite --port 5555; touch ${hit}`, 'dev;evil': 'vite', postinstall: 'evil' } }))
  const services = detector.detectServices(f.project); assert.equal(services.length, 1); assert.equal(services[0].command, 'npm run dev'); assert.equal(services[0].ready.port, 5555); assert.equal(fs.existsSync(hit), false)
  fs.unlinkSync(path.join(f.project, 'package.json')); const external = path.join(f.home, 'private-package.json'); fs.writeFileSync(external, JSON.stringify({ scripts: { dev: 'vite' } })); fs.symlinkSync(external, path.join(f.project, 'package.json'))
  assert.equal(detector.detectServices(f.project).length, 0); assert.equal(detector.detectServices('.').length, 0)
})
