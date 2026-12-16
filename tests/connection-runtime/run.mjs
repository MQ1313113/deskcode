#!/usr/bin/env node
// Production engine.ts / claude.ts run in vm after TypeScript transpilation only.
// No Electron, bundler, real CLI, real login shell, sockets or provider requests.
// Fixtures and fake credentials live in mkdtemp; no production files are patched.
// Run: node tests/connection-runtime/run.mjs [--check]
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(join(repo, 'package.json'))
const args = process.argv.slice(2)
assert.ok(args.every((arg) => arg === '--check'), 'Only --check is supported')

// TypeScript 7's package root only exposes its version. Use an installed classic
// compiler API, never invoke tsc/npx or download/install a compiler for this test.
function compiler() {
  const candidates = ['typescript', process.env.DESKCODE_TEST_TYPESCRIPT,
    resolve(dirname(process.execPath), '../lib/node_modules/typescript')].filter(Boolean)
  for (const candidate of candidates) {
    try {
      const ts = requireRepo(candidate)
      if (typeof ts.transpileModule === 'function') return ts
    } catch { /* Try the next already-installed compiler API. */ }
  }
  throw new Error('transpileModule unavailable. Point DESKCODE_TEST_TYPESCRIPT at an installed TypeScript compiler API; no install or CLI is performed.')
}
const ts = compiler()
const compiled = new Map()
function transpile(filename, probe = '') {
  const key = filename + probe
  if (!compiled.has(key)) {
    const result = ts.transpileModule(fs.readFileSync(filename, 'utf8') + probe, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        sourceMap: false,
        inlineSourceMap: false
      },
      reportDiagnostics: true
    })
    const errors = (result.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error)
    assert.equal(errors.length, 0, errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'))
    compiled.set(key, result.outputText)
  }
  return compiled.get(key)
}
const engineProbe = '\nexport const __connectionRuntimeProbe = { runtimes };\n'
for (const name of ['engine', 'claude', 'models', 'connection-config']) transpile(join(repo, `src/main/${name}.ts`), name === 'engine' ? engineProbe : '')
if (args.includes('--check')) {
  console.log(`CHECK: engine.ts, claude.ts, models.ts and connection-config.ts transpile with TypeScript ${ts.version}; no behavior claim.`)
  process.exit(0)
}

const root = fs.mkdtempSync(join(process.env.TMPDIR || '/tmp', 'deskcode-connection-runtime-'))
const fixtures = new Set()
const plain = (value) => JSON.parse(JSON.stringify(value))
async function flush() { for (let i = 0; i < 35; i++) await Promise.resolve() }
async function until(predicate, label) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await flush() }
  assert.fail(`Did not observe ${label} (microtask-only SDK; no wall-clock polling)`)
}

class OutputQueue {
  buffer = []
  waiters = []
  ended = false
  push(value) {
    if (this.ended) throw new Error('Output already ended')
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value, done: false })
    else this.buffer.push(value)
  }
  end() {
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter({ done: true })
  }
  [Symbol.asyncIterator]() {
    return { next: () => {
      if (this.buffer.length) return Promise.resolve({ value: this.buffer.shift(), done: false })
      if (this.ended) return Promise.resolve({ done: true })
      return new Promise((resolveNext) => this.waiters.push(resolveNext))
    } }
  }
}

