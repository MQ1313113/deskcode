// Run: node --test tests/connection-test/run.cjs
// No Electron, CLI, SDK import, real user configuration, HTTP or network.
const assert = require('node:assert/strict')
const { before, test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const repo = path.resolve(__dirname, '../..')
let code
const plain = (value) => JSON.parse(JSON.stringify(value))
const forbidden = (name) => () => { throw Error(`FORBIDDEN: ${name}`) }
const tick = () => new Promise(setImmediate)
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

before(async () => {
  const source = path.join(repo, 'src/main/connection-test.ts')
  let esbuild
  try { esbuild = require('esbuild') } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error }
  if (esbuild) {
    code = esbuild.transformSync(fs.readFileSync(source, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  } else {
    // The current checkout has rolldown, not esbuild. Do not install dependencies or alter package files.
    // Prefer esbuild automatically if the parent/environment supplies it later.
    const { rolldown } = require('rolldown')
    const bundle = await rolldown({ input: source, platform: 'node', external: () => true })
    try { code = (await bundle.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
    finally { await bundle.close() }
    console.log('# esbuild unavailable; using existing rolldown for TS-only VM compilation (no app build)')
  }
})

function connection(extra = {}) {
  return {
    env: {
      PATH: '/fake/bin', HOME: '/fake/home', ANTHROPIC_BASE_URL: 'https://user:PROXY_PASS@gateway.example/private/URL_SECRET?token=URL_QUERY_SECRET',
      ANTHROPIC_API_KEY: 'API_SECRET_VALUE', CUSTOM_SECRET: 'CUSTOM_SECRET_VALUE', RANDOM_TOKEN: 'TOKEN_SECRET_VALUE',
      DATABASE_PASSWORD: 'PASSWORD_SECRET_VALUE', CUSTOM_KEY: 'KEY_SECRET_VALUE',
      HTTPS_PROXY: 'http://proxyuser:PROXY_PASS@proxy.example:8080/proxy/path?password=QUERY_PASS'
    },
    settingsModel: 'native-model', fingerprint: 'PRIVATE_CONFIG_FINGERPRINT', gateway: 'https://gateway.example',
    credential: 'configured', issues: [], apiKeyHelper: false, cloud: false, authMethod: 'api_key', ...extra
  }
}
const assistant = (text = 'hello', extra = {}) => ({ type: 'assistant', message: { model: 'real-model', content: [{ type: 'text', text }] }, ...extra })
const result = (extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, ...extra })

function harness(opts = {}) {
  const calls = { resolve: [], find: 0, load: 0, query: [], close: 0, logs: [], timers: [] }
  let config = connection(opts.connection), cli = { path: '/fake/claude', version: '2.1.332', source: 'system' }
  const timers = new Map()
  let timerId = 0
  const sdk = { query(args) {
    calls.query.push(args)
    if (opts.queryThrow) throw opts.queryThrow
    const iterator = (async function* () {
      if (opts.stream) yield* opts.stream(args)
      else for (const item of opts.messages || [assistant(), result()]) yield item
    })()
    iterator.close = () => { calls.close++; if (opts.closeThrow) throw Error('close failed') }
    return iterator
  } }
  const module = { exports: {} }
  vm.runInNewContext(code, {
    module, exports: module.exports, Buffer, URL, AbortController, Error, console: { log: forbidden('console'), error: forbidden('console'), warn: forbidden('console') },
    process: { env: {}, platform: 'linux', arch: 'x64' }, fetch: forbidden('fetch'),
    setTimeout(fn, ms) { calls.timers.push(ms); timers.set(++timerId, fn); return timerId },
    clearTimeout(id) { timers.delete(id) },
    require(id) {
      if (id === 'node:crypto' || id === 'node:path') return require(id)
      if (id === './claude') return {
        NONESSENTIAL_OFF: { DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' },
        async resolveClaudeConnection(cwd, force) { calls.resolve.push([cwd, force]); if (opts.resolve) await opts.resolve(calls.resolve.length); return config },
        async findClaude() { calls.find++; return opts.noCli ? null : cli }
      }
      if (id === '../shared/effort') return { isTaskEffort: (value) => ['', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value) }
      if (id === './engine') return { async loadSdk() { calls.load++; if (opts.load) await opts.load(); return sdk } }
      if (id === './oplog') return { oplog: (...args) => calls.logs.push(plain(args)) }
      throw Error(`FORBIDDEN module: ${id}`)
    }
  }, { filename: 'connection-test-isolated.cjs' })
  const api = module.exports
  const input = { cwd: '/fake/project', model: '', ...opts.input }
  const context = () => api.getConnectionTestContext(input)
  const run = async (extra = {}) => api.testConnection({ ...input, id: 'test-1', contextId: (await context()).contextId, ...extra })
  return { api, input, calls, timers, context, run,
    setConfig(extra) { config = { ...config, ...extra } }, setCli(extra) { cli = { ...cli, ...extra } },
    timeout() { for (const callback of [...timers.values()]) callback() }
  }
}

test('context is local, cached-shell only, opaque and has no SDK/query/timer/log side effects', async () => {
  const h = harness()
  const ctx = await h.context()
  assert.equal(ctx.canTest, true)
  assert.match(ctx.contextId, /^[a-f0-9]{64}$/)
  assert.equal(ctx.gateway, 'https://gateway.example')
  assert.equal(ctx.model, 'native-model')
  assert.deepEqual(h.calls.resolve, [['/fake/project', false]])
  assert.equal(h.calls.load, 0)
  assert.equal(h.calls.query.length, 0)
  assert.equal(h.calls.logs.length, 0)
  assert.equal(h.timers.size, 0)
  assert.doesNotMatch(JSON.stringify(ctx), /API_SECRET|PRIVATE_CONFIG|proxyuser|private\/|URL_SECRET/)
})

test('explicit click issues one exact hi with identical parsed env/proxy, CLI and selected model; isolated settings and cleanup', async () => {
  const h = harness({ input: { model: 'selected-model', effort: 'high' } })
  const answer = await h.run()
  assert.equal(answer.status, 'success')
  assert.equal(h.calls.query.length, 1)
  const { prompt, options: o } = h.calls.query[0]
  assert.equal(prompt, 'hi')
  assert.equal(o.model, 'selected-model')
  assert.equal(o.settings.model, 'selected-model')
  assert.equal(o.effort, 'high')
  assert.equal(o.cwd, '/fake/project')
  assert.equal(o.pathToClaudeCodeExecutable, '/fake/claude')
  assert.equal(o.env.ANTHROPIC_API_KEY, 'API_SECRET_VALUE')
  assert.equal(o.env.HTTPS_PROXY, connection().env.HTTPS_PROXY)
  assert.equal(o.persistSession, false)
  assert.equal(o.strictMcpConfig, true)
  assert.deepEqual(plain(o.settingSources), [])
  assert.deepEqual(plain(o.tools), [])
  assert.deepEqual(plain(o.mcpServers), {})
  assert.deepEqual(plain(o.plugins), [])
  assert.deepEqual(plain(o.skills), [])
  assert.equal(o.settings.disableAllHooks, true)
  assert.equal(o.settings.apiKeyHelper, '')
  assert.equal(o.settings.autoMemoryEnabled, false)
  assert.equal(o.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  for (const key of ['DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_AUTOUPDATER']) {
    assert.equal(o.env[key], '1'); assert.equal(o.settings.env[key], '1')
  }
  for (const key of ['CLAUDE_CODE_MAX_RETRIES', 'CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES', 'CLAUDE_CODE_RETRY_WATCHDOG']) assert.equal(o.env[key], '0')
  assert.equal((await o.canUseTool('Bash', {})).behavior, 'deny')
  for (const key of ['resume', 'sessionId', 'continueConversation', 'hooks', 'debugFile']) assert.equal(key in o, false)
  assert.doesNotMatch(JSON.stringify(o.settings), /SECRET|PROXY_PASS|ANTHROPIC_API_KEY/)
  assert.equal(o.abortController.signal.aborted, true)
  assert.ok(h.calls.close >= 1)
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.calls.logs.map((entry) => entry[1]), ['connection.test.start', 'connection.test.end'])
  assert.doesNotMatch(JSON.stringify(h.calls.logs), /hello|SECRET|PRIVATE_CONFIG|\/fake\/|PROXY_PASS/)
  assert.ok(h.calls.resolve.slice(1).every(([, force]) => force === true))
})

test('default model selects native settings model and omits effort; invalid effort blocked', async () => {
  const h = harness()
  assert.equal((await h.run()).status, 'success')
  assert.equal(h.calls.query[0].options.model, 'native-model')
  assert.equal('effort' in h.calls.query[0].options, false)
  const invalid = harness({ input: { effort: 'untrusted' } })
  assert.equal((await invalid.run()).status, 'blocked')
  assert.equal(invalid.calls.query.length, 0)
})

test('success requires real nonempty main assistant AND successful non-error result, never result text alone', async () => {
  for (const messages of [
    [result({ result: 'hello' })], [assistant('  '), result()], [assistant()],
    [assistant('hello', { error: 'authentication_failed' }), result()],
    [assistant('hello', { aborted: true }), result()],
    [assistant('hello', { message: { model: '<synthetic>', content: [{ type: 'text', text: 'error' }] } }), result()],
    [assistant('hello', { parent_tool_use_id: 'subagent' }), result()],
    [assistant(), result({ is_error: true })], [assistant(), result({ subtype: 'error_during_execution', errors: ['HTTP 401'] })],
    [assistant('', { message: { model: 'real-model', content: [{ type: 'thinking', thinking: 'not text' }] } }), result()],
    [assistant(), { type: 'system', subtype: 'api_retry', error_status: 429 }],
    [assistant(), assistant('', { message: { model: 'real-model', content: [{ type: 'tool_use', name: 'Bash' }] } }), result()]
  ]) {
    const h = harness({ messages })
    assert.equal((await h.run()).status, 'error', JSON.stringify(messages))
    assert.equal(h.calls.query.length, 1)
    assert.ok(h.calls.close >= 1)
    assert.equal(h.timers.size, 0)
  }
})

test('missing/unknown cloud gateway, issues, credential conflict, helpers and missing CLI are blocked without SDK load', async () => {
  for (const options of [
    { connection: { gateway: '' } }, { connection: { cloud: true, gateway: '' } },
    { connection: { issues: ['unsafe JSON API_SECRET_VALUE'] } },
    { connection: { credential: 'conflict' } }, { connection: { apiKeyHelper: true } },
    { connection: { authMethod: 'helper' } }, { noCli: true }
  ]) {
    const h = harness(options)
    const answer = await h.run()
    assert.equal(answer.status, 'blocked')
    assert.equal(h.calls.query.length, 0)
    assert.equal(h.calls.load, 0)
    assert.doesNotMatch(JSON.stringify(answer), /API_SECRET_VALUE/)
    if (options.connection?.apiKeyHelper) assert.match(answer.detail, /普通聊天/)
  }
})

test('context binds cwd/fingerprint/CLI path/version/native model/selected model/effort and prevents sending stale context', async () => {
  for (const mutate of [
    (h) => h.setConfig({ fingerprint: 'changed' }), (h) => h.setConfig({ settingsModel: 'changed-native' }),
    (h) => h.setCli({ path: '/new/claude' }), (h) => h.setCli({ version: '2.1.333' }),
    (h) => { h.input.cwd = '/changed/project' }, (h) => { h.input.model = 'changed-model' },
    (h) => { h.input.effort = 'max' }
  ]) {
    const h = harness(), previous = await h.context()
    mutate(h)
    const answer = await h.api.testConnection({ ...h.input, id: 'stale', contextId: previous.contextId })
    assert.equal(answer.status, 'stale')
    assert.equal(h.calls.query.length, 0)
  }
})

test('configuration change during SDK preparation never sends; change during query invalidates a green result', async () => {
  let h = harness({ load: async () => h.setConfig({ fingerprint: 'changed-during-prepare' }) })
  assert.equal((await h.run()).status, 'stale')
  assert.equal(h.calls.query.length, 0)
  for (const mutate of [(h) => h.setConfig({ fingerprint: 'changed-at-end' }), (h) => h.setConfig({ settingsModel: 'new-native-model' }), (h) => h.setCli({ version: '2.1.333' })]) {
    h = harness({ stream: async function* () { yield assistant(); mutate(h); yield result() } })
    assert.equal((await h.run()).status, 'stale')
    assert.equal(h.calls.query.length, 1)
  }
})

test('global single-flight includes preparation; cancel prevents late prepare from issuing query and lock is released', async () => {
  const gate = deferred()
  const h = harness({ load: () => gate.promise })
  const ctx = await h.context()
  const pending = h.api.testConnection({ ...h.input, id: 'first', contextId: ctx.contextId })
  await tick()
  assert.equal((await h.api.testConnection({ ...h.input, id: 'second', contextId: ctx.contextId })).status, 'blocked')
  assert.equal(h.api.cancelConnectionTest('other'), false)
  assert.equal(h.api.cancelConnectionTest('first'), true)
  assert.equal((await pending).status, 'cancelled')
  gate.resolve(); await tick()
  assert.equal(h.calls.query.length, 0)
  assert.equal(h.timers.size, 0)
  assert.equal((await h.run({ id: 'next' })).status, 'success')
})

test('a locally refreshed changed UI model/effort/cwd invalidates the running result even if native config is unchanged', async () => {
  for (const change of [{ model: 'different-selection' }, { effort: 'low' }, { cwd: '/different/project' }]) {
    const gate = deferred()
    const h = harness({ stream: async function* () { await gate.promise; yield assistant(); yield result() } })
    const pending = h.run()
    await tick()
    await h.api.getConnectionTestContext({ ...h.input, ...change })
    gate.resolve()
    assert.equal((await pending).status, 'stale')
    assert.equal(h.calls.query.length, 1)
  }
})

test('cancel and 60s timeout stop an in-flight stream and always abort/close, including throwing close', async () => {
  for (const stop of ['cancel', 'timeout']) {
    const gate = deferred()
    const h = harness({ closeThrow: true, stream: async function* () { await gate.promise; yield assistant(); yield result() } })
    const pending = h.run()
    await tick()
    assert.equal(h.calls.query.length, 1)
    assert.deepEqual(h.calls.timers, [60_000])
    if (stop === 'cancel') h.api.cancelConnectionTest('test-1')
    else h.timeout()
    const answer = await pending
    assert.equal(answer.status, stop === 'cancel' ? 'cancelled' : 'error')
    if (stop === 'timeout') assert.match(answer.detail, /60 秒/)
    assert.equal(h.calls.query[0].options.abortController.signal.aborted, true)
    assert.ok(h.calls.close >= 1)
    assert.equal(h.timers.size, 0)
    gate.resolve(); await tick()
    assert.equal(h.calls.query.length, 1)
  }
})

test('timeout includes pending configuration preparation and forbids late query', async () => {
  const gate = deferred()
  const h = harness({ resolve: (n) => n === 2 ? gate.promise : undefined })
  const pending = h.run()
  await tick(); h.timeout()
  assert.equal((await pending).status, 'error')
  gate.resolve(); await tick()
  assert.equal(h.calls.query.length, 0)
  assert.equal(h.timers.size, 0)
})

test('SDK/query exceptions and result errors redact every env secret and URL component, retain HTTP status/request id, bound output', async () => {
  const raw = 'HTTP 401 requestId=req_safe_123 API_SECRET_VALUE CUSTOM_SECRET_VALUE TOKEN_SECRET_VALUE PASSWORD_SECRET_VALUE KEY_SECRET_VALUE https://user:PROXY_PASS@gateway.example/private/URL_SECRET?token=URL_QUERY_SECRET http://proxyuser:PROXY_PASS@proxy.example:8080/proxy/path?password=QUERY_PASS ' + 'x'.repeat(2000)
  for (const options of [
    { queryThrow: Error(raw) }, { messages: [assistant(), result({ subtype: 'error_during_execution', errors: [raw] })] },
    { stream: async function* () { throw Error(raw) } }
  ]) {
    const h = harness(options), answer = await h.run()
    assert.equal(answer.status, 'error')
    assert.match(answer.detail, /HTTP 401/)
    assert.match(answer.detail, /req_safe_123/)
    assert.ok(answer.detail.length < 300)
    assert.doesNotMatch(JSON.stringify([answer, h.calls.logs]), /SECRET_VALUE|URL_SECRET|URL_QUERY_SECRET|PROXY_PASS|QUERY_PASS|proxyuser|private\/|PRIVATE_CONFIG_FINGERPRINT/)
    assert.equal(h.timers.size, 0)
  }
})

test('malformed local configuration and SDK load errors fail closed and free single-flight state', async () => {
  const h = harness({ load: async () => { throw Error('API_SECRET_VALUE HTTP 403 request-id: req_load') } })
  assert.equal((await h.run()).status, 'error')
  assert.equal(h.calls.query.length, 0)
  assert.equal(h.timers.size, 0)
  const broken = harness({ resolve: async () => { throw Error('API_SECRET_VALUE') } })
  assert.equal((await broken.context()).canTest, false)
  assert.equal((await broken.run()).status, 'error')
})

test('public model labels and operation logs cannot reflect an env secret while SDK still gets the original selected model', async () => {
  const h = harness({ input: { model: 'model-API_SECRET_VALUE' } })
  const ctx = await h.context()
  assert.doesNotMatch(ctx.model, /API_SECRET_VALUE/)
  const answer = await h.run()
  assert.equal(answer.status, 'success')
  assert.equal(h.calls.query[0].options.model, 'model-API_SECRET_VALUE')
  assert.doesNotMatch(JSON.stringify([ctx, answer, h.calls.logs]), /API_SECRET_VALUE/)
})


test('native API Error status and network categories remain specific without exposing raw prose', async () => {
  for (const [raw, expected] of [
    ['API Error: 503 server_error request id: req_native503 API_SECRET_VALUE', /HTTP 503.*req_native503.*服务端/],
    ['API Error: 403 permission_error request_id=req_native403', /HTTP 403.*认证或访问被拒绝/],
    ['getaddrinfo ENOTFOUND gateway.example API_SECRET_VALUE', /域名解析失败/],
    ['connect ECONNREFUSED proxy.example API_SECRET_VALUE', /网络、代理或安全连接失败/]
  ]) {
    const h = harness({ queryThrow: Error(raw) }), answer = await h.run()
    assert.equal(answer.status, 'error')
    assert.match(answer.detail, expected)
    assert.doesNotMatch(answer.detail, /SECRET_VALUE|gateway\.example|proxy\.example/)
    assert.equal(h.calls.query.length, 1)
  }
})


test('native retry notification and assistant error preserve HTTP status without allowing a green result', async () => {
  for (const messages of [
    [{ type: 'system', subtype: 'api_retry', error_status: 503 }],
    [assistant('API Error: 503 request_id=req_assistant503 API_SECRET_VALUE', { error: 'server_error' }), result()]
  ]) {
    const h = harness({ messages }), answer = await h.run()
    assert.equal(answer.status, 'error')
    assert.match(answer.detail, /HTTP 503/)
    assert.doesNotMatch(answer.detail, /API_SECRET_VALUE/)
  }
})