let fixtureSerial = 0
function harness() {
  const dir = join(root, `fixture-${++fixtureSerial}`)
  const home = join(dir, 'home')
  const config = join(home, '.claude')
  const cwd = join(dir, 'project')
  const cli = join(dir, 'bin', 'claude-fictional')
  for (const p of [home, config, cwd, dirname(cli), join(dir, 'data')]) fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(cli, 'NOT AN EXECUTABLE; VM location fixture only\n')
  let mtimeSerial = 0
  function json(path, data) {
    assert.ok(path === dir || path.startsWith(dir + '/'), 'Fixture writes cannot escape the temporary directory')
    fs.mkdirSync(dirname(path), { recursive: true })
    fs.writeFileSync(path, JSON.stringify(data) + '\n')
    // Explicit mtime changes make modelContext.fp regressions independent of FS resolution.
    const stamp = new Date(1_800_000_000_000 + ++mtimeSerial * 2000)
    fs.utimesSync(path, stamp, stamp)
  }
  json(join(config, 'settings.json'), {})
  json(join(config, '.credentials.json'), { claudeAiOauth: { accessToken: 'fictional-oauth-never-valid', refreshToken: 'fictional-refresh', expiresAt: 4_000_000_000_000 } })
  json(join(home, '.claude.json'), { oauthAccount: { emailAddress: 'fixture@example.invalid' }, projects: { [cwd]: { hasTrustDialogAccepted: true } } })

  const calls = { shell: [], forbidden: [], reads: [], deniedReads: [], build: [], resolve: [], capture: [], locations: 0, bgEnd: [] }
  const events = [], logs = [], notices = [], queries = [], sessions = new Map(), metas = new Map(), backgrounds = new Map(), serviceContexts = []
  const timers = new Map()
  let timerSerial = 0
  const fakeTimer = (fn, ms) => { const id = ++timerSerial; timers.set(id, { fn, ms }); return id }
  const forbidden = (name) => (...values) => { calls.forbidden.push({ name, values }); throw new Error(`Forbidden external operation: ${name}`) }
  const shell = {
    HOME: home, USERPROFILE: home, PATH: join(dir, 'bin'), SHELL: '/fictional/login-shell',
    CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: 'fictional-terminal-key-a',
    ANTHROPIC_BASE_URL: 'https://terminal-a.example.invalid'
  }
  const processMock = {
    platform: 'linux', arch: 'x64', env: { HOME: home, USERPROFILE: home, SHELL: '/fictional/login-shell', PATH: join(dir, 'bin') },
    execPath: join(dir, 'not-node'), resourcesPath: join(dir, 'resources'),
    cwd: () => dir, kill: forbidden('process.kill')
  }
  const inside = (path) => {
    if (typeof path !== 'string' || !isAbsolute(path)) return false
    const rel = relative(dir, resolve(path))
    return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel))
  }
  const safeFs = {
    existsSync: (path) => inside(path) && fs.existsSync(path),
    readFileSync: (path, ...options) => {
      if (!inside(path)) { calls.deniedReads.push(String(path)); const error = new Error('ENOENT: outside fixture'); error.code = 'ENOENT'; throw error }
      calls.reads.push(path)
      return fs.readFileSync(path, ...options)
    },
    statSync: (path) => { if (!inside(path)) { const error = new Error('ENOENT: outside fixture'); error.code = 'ENOENT'; throw error }; return fs.statSync(path) },
    mkdirSync: (path, options) => { assert.ok(inside(path)); return fs.mkdirSync(path, options) },
    writeFileSync: (path, ...options) => { assert.ok(inside(path)); return fs.writeFileSync(path, ...options) }
  }
  const childProcess = {
    execFile: (command, argv, options, callback) => {
      // Only fake login-shell env capture is supported. auth status, --version,
      // apiKeyHelper, security/keychain, curl, etc. are never executed or emulated.
      if (command !== '/fictional/login-shell' || argv?.[0] !== '-ilc' || !argv?.[1]?.includes('__DESKCODE_ENV_BEGIN__') || !argv[1].endsWith('; env')) return forbidden('execFile')(command, argv)
      calls.shell.push({ command, argv: [...argv] })
      queueMicrotask(() => callback(null, '__DESKCODE_ENV_BEGIN__\n' + Object.entries(shell).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', ''))
    },
    spawn: forbidden('spawn'), spawnSync: forbidden('spawnSync'), exec: forbidden('exec'), execSync: forbidden('execSync'), execFileSync: forbidden('execFileSync')
  }
  let settings = {
    connectionMode: 'follow', defaultPermissionMode: 'default', defaultModel: '',
    claudePath: cli, apiBaseUrl: '', apiKeyEnc: '', apiKeyKind: 'apiKey', extraEnv: '', proxy: ''
  }
  const store = {
    getSettings: () => ({ ...settings }),
    decryptSecret: (value) => value ? `fictional-decrypted-${value}` : '',
    dataDir: () => join(dir, 'data'),
    getTaskMeta: (id) => metas.get(id),
    allTaskMeta: () => Object.fromEntries(metas),
    upsertTaskMeta: (id, patch) => {
      const value = { id, title: '新任务', cwd, source: 'desk', permissionMode: 'default', model: '', pinned: false, archived: false, unread: false, createdAt: 1, updatedAt: 1, ...metas.get(id), ...patch }
      metas.set(id, value)
      return value
    },
    commitTaskSession: (value) => { metas.set(value.id, value); return true },
    isTrustedByApp: (path) => inside(path), myProjects: () => [], projectCreatedAt: () => 0,
    projectNames: () => ({}), projectPrefs: () => ({ dir: 'shared', memory: 'project' }),
    touchProject: () => {}, trustPath: () => {}, addOutputs: () => {}, deleteTaskMeta: (id) => metas.delete(id)
  }
  const sdk = {
    query: ({ prompt, options }) => {
      const output = new OutputQueue()
      const record = {
        options, inputs: [], closeCalls: 0, interruptCalls: 0, permissionModes: [], inputEnded: false,
        emit: (message) => output.push(message), end: () => output.end()
      }
      const sid = options.resume || options.sessionId
      if (sid) sessions.set(sid, { sessionId: sid, cwd: options.cwd, createdAt: 1 })
      queries.push(record)
      // Real InputQueue is consumed without any model/CLI/network activity.
      record.pump = (async () => { for await (const message of prompt) record.inputs.push(plain(message)); record.inputEnded = true })()
      const query = {
        [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
        // close intentionally does not end output immediately: emulate a late
        // old consume() exit AFTER the replacement is already registered.
        close: () => { record.closeCalls++ },
        interrupt: async () => { record.interruptCalls++ },
        supportedCommands: async () => [], supportedModels: async () => [],
        getContextUsage: async () => null,
        setPermissionMode: async (mode) => { record.permissionModes.push(mode); return { mode } },
        stopTask: async () => {}
      }
      record.query = query
      return query
    },
    tool: (name, description, schema, handler, options) => ({ name, description, schema, handler, options }),
    createSdkMcpServer: (options) => options,
    getSessionInfo: async (id) => sessions.get(id),
    listSessions: async () => [...sessions.values()]
  }
  const mocks = {
    './store': store,
    './oplog': { oplog: (...values) => logs.push(values), summarizeToolInput: (_name, value) => JSON.stringify(value || {}) },
    './notify': { closeStale: () => [], notify: (value) => { notices.push(value); return `notice-${notices.length}` }, resolveForTask: () => {} },
    './sessions': {
      sessionOf: (id, meta) => meta?.activeSessionId || id, sessionOwners: () => new Map(),
      getParts: (id, meta) => meta?.sessions || [{ id: meta?.activeSessionId || id, kind: 'original', at: 1 }],
      summarizeContext: () => null, readConversation: async () => []
    },
    './taskdir': {
      carryProjectMemory: () => 0, clearMemory: () => 0, copyMemory: () => 0,
      createTaskDir: forbidden('createTaskDir (all tests request shared folders)'), listMemory: () => [],
      memoryZoneOf: () => null, projectMemoryDir: () => join(dir, 'memory'),
      taskMemoryDir: (id) => join(dir, 'memory', id), readMemoryFile: () => '', samePlace: (a, b) => a === b
    },
    './files': { isExistingFile: (path) => safeFs.existsSync(path) && safeFs.statSync(path).isFile(), scanChangedFiles: async () => [] },
    './services': {
      bgEndForTask: (id) => calls.bgEnd.push(id),
      bgRunningFor: (id) => [...backgrounds.values()].filter((value) => value.taskId === id && value.status === 'running').length,
      bgUpsert: (value) => backgrounds.set(value.id, { ...backgrounds.get(value.id), ...value }), setBgStopper: () => {}
    },
    './serviceTools': { SERVICE_PROMPT: '', SERVICE_READONLY: [], buildServiceTools: (_sdk, context) => { serviceContexts.push(context); return [] } },
    './folders': { mapMoved: (path) => path, movesOf: () => [], onFolderMoved: () => {}, replacePrefix: () => null, setTaskDirs: () => {}, syncFolders: () => {} }
  }
  const cache = new Map()
  let claudeFacade, modelsFacade
  function load(filename, probe = '') {
    if (cache.has(filename)) return cache.get(filename).exports
    const module = { exports: {} }
    cache.set(filename, module)
    const localRequire = (id) => {
      if (id === 'node:fs') return safeFs
      if (id === 'node:child_process') return childProcess
      if (id === 'node:os') return { homedir: () => home, tmpdir: () => dir }
      if (id === 'node:path' || id === 'node:crypto') return requireRepo(id)
      if (id === 'zod') return requireRepo(id)
      if (id === '@anthropic-ai/claude-agent-sdk') return sdk
      if (id === './claude' && claudeFacade) return claudeFacade
      if (id === './models' && modelsFacade) return modelsFacade
      if (Object.hasOwn(mocks, id)) return mocks[id]
      if (id.startsWith('@shared/')) return load(join(repo, 'src/shared', id.slice('@shared/'.length) + '.ts'))
      if (id === './connection-config') return load(join(repo, 'src/main/connection-config.ts'))
      if (filename.startsWith(join(repo, 'src/shared') + '/') && id.startsWith('.')) return load(resolve(dirname(filename), id + '.ts'))
      if (id === './engine') return { loadSdk: async () => sdk }
      throw new Error(`Unmocked require denied: ${id} from ${filename}`)
    }
    const context = vm.createContext({
      module, exports: module.exports, require: localRequire, __filename: filename, __dirname: dirname(filename),
      console: { log() {}, warn() {}, error() {} }, Buffer, TextDecoder, TextEncoder,
      URL, URLSearchParams, AbortController, AbortSignal, structuredClone, queueMicrotask,
      process: processMock, setTimeout: fakeTimer, clearTimeout: (id) => timers.delete(id),
      setInterval: forbidden('setInterval'), clearInterval: (id) => timers.delete(id), fetch: forbidden('fetch')
    })
    vm.runInContext(transpile(filename, probe), context, { filename, timeout: 5000 })
    return module.exports
  }
  const claude = load(join(repo, 'src/main/claude.ts'))
  const location = { path: cli, version: '99.0.0', source: 'custom' }
  claudeFacade = {
    ...claude,
    findClaude: async () => { calls.locations++; return { ...location } },
    resolveClaudeConnection: async (...values) => { calls.resolve.push(values); return claude.resolveClaudeConnection(...values) },
    buildSpawnEnv: async (...values) => { calls.build.push(values); return claude.buildSpawnEnv(...values) }
  }
  const models = load(join(repo, 'src/main/models.ts'))
  modelsFacade = {
    ...models,
    captureModelContext: (...values) => {
      const value = models.captureModelContext(...values)
      calls.capture.push({ cwd: values[0], env: { ...values[1] }, location: { ...values[2] }, context: { ...value } })
      return value
    }
  }
  const engine = load(join(repo, 'src/main/engine.ts'), engineProbe)
  engine.setEmitter((channel, payload) => events.push({ channel, payload }))
  const h = {
    dir, home, config, cwd, cli, calls, events, logs, notices, queries, metas, backgrounds, serviceContexts, timers,
    shell, location, engine, claude, models, json,
    settings: (patch) => { settings = { ...settings, ...patch } },
    runtime: (id = 'task-connection') => engine.__connectionRuntimeProbe.runtimes.get(id),
    create: async (overrides = {}) => {
      const result = await engine.createTask({ id: 'task-connection', cwd, text: 'FIRST_INPUT', images: [], permissionMode: 'default', model: '', setup: { dir: 'shared', memory: 'project' }, ...overrides })
      await flush()
      return result.task
    },
    send: async (text = 'NEXT_INPUT', id = 'task-connection', images = [], files) => { await engine.sendMessage(id, text, images, files); await flush() },
    done: async (index = queries.length - 1) => { queries[index].emit({ type: 'result', subtype: 'success', result: 'fixture complete', duration_ms: 1, total_cost_usd: 0 }); await flush() },
    dispose: async () => {
      engine.shutdownAll()
      for (const query of queries) query.end()
      await flush()
      await Promise.all(queries.map((query) => query.pump))
      assert.deepEqual(calls.forbidden, [], 'No CLI, helper, network, signal, interval or unexpected external operation is allowed')
      fixtures.delete(h)
    }
  }
  fixtures.add(h)
  return h
}

let passed = 0, failed = 0
async function test(name, action) {
  const h = harness()
  try {
    await action(h)
    await h.dispose()
    passed++
    console.log(`PASS ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL ${name}\n${error.stack || error}`)
    try { await h.dispose() } catch (cleanup) { console.error(`  cleanup: ${cleanup.message}`) }
  }
}
function keyChange(h) {
  h.settings({ connectionMode: 'custom', apiBaseUrl: 'https://custom.example.invalid', apiKeyEnc: 'new-client-key' })
}
function activeUntouched(h, old, oldCount) {
  assert.equal(h.queries.length, 1, 'Refusal must not create a replacement SDK query')
  assert.equal(h.runtime(), old, 'Refusal must leave the current runtime registered')
  assert.equal(h.queries[0].closeCalls, 0, 'Refusal must not close the active SDK query')
  assert.equal(old.abort.signal.aborted, false, 'Refusal must not abort active work')
  assert.equal(h.queries[0].inputs.length, oldCount, 'Refused message must not enter InputQueue')
}
async function refused(h, text = 'MUST_NOT_BE_ENQUEUED') {
  const old = h.runtime(), oldCount = h.queries[0].inputs.length
  const sends = h.logs.filter((row) => row[1] === 'message.send').length
  await assert.rejects(h.send(text), (error) => {
    assert.match(String(error.message), /配置已变更/, 'Expose a controlled, actionable configuration-change error')
    assert.doesNotMatch(String(error.message), /fictional-|https?:\/\//, 'Do not disclose credentials or endpoints')
    return true
  })
  await flush()
  activeUntouched(h, old, oldCount)
  assert.equal(h.logs.filter((row) => row[1] === 'message.send').length, sends, 'Refusal cannot log a successful send')
  return old
}
function resumed(h, sessionId = 'task-connection', text = 'NEXT_INPUT') {
  assert.equal(h.queries.length, 2)
  const [old, next] = h.queries
  assert.equal(old.closeCalls, 1)
  assert.equal(old.options.abortController.signal.aborted, true)
  assert.equal(next.options.resume, sessionId, 'Configuration refresh must resume the same session, not fork or replay')
  assert.equal(next.options.sessionId, undefined)
  assert.deepEqual(next.permissionModes, ['default'], 'Resume must retain existing permission verification')
  assert.equal(next.inputs.length, 1, 'Only the explicitly retried/new message is sent')
  assert.equal(next.inputs[0].message.content, text)
}

try {
  await test('follow ignores stale client gateway/key/extraEnv while retaining proxy', async (h) => {
    h.settings({ connectionMode: 'follow', apiBaseUrl: 'https://stale.example.invalid', apiKeyEnc: 'stale-client-key', extraEnv: 'ANTHROPIC_API_KEY=stale-extra-key\nANTHROPIC_AUTH_TOKEN=stale-extra-token\nCLIENT_ONLY=stale\nCLAUDE_CODE_USE_BEDROCK=1', proxy: 'http://fictional-proxy.invalid:9999' })
    const env = await h.claude.buildSpawnEnv(true)
    assert.equal(env.ANTHROPIC_BASE_URL, h.shell.ANTHROPIC_BASE_URL)
    assert.equal(env.ANTHROPIC_API_KEY, h.shell.ANTHROPIC_API_KEY)
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined)
    assert.equal(env.CLIENT_ONLY, undefined)
    assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined)
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) assert.equal(env[key], 'http://fictional-proxy.invalid:9999')
  })
  await test('custom applies client gateway, decrypted key and extra env', async (h) => {
    h.settings({ connectionMode: 'custom', apiBaseUrl: 'https://custom.example.invalid', apiKeyEnc: 'client-key', extraEnv: 'CLIENT_ONLY=custom\n# ignored comment\nNOT-AN-ENV=ignored' })
    const env = await h.claude.buildSpawnEnv(true)
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://custom.example.invalid')
    assert.equal(env.ANTHROPIC_API_KEY, 'fictional-decrypted-client-key')
    assert.equal(env.CLIENT_ONLY, 'custom')
    assert.equal(env['NOT-AN-ENV'], undefined)
    h.settings({ apiKeyKind: 'authToken', apiKeyEnc: 'client-token' })
    assert.equal((await h.claude.buildSpawnEnv(true)).ANTHROPIC_AUTH_TOKEN, 'fictional-decrypted-client-token')
  })
  await test('buildSpawnEnv(true) refreshes fake login-shell credentials', async (h) => {
    const first = await h.claude.buildSpawnEnv(false)
    h.shell.ANTHROPIC_API_KEY = 'fictional-terminal-key-b'
    const before = h.calls.shell.length
    const second = await h.claude.buildSpawnEnv(true)
    assert.notEqual(first.ANTHROPIC_API_KEY, second.ANTHROPIC_API_KEY)
    assert.equal(second.ANTHROPIC_API_KEY, h.shell.ANTHROPIC_API_KEY)
    assert.ok(h.calls.shell.length > before)
  })
  await test('getAuthStatus reads only local fake credentials and never invokes CLI', async (h) => {
    delete h.shell.ANTHROPIC_API_KEY
    delete h.shell.ANTHROPIC_BASE_URL
    const status = await h.claude.getAuthStatus(h.cli)
    assert.equal(status.loggedIn, true, 'The isolated local OAuth fixture should be recognized without auth status CLI')
    assert.deepEqual(h.calls.forbidden, [])
    assert.ok(h.calls.reads.some((path) => path === join(h.config, '.credentials.json') || path === join(h.home, '.claude.json')), 'Local credential/account data should be read')
  })
  await test('getAuthStatus honors follow mode instead of stale encrypted client key', async (h) => {
    delete h.shell.ANTHROPIC_API_KEY
    delete h.shell.ANTHROPIC_BASE_URL
    fs.rmSync(join(h.config, '.credentials.json'))
    fs.rmSync(join(h.home, '.claude.json'))
    h.settings({ connectionMode: 'follow', apiKeyEnc: 'stale-client-key', apiBaseUrl: 'https://stale.example.invalid', extraEnv: 'ANTHROPIC_API_KEY=stale-extra-key' })
    const status = await h.claude.getAuthStatus(h.cli)
    assert.equal(status.loggedIn, false)
    assert.deepEqual(h.calls.forbidden, [])
  })
  await test('resolveSpawnConnection is local and synchronous; follow uses user/project/local config consistently', async (h) => {
    h.json(join(h.config, 'settings.json'), { env: { ANTHROPIC_API_KEY: 'fictional-user-key', ANTHROPIC_BASE_URL: 'https://user.example.invalid' } })
    h.json(join(h.cwd, '.claude', 'settings.json'), { env: { ANTHROPIC_API_KEY: 'fictional-project-key' } })
    h.json(join(h.cwd, '.claude', 'settings.local.json'), { env: { ANTHROPIC_API_KEY: 'fictional-local-key', ANTHROPIC_BASE_URL: 'https://local.example.invalid/private-path?key=fictional-query-key' }, model: 'fictional-project-model' })
    h.settings({ connectionMode: 'follow', apiBaseUrl: 'https://ignored.example.invalid', apiKeyEnc: 'ignored-client-key' })
    const local = h.claude.resolveSpawnConnection({ ...h.shell }, h.cwd)
    assert.equal(typeof local.then, 'undefined', 'The core resolver is synchronous local IO only')
    assert.equal(h.calls.shell.length, 0, 'Synchronous resolution cannot run even the fake login shell')
    assert.equal(local.env.ANTHROPIC_API_KEY, 'fictional-local-key')
    assert.equal(local.gateway, 'https://local.example.invalid', 'Display snapshot must omit URL path and query')
    assert.equal(local.settingsModel, 'fictional-project-model')
    await h.create()
    assert.equal(h.queries[0].options.env.ANTHROPIC_API_KEY, local.env.ANTHROPIC_API_KEY)
    assert.equal(h.queries[0].options.env.ANTHROPIC_BASE_URL, local.env.ANTHROPIC_BASE_URL)
    await h.done(); await h.send()
    assert.equal(h.queries.length, 1, 'An unchanged locally merged connection must not spuriously refresh on send')
  })
  await test('custom overrides the same local config that follow resolves', async (h) => {
    h.json(join(h.cwd, '.claude', 'settings.local.json'), { env: { ANTHROPIC_API_KEY: 'fictional-project-key', ANTHROPIC_AUTH_TOKEN: 'fictional-project-token', ANTHROPIC_BASE_URL: 'https://project.example.invalid' } })
    keyChange(h)
    const resolved = await h.claude.resolveClaudeConnection(h.cwd, true)
    assert.equal(resolved.env.ANTHROPIC_API_KEY, 'fictional-decrypted-new-client-key')
    assert.equal(resolved.env.ANTHROPIC_AUTH_TOKEN, '', 'Selected custom credential group must clear the conflicting inherited type')
    assert.equal(resolved.gateway, 'https://custom.example.invalid')
    assert.equal(resolved.credential, 'configured')
    await h.create()
    assert.equal(h.queries[0].options.env.ANTHROPIC_API_KEY, resolved.env.ANTHROPIC_API_KEY)
  })
  await test('apiKeyHelper is reported locally without execution; explicit task may use native authentication', async (h) => {
    delete h.shell.ANTHROPIC_API_KEY
    fs.rmSync(join(h.config, '.credentials.json'))
    h.json(join(h.config, 'settings.json'), { apiKeyHelper: 'fictional-helper-never-executed --secret=fictional-secret' })
    const status = await h.claude.getAuthStatus(h.cli, h.cwd)
    assert.equal(status.loggedIn, true)
    assert.equal(status.method, 'helper')
    assert.match(status.detail, /本地|未验证/)
    assert.equal(h.queries.length, 0, 'Local auth check cannot start any SDK query')
    assert.deepEqual(h.calls.forbidden, [])
    await h.create()
    assert.equal(h.queries.length, 1, 'Only an explicit user task starts the native runtime')
    assert.deepEqual(h.calls.forbidden, [])
  })
  await test('conflicting explicit credentials stay unverified and block all SDK startup', async (h) => {
    h.shell.ANTHROPIC_AUTH_TOKEN = 'fictional-conflicting-token'
    const status = await h.claude.getAuthStatus(h.cli, h.cwd)
    assert.equal(status.loggedIn, false)
    assert.equal(status.method, 'conflict')
    await assert.rejects(h.create(), (error) => { assert.match(error.message, /连接配置|多种.*凭据/); assert.doesNotMatch(error.message, /fictional/); return true })
    assert.equal(h.queries.length, 0)
  })
  for (const [label, content] of [
    ['malformed settings JSON', '{"env":{"ANTHROPIC_API_KEY":"fictional-do-not-leak"'],
    ['invalid env shape', JSON.stringify({ env: ['fictional-do-not-leak'] })]
  ]) {
    await test(`${label} prevents startup without leaking file contents`, async (h) => {
      fs.writeFileSync(join(h.config, 'settings.json'), content)
      await assert.rejects(h.create(), (error) => { assert.match(error.message, /连接配置.*无法确认/); assert.doesNotMatch(error.message, /fictional|ANTHROPIC_API_KEY/); return true })
      assert.equal(h.queries.length, 0)
      assert.equal(h.calls.forbidden.length, 0)
    })
  }
  await test('createTask passes the unified environment and disables nonessential traffic', async (h) => {
    keyChange(h)
    const offKeys = ['DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER']
    h.json(join(h.cwd, '.claude', 'settings.local.json'), { env: Object.fromEntries(offKeys.map((key) => [key, '0'])) })
    const task = await h.create()
    assert.equal(task.id, 'task-connection')
    const query = h.queries[0]
    assert.equal(query.options.env.ANTHROPIC_BASE_URL, 'https://custom.example.invalid')
    assert.equal(query.options.env.ANTHROPIC_API_KEY, 'fictional-decrypted-new-client-key')
    for (const key of offKeys) assert.equal(query.options.env[key], '1', `${key} must stay disabled even if local settings request otherwise`)
    assert.equal(query.options.pathToClaudeCodeExecutable, h.cli)
    assert.equal(query.options.sessionId, task.id)
    assert.equal(query.inputs[0].message.content, 'FIRST_INPUT')
    assert.match(h.runtime().modelContext.fp, /^[a-f0-9]{64}$/)
    for (const key of offKeys) assert.equal(query.options.settings.env[key], '1')
    assert.ok(!JSON.stringify(query.options.settings).includes('fictional-decrypted'), 'Credentials must never appear in settings startup arguments')
    assert.ok(h.calls.resolve.some((values) => values[0] === h.cwd && values[1] === true), 'Unified env resolution must use task cwd and request a fresh shell snapshot')
  })
  await test('switching an idle native session to empty custom mode cannot reuse it past the gateway guard', async (h) => {
    delete h.shell.ANTHROPIC_BASE_URL
    await h.create(); await h.done()
    const fp = h.runtime().modelContext.fp
    h.settings({ connectionMode: 'custom', apiBaseUrl: '', apiKeyEnc: '', extraEnv: '' })
    await assert.rejects(h.send(), /自定义连接缺少有效网关/)
    assert.equal(h.queries.length, 1, 'No new query or model input may be started')
    assert.equal(h.queries[0].inputs.length, 1)
    assert.ok(fp)
  })
  await test('empty custom mode switch while busy refuses input without closing old work', async (h) => {
    delete h.shell.ANTHROPIC_BASE_URL
    await h.create()
    h.settings({ connectionMode: 'custom', apiBaseUrl: '', apiKeyEnc: '', extraEnv: '' })
    await refused(h)
  })
  for (const key of ['MCP_TOKEN', 'GITHUB_TOKEN', 'PATH']) await test(`custom arbitrary extraEnv ${key} rotates the idle runtime`, async (h) => {
    h.settings({ connectionMode: 'custom', apiBaseUrl: 'https://custom.example.invalid', extraEnv: `${key}=fictional-first` })
    await h.create(); await h.done()
    h.settings({ extraEnv: `${key}=fictional-second` })
    await h.send()
    resumed(h)
    assert.equal(h.queries[1].options.env[key], 'fictional-second')
  })
  await test('non-native user settings.local cannot inject credentials or block valid user settings', async (h) => {
    const path = join(h.config, 'settings.local.json')
    h.json(path, { env: { ANTHROPIC_BASE_URL: 'https://must-not-use.example.invalid', ANTHROPIC_AUTH_TOKEN: 'fictional-unused-token' } })
    await h.create(); await h.done()
    assert.equal(h.queries[0].options.env.ANTHROPIC_BASE_URL, h.shell.ANTHROPIC_BASE_URL)
    assert.equal(h.queries[0].options.env.ANTHROPIC_AUTH_TOKEN, undefined)
    fs.writeFileSync(path, 'INVALID JSON MUST BE IGNORED')
    await h.send()
    assert.equal(h.queries.length, 1)
  })
  await test('idle key/gateway change retires old runtime and resumes same session exactly once', async (h) => {
    await h.create()
    await h.done()
    const old = h.runtime()
    keyChange(h)
    await h.send()
    resumed(h)
    assert.equal(old.retired, true)
    assert.notEqual(h.runtime().modelContext.fp, old.modelContext.fp)
    assert.equal(h.queries[1].options.env.ANTHROPIC_API_KEY, 'fictional-decrypted-new-client-key')
    assert.equal(h.queries[0].inputs.length, 1, 'Never automatically replay FIRST_INPUT with new credentials')
  })
  await test('forced refresh observes external login-shell change without explicit invalidation', async (h) => {
    await h.create(); await h.done()
    h.shell.ANTHROPIC_API_KEY = 'fictional-terminal-key-b'
    h.shell.ANTHROPIC_BASE_URL = 'https://terminal-b.example.invalid'
    const resolveBefore = h.calls.resolve.length
    await h.send()
    resumed(h)
    assert.ok(h.calls.resolve.slice(resolveBefore).some((values) => values[0] === h.cwd && values[1] === true), 'Send must request resolveClaudeConnection(cwd,true), which delegates to buildSpawnEnv(true)')
    assert.equal(h.queries[1].options.env.ANTHROPIC_API_KEY, h.shell.ANTHROPIC_API_KEY)
  })
  await test('follow-mode edits to stale client key/gateway/extraEnv do not rebuild', async (h) => {
    await h.create(); await h.done()
    const old = h.runtime()
    h.settings({ connectionMode: 'follow', apiKeyEnc: 'ignored-new-key', apiBaseUrl: 'https://ignored.example.invalid', extraEnv: 'ANTHROPIC_API_KEY=ignored\nCLIENT_ONLY=ignored' })
    await h.send()
    assert.equal(h.runtime(), old)
    assert.equal(h.queries.length, 1)
    assert.equal(h.queries[0].inputs.length, 2)
    assert.equal(h.queries[0].closeCalls, 0)
  })
  await test('custom to follow resumes with terminal credentials while retaining but ignoring saved client key', async (h) => {
    keyChange(h)
    await h.create(); await h.done()
    assert.equal(h.queries[0].options.env.ANTHROPIC_API_KEY, 'fictional-decrypted-new-client-key')
    h.settings({ connectionMode: 'follow' })
    await h.send(); resumed(h)
    assert.equal(h.queries[1].options.env.ANTHROPIC_API_KEY, h.shell.ANTHROPIC_API_KEY)
    assert.equal(h.queries[1].options.env.ANTHROPIC_BASE_URL, h.shell.ANTHROPIC_BASE_URL)
  })
  await test('unchanged connection keeps one runtime and preserves normal busy queueing', async (h) => {
    await h.create(); await h.send('SECOND_QUEUED_INPUT')
    assert.equal(h.queries.length, 1)
    assert.equal(h.queries[0].inputs.length, 2)
    assert.equal(h.runtime().queuedInputs, 2)
    await h.done()
    assert.equal(h.runtime().queuedInputs, 1)
    assert.equal(h.engine.taskItem('task-connection').state, 'running')
    await h.done()
    assert.equal(h.engine.taskItem('task-connection').state, 'idle')
  })
  await test('real modelContext.fp detects local settings changes even when connection env is unchanged', async (h) => {
    await h.create(); await h.done()
    const before = h.runtime().modelContext.fp
    h.json(join(h.cwd, '.claude', 'settings.local.json'), { model: 'fictional-local-model-b' })
    await h.send()
    resumed(h)
    assert.notEqual(h.runtime().modelContext.fp, before)
    assert.equal(h.runtime().modelContext.settingsModel, 'fictional-local-model-b')
  })
  await test('credential-file rotation participates in the shared modelContext fingerprint', async (h) => {
    await h.create(); await h.done()
    const before = h.runtime().modelContext.fp
    h.json(join(h.config, '.credentials.json'), { claudeAiOauth: { accessToken: 'fictional-rotated-oauth', expiresAt: 4_000_000_000_000 } })
    await h.send()
    resumed(h)
    assert.notEqual(h.runtime().modelContext.fp, before)
  })
  await test('credential content changes are detected even with identical length and mtime', async (h) => {
    await h.create(); await h.done()
    const path = join(h.config, '.credentials.json'), stat = fs.statSync(path)
    const content = fs.readFileSync(path, 'utf8')
    const changed = content.replace('fictional-oauth-never-valid', 'fictional-oauth-never-vblid')
    assert.notEqual(changed, content)
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(content))
    fs.writeFileSync(path, changed)
    fs.utimesSync(path, stat.atime, stat.mtime)
    await h.send(); resumed(h)
  })
  await test('proxy changes participate in the shared runtime fingerprint', async (h) => {
    await h.create(); await h.done()
    h.settings({ proxy: 'http://fictional-new-proxy.invalid:8888' })
    await h.send(); resumed(h)
    assert.equal(h.queries[1].options.env.HTTPS_PROXY, 'http://fictional-new-proxy.invalid:8888')
  })
  await test('changed CLI identity also uses modelContext.fp rather than a second ad-hoc fingerprint', async (h) => {
    await h.create(); await h.done()
    h.location.version = '99.0.1'
    await h.send()
    resumed(h)
  })
  await test('resume targets activeSessionId, not the stable task id', async (h) => {
    h.metas.set('task-connection', { id: 'task-connection', activeSessionId: 'fictional-active-session' })
    await h.create(); await h.done()
    assert.equal(h.queries[0].options.sessionId, 'fictional-active-session')
    keyChange(h); await h.send()
    resumed(h, 'fictional-active-session')
    assert.equal(h.engine.taskItem('task-connection').id, 'task-connection')
    assert.equal(h.metas.get('task-connection').activeSessionId, 'fictional-active-session')
  })
  await test('running work refuses changed configuration without close, enqueue or automatic retry', async (h) => {
    await h.create(); keyChange(h)
    await refused(h)
    await h.done()
    assert.equal(h.queries.length, 1, 'Reaching idle must not automatically recreate the runtime')
    assert.equal(h.queries[0].inputs.length, 1, 'Reaching idle must not automatically resend the refused message')
    await h.send('EXPLICIT_MANUAL_RETRY')
    resumed(h, 'task-connection', 'EXPLICIT_MANUAL_RETRY')
  })
  await test('waiting approval survives configuration refusal and remains answerable', async (h) => {
    await h.create()
    const signal = new AbortController()
    const decision = h.queries[0].options.canUseTool('Bash', { command: 'fictional-command-never-executed' }, { signal: signal.signal, toolUseID: 'tool-approval', requestId: 'approval-1' })
    await flush(); await h.done()
    assert.equal(h.runtime().queuedInputs, 0)
    assert.equal(h.engine.taskItem('task-connection').state, 'waiting')
    const requests = plain(h.engine.pendingPermissions())
    keyChange(h); await refused(h)
    assert.deepEqual(plain(h.engine.pendingPermissions()), requests)
    assert.equal(signal.signal.aborted, false)
    assert.equal(h.events.filter((event) => event.channel === 'perm:resolved').length, 0)
    assert.equal(h.engine.respondPermission('approval-1', { behavior: 'allow' }), true)
    assert.equal((await decision).behavior, 'allow')
    await h.done()
    assert.equal(h.queries.length, 1, 'Approval completion cannot replay a refused input')
    await h.send(); resumed(h)
  })
  await test('queued input after interrupt blocks refresh even when public state is idle', async (h) => {
    await h.create()
    await h.engine.interrupt('task-connection')
    assert.equal(h.engine.taskItem('task-connection').state, 'idle')
    assert.equal(h.runtime().queuedInputs, 1)
    keyChange(h); await refused(h)
    await h.done()
    assert.equal(h.queries[0].inputs.length, 1)
    await h.send(); resumed(h)
  })
  // The next three cases isolate individual defensive predicates via a VM-only
  // read/write probe. All creation and sends still execute public production APIs.
  for (const state of ['running', 'waiting']) {
    await test(`${state} state alone blocks changed configuration`, async (h) => {
      await h.create(); await h.done()
      h.runtime().state = state
      assert.equal(h.runtime().queuedInputs, 0)
      assert.equal(h.runtime().pending.size, 0)
      keyChange(h); await refused(h)
    })
  }
  await test('pending approval alone blocks refresh even if a state event is stale', async (h) => {
    await h.create(); await h.done()
    const decision = h.queries[0].options.canUseTool('Write', { file_path: join(h.cwd, 'never-written') }, { signal: new AbortController().signal, toolUseID: 'isolated-pending', requestId: 'isolated-pending' })
    await flush()
    h.runtime().state = 'idle'
    keyChange(h); await refused(h)
    assert.equal(h.engine.pendingPermissions().length, 1)
    h.engine.respondPermission('isolated-pending', { behavior: 'deny' })
    assert.equal((await decision).behavior, 'deny')
  })
  await test('in-flight internal service action prevents refresh while task looks idle', async (h) => {
    await h.create(); await h.done()
    h.serviceContexts[0].action(1)
    assert.equal(h.runtime().serviceActions, 1)
    assert.equal(h.engine.taskItem('task-connection').state, 'idle')
    keyChange(h); await refused(h)
    h.serviceContexts[0].action(-1)
    await flush()
    assert.equal(h.queries.length, 1, 'Service completion must not trigger an automatic send')
    await h.send(); resumed(h)
  })
  await test('background task prevents refresh without ending or killing background work', async (h) => {
    await h.create()
    h.queries[0].emit({ type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'background-1', description: 'fictional long-running work', is_backgrounded: true })
    await h.done()
    assert.equal(h.engine.taskItem('task-connection').state, 'idle')
    assert.equal(h.engine.isTaskBusy('task-connection'), true)
    keyChange(h); await refused(h)
    assert.equal(h.backgrounds.get('background-1').status, 'running')
    assert.deepEqual(h.calls.bgEnd, [])
    h.queries[0].emit({ type: 'system', subtype: 'task_notification', task_id: 'background-1', status: 'completed' })
    await flush()
    assert.equal(h.queries.length, 1)
    await h.send(); resumed(h)
  })
  await test('old consume exit and stale output cannot delete or corrupt replacement runtime', async (h) => {
    await h.create(); await h.done()
    keyChange(h); await h.send('NEW_RUNTIME_INPUT')
    resumed(h, 'task-connection', 'NEW_RUNTIME_INPUT')
    const replacement = h.runtime(), before = h.events.length
    h.queries[0].emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'STALE_OLD_RUNTIME_ERROR' })
    h.queries[0].end()
    await until(() => h.queries[0].inputEnded, 'old input queue closing')
    await flush()
    assert.equal(h.runtime(), replacement)
    assert.equal(h.engine.taskItem('task-connection').state, 'running')
    assert.equal(h.metas.get('task-connection').lastError, undefined)
    assert.equal(h.events.slice(before).filter((event) => event.payload?.msg?.result === 'STALE_OLD_RUNTIME_ERROR').length, 0)
    assert.deepEqual(h.calls.bgEnd, [], 'Late old consume cleanup must not end the new runtime background state')
    await h.send('FOLLOW_UP_TO_NEW_RUNTIME')
    assert.equal(h.queries.length, 2)
    assert.equal(h.queries[1].inputs.length, 2)
    assert.equal(h.queries[1].closeCalls, 0)
    assert.equal(h.queries[1].options.abortController.signal.aborted, false)
  })
  await test('foreground refresh with no runtimes does no shell, CLI lookup or SDK work', async (h) => {
    await h.engine.refreshConnectionRuntimes()
    assert.equal(h.calls.shell.length, 0)
    assert.equal(h.calls.locations, 0)
    assert.equal(h.queries.length, 0)
    assert.equal(h.timers.size, 0, 'No polling is installed')
  })
  await test('concurrent unchanged foreground refreshes coalesce and do not disturb running input', async (h) => {
    await h.create()
    const old = h.runtime(), before = h.calls.shell.length
    const first = h.engine.refreshConnectionRuntimes(), second = h.engine.refreshConnectionRuntimes()
    assert.equal(first, second, 'Foreground refresh must share its in-flight local snapshot')
    await Promise.all([first, second]); await flush()
    assert.equal(h.calls.shell.length - before, 1)
    activeUntouched(h, old, 1)
    assert.equal(h.events.filter((event) => event.channel === 'connection:changed').length, 0)
  })
  await test('foreground local-config refresh emits no false change for an unchanged effective config', async (h) => {
    h.json(join(h.cwd, '.claude', 'settings.local.json'), { env: { ANTHROPIC_API_KEY: 'fictional-local-key' } })
    await h.create(); await h.done()
    const old = h.runtime()
    await h.engine.refreshConnectionRuntimes(); await flush()
    activeUntouched(h, old, 1)
    assert.equal(h.events.filter((event) => event.channel === 'connection:changed').length, 0)
  })
  await test('foreground change is notification-only while idle; rebuilding waits for explicit input', async (h) => {
    await h.create(); await h.done()
    const old = h.runtime()
    keyChange(h)
    await h.engine.refreshConnectionRuntimes(); await h.engine.refreshConnectionRuntimes(); await flush()
    activeUntouched(h, old, 1)
    const changed = h.events.filter((event) => event.channel === 'connection:changed')
    assert.equal(changed.length, 1, 'Repeated identical snapshots should notify once')
    assert.deepEqual(plain(changed[0].payload), { taskId: 'task-connection', busy: false })
    assert.doesNotMatch(JSON.stringify(changed), /fictional-|https?:\/\//)
    await h.send(); resumed(h)
  })
  await test('foreground plus refused send notify once for the same busy connection change', async (h) => {
    await h.create(); keyChange(h)
    await h.engine.refreshConnectionRuntimes()
    await refused(h)
    await refused(h, 'SECOND_REFUSAL')
    const changed = h.events.filter((event) => event.channel === 'connection:changed')
    assert.equal(changed.length, 1, 'Foreground and send checks must deduplicate using the same fingerprint domain')
    assert.deepEqual(plain(changed[0].payload), { taskId: 'task-connection', busy: true })
  })
  for (const gateway of ['', 'not-a-valid-gateway']) {
    await test(`custom without valid gateway blocks before query/input (${gateway || 'empty'})`, async (h) => {
      delete h.shell.ANTHROPIC_BASE_URL
      h.settings({ connectionMode: 'custom', apiBaseUrl: gateway, apiKeyEnc: 'client-key' })
      await assert.rejects(h.create(), (error) => { assert.match(String(error.message), /网关|连接配置/); assert.doesNotMatch(String(error.message), /fictional-decrypted/); return true })
      assert.equal(h.queries.length, 0)
      assert.equal(h.calls.forbidden.length, 0)
      assert.equal(h.engine.isTaskBusy('task-connection'), false)
    })
  }
  await test('empty text keeps existing create/send semantics rather than silently dropping input', async (h) => {
    const task = await h.create({ text: '' })
    assert.equal(task.title, '新任务')
    assert.equal(h.queries[0].inputs[0].message.content, '')
    await h.done(); await h.send('')
    assert.equal(h.queries.length, 1)
    assert.equal(h.queries[0].inputs.length, 2)
    assert.equal(h.queries[0].inputs[1].message.content, '')
  })
  await test('attachment-only inputs remain intact with connection preflight enabled', async (h) => {
    const image = { mediaType: 'image/png', data: 'ZmFrZS1pbWFnZQ==', name: 'fictional.png' }
    await h.create({ text: '', images: [image] })
    assert.equal(h.queries[0].inputs[0].message.content[0].type, 'image')
    assert.equal(h.queries[0].inputs[0].message.content[0].source.data, image.data)
    await h.done()
    const attached = join(h.cwd, 'fixture.txt')
    fs.writeFileSync(attached, 'fictional attachment\n')
    await h.send('', 'task-connection', [], [{ path: attached, name: 'fixture.txt' }])
    const content = h.queries[0].inputs[1].message.content
    assert.ok(Array.isArray(content))
    assert.ok(content.some((block) => block.type === 'text' && block.text.includes(attached)))
    assert.equal(h.queries.length, 1)
  })
} finally {
  for (const fixture of [...fixtures]) { try { await fixture.dispose() } catch (error) { failed++; console.error(error.stack || error) } }
  fs.rmSync(root, { recursive: true, force: true })
}
console.log(`\n${passed} passed, ${failed} failed; TypeScript ${ts.version}; production engine/claude/models in VM, SDK queue stub only, zero real CLI/network, temporary fixtures removed.`)
if (failed) process.exitCode = 1
