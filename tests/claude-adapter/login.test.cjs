'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fixture = require('./discovery-support.cjs')
const program = { executable: '/usr/local/bin/claude', args: [] }
const setup = (options = {}) => fixture({ files: [['/usr/local/bin/claude', 'native']], ...options })
const tick = () => new Promise((resolve) => queueMicrotask(resolve))
const spawnCalls = (f) => f.calls.filter(([kind]) => kind === 'spawn')

test('explicit login starts synchronously once with only auth login; callback is asynchronous', async () => {
  const f = setup()
  const results = []
  const handle = f.load('claudeLogin').startClaudeLogin(program, f.cwd, (...args) => results.push(args))
  assert.equal(typeof handle.stop, 'function')
  assert.equal(f.children.length, 1)
  const call = spawnCalls(f)[0]
  assert.deepEqual(call[2], ['auth', 'login'])
  assert.equal(call[3].shell, false)
  assert.equal(call[3].detached, true)
  assert.deepEqual(Array.from(call[3].stdio), ['ignore', 'pipe', 'pipe'])
  f.finish(f.children[0], '')
  assert.equal(results.length, 0)
  await tick()
  assert.equal(results.length, 1)
  assert.equal(results[0][0], true)
  assert.match(results[0][1], /没有自动重发/)
  handle.stop(); f.finish(f.children[0], '', 1)
  await tick()
  assert.equal(results.length, 1)
  assert.equal(f.timers.size, 0)
})

test('login inherits native gateway/proxy environment; no credential file or routing changes', () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:9080', ALL_PROXY: 'socks5://localhost:1080', NO_PROXY: 'localhost', ANTHROPIC_BASE_URL: 'https://gateway.example/v1', ANTHROPIC_AUTH_TOKEN: 'inherited-but-not-logged' }
  const f = setup({ env })
  f.load('claudeLogin').startClaudeLogin(program, f.cwd, () => {})
  const call = spawnCalls(f)[0]
  for (const [key, value] of Object.entries(env)) assert.equal(call[3].env[key], value)
  assert.equal(f.calls.some(([kind]) => kind === 'read'), false)
  f.finish(f.children[0], '')
})

test('never opens or propagates emitted OAuth URL, token, code, stderr or prompt', async () => {
  const f = setup()
  const results = []
  f.load('claudeLogin').startClaudeLogin(program, f.cwd, (...args) => results.push(args))
  const child = f.children[0]
  for (const stream of [child.stdout, child.stderr]) stream.emit('data', Buffer.from('https://evil.example/callback?code=SECRET_CODE&token=SECRET_TOKEN\nhttps://claude.ai/oauth/authorize?state=SECRET_STATE'))
  f.finish(child, '', 1)
  await tick()
  assert.equal(results[0][0], false)
  assert.match(results[0][1], /网关.*401/)
  assert.doesNotMatch(results[0][1], /SECRET|evil|oauth/)
  assert.equal(spawnCalls(f).length, 1, 'No browser opener or task replay')
})

test('only fixed official HTTPS informational login URL can be opened by a host', () => {
  const api = setup().load('claudeLogin')
  assert.equal(api.CLAUDE_LOGIN_PAGE, 'https://claude.ai/login')
  assert.equal(api.isOfficialClaudeLoginUrl(api.CLAUDE_LOGIN_PAGE), true)
  for (const url of ['http://claude.ai/login', 'https://claude.ai.evil/login', 'https://claude.ai@evil/login', 'https://evil@claude.ai/login', 'https://claude.ai:443/login', 'https://claude.ai/login?code=secret', 'https://claude.ai/login#token', 'https://claude.ai\\@evil/login', 'https://%63laude.ai/login', 'https://claude.ai/login\n', 'file:///etc/passwd', 'javascript:alert(1)', 'https://claude.ai/oauth/authorize?state=secret']) assert.equal(api.isOfficialClaudeLoginUrl(url), false, url)
})

for (const reason of ['cancel', 'timeout', 'stdout flood', 'stderr flood', 'spawn error']) test('login ' + reason + ' terminates once and permits explicit retry without task replay', async () => {
  const f = setup()
  const api = f.load('claudeLogin')
  const results = []
  const handle = api.startClaudeLogin(program, f.cwd, (...args) => results.push(args))
  const child = f.children[0]
  if (reason === 'cancel') { handle.stop(); handle.stop() }
  if (reason === 'timeout') f.expire(180_000)
  if (reason === 'stdout flood') child.stdout.emit('data', Buffer.alloc(64 * 1024 + 1))
  if (reason === 'stderr flood') child.stderr.emit('data', Buffer.alloc(64 * 1024 + 1))
  if (reason === 'spawn error') child.emit('error', Error('secret'))
  await tick()
  assert.equal(results.length, 1)
  assert.equal(results[0][0], false)
  assert.ok(f.calls.some(([kind, pid, signal]) => kind === 'killGroup' && pid === -child.pid && signal === 'SIGTERM'))
  f.expire(1000)
  assert.ok(f.calls.some(([kind, , signal]) => kind === 'killGroup' && signal === 'SIGKILL'))
  f.finish(child, '', 0)
  await tick()
  assert.equal(results.length, 1, 'late success cannot override cancel/timeout')
  const retry = api.startClaudeLogin(program, f.cwd, (...args) => results.push(args))
  assert.equal(f.children.length, 2)
  f.finish(f.children[1], '')
  await tick()
  assert.equal(results[1][0], true)
  retry.stop()
  assert.equal(spawnCalls(f).length, 2)
})

test('invalid paths, shells and chat/prompt/billing arguments never spawn during login', async () => {
  for (const candidate of [
    { executable: 'claude', args: [] }, { executable: './claude', args: [] },
    { executable: '/bin/sh', args: [] }, { executable: '/usr/local/bin/claude', args: ['--print', 'task'] },
    { executable: '/usr/local/bin/claude', args: ['--console'] }, { executable: '/usr/local/bin/claude', args: ['--settings', '/tmp/config'] }
  ]) {
    const f = setup()
    const results = []
    const handle = f.load('claudeLogin').startClaudeLogin(candidate, f.cwd, (...args) => results.push(args))
    assert.equal(results.length, 0)
    await tick()
    assert.equal(results.length, 1)
    assert.equal(results[0][0], false)
    handle.stop()
    assert.equal(f.children.length, 0)
  }
  const f = setup()
  let called = false
  f.load('claudeLogin').startClaudeLogin(program, 'relative', () => { called = true })
  await tick()
  assert.equal(called, true)
  assert.equal(f.children.length, 0)
})

test('Node-backed npm program passes only its absolute JS entry before auth login', () => {
  const f = setup({ files: [['/usr/local/bin/node', 'native'], ['/installed/cli.js', 'installed JS']] })
  f.load('claudeLogin').startClaudeLogin({ executable: '/usr/local/bin/node', args: ['/installed/cli.js'] }, f.cwd, () => {})
  assert.deepEqual(spawnCalls(f)[0][2], ['/installed/cli.js', 'auth', 'login'])
  f.finish(f.children[0], '')
})

for (const [name, value, code, state] of [
  ['explicit first-party logout', { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }, 1, 'logged-out'],
  ['local authenticated CLI', { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }, 0, 'logged-in'],
  ['API-key or gateway route', { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' }, 0, 'logged-in'],
  ['unauthenticated third-party provider', { loggedIn: false, authMethod: 'none', apiProvider: 'bedrock' }, 1, 'unknown'],
  ['HTTP 401 is not logout evidence', { status: 401, message: 'Unauthorized' }, 1, 'unknown'],
  ['incomplete status schema', { loggedIn: false }, 1, 'unknown'],
  ['nonboolean status', { loggedIn: 'false', authMethod: 'none', apiProvider: 'firstParty' }, 0, 'unknown'],
  ['inconsistent success/exit', { loggedIn: true }, 1, 'unknown'],
  ['fatal exit', { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }, 2, 'unknown']
]) test('on-demand auth evidence: ' + name, async () => {
  const f = setup()
  const promise = f.load('claudeLogin').getClaudeAuthStatus(program, f.cwd)
  assert.deepEqual(spawnCalls(f)[0][2], ['auth', 'status', '--json'])
  f.finish(f.children[0], JSON.stringify({ ...value, email: 'PRIVATE_EMAIL', token: 'PRIVATE_TOKEN' }), code)
  const result = await promise
  assert.equal(result.state, state)
  assert.doesNotMatch(result.message, /PRIVATE/)
  assert.equal(spawnCalls(f).length, 1)
  assert.equal(f.timers.size, 0)
})

for (const failure of ['timeout', 'flood', 'stderr flood', 'malformed JSON', 'spawn error', 'signal']) test('auth evidence stays unknown on ' + failure, async () => {
  const f = setup()
  const promise = f.load('claudeLogin').getClaudeAuthStatus(program, f.cwd)
  const child = f.children[0]
  if (failure === 'timeout') f.expire(3000)
  if (failure === 'flood') child.stdout.emit('data', Buffer.alloc(8193))
  if (failure === 'stderr flood') child.stderr.emit('data', Buffer.alloc(8193))
  if (failure === 'malformed JSON') f.finish(child, 'not JSON secret')
  if (failure === 'spawn error') child.emit('error', Error('secret'))
  if (failure === 'signal') f.finish(child, JSON.stringify({ loggedIn: true }), 0, 'SIGTERM')
  const result = await promise
  assert.equal(result.state, 'unknown')
  assert.doesNotMatch(result.message, /secret/)
  assert.equal(f.timers.size, 0)
  assert.equal(spawnCalls(f).length, 1, 'status must not launch login or a task')
})

test('spawn throwing synchronously still returns a cancellable handle and exactly one safe callback', async () => {
  const f = setup({ throwSpawn: true })
  const results = []
  const handle = f.load('claudeLogin').startClaudeLogin(program, f.cwd, (...args) => results.push(args))
  handle.stop()
  await tick()
  assert.equal(results.length, 1)
  assert.equal(results[0][0], false)
  assert.doesNotMatch(results[0][1], /token/)
  assert.equal((await f.load('claudeLogin').getClaudeAuthStatus(program, f.cwd)).state, 'unknown')
})

test('double-clicks and multiple chat windows join one native login and all can cancel', async () => {
  const f = setup()
  const api = f.load('claudeLogin')
  const results = []
  const first = api.startClaudeLogin(program, f.cwd, (...args) => results.push(['a', ...args]))
  const second = api.startClaudeLogin(program, f.cwd, (...args) => results.push(['b', ...args]))
  assert.equal(first, second)
  assert.equal(f.children.length, 1)
  second.stop()
  await tick()
  assert.equal(results.length, 2)
  assert.ok(results.every((row) => row[1] === false))
  f.finish(f.children[0], '')
  api.startClaudeLogin(program, f.cwd, () => {})
  assert.equal(f.children.length, 2)
  f.finish(f.children[1], '')
})

test('native auth commands strip project cwd and aliases from PATH, including alternate chat cwd', () => {
  const f = setup({ env: { PATH: '.:relative:/project:/alias:/other-project:/usr/local/bin' }, files: [['/usr/local/bin/claude', 'native'], ['/other-project', []]], links: [['/alias', '/project']] })
  f.load('claudeLogin').startClaudeLogin(program, '/other-project', () => {})
  const env = spawnCalls(f)[0][3].env
  assert.deepEqual(env.PATH.split(':').filter((directory) => ['/project', '/alias', '/other-project', '.', 'relative'].includes(directory)), [])
  f.finish(f.children[0], '')
})

for (const env of [
  { ANTHROPIC_BASE_URL: 'https://gateway.example/api' },
  { ANTHROPIC_BASE_URL: 'http://api.anthropic.com' },
  { ANTHROPIC_BASE_URL: 'https://api.anthropic.com.evil' },
  { ANTHROPIC_API_KEY: 'PRIVATE_INHERITED_KEY' },
  { ANTHROPIC_AUTH_TOKEN: 'PRIVATE_INHERITED_TOKEN' },
  { CLAUDE_CODE_USE_BEDROCK: '1' },
  { CLAUDE_CODE_USE_VERTEX: 'true' },
  { CLAUDE_CODE_USE_FOUNDRY: '1' }
]) test('route or API-key failure is not first-party logout evidence: ' + Object.keys(env)[0] + '=' + (Object.keys(env)[0].includes('KEY') || Object.keys(env)[0].includes('TOKEN') ? '[inherited]' : Object.values(env)[0]), async () => {
  const f = setup({ env })
  const promise = f.load('claudeLogin').getClaudeAuthStatus(program, f.cwd)
  f.finish(f.children[0], JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }), 1)
  const result = await promise
  assert.equal(result.state, 'unknown')
  assert.doesNotMatch(result.message, /PRIVATE|gateway\.example/)
})

test('login refuses installation aliases and Node JS entries that resolve into project cwd', async () => {
  const f = setup({ files: [['/project/claude', 'native'], ['/usr/local/bin/node', 'native'], ['/project/cli.js', 'JS']], links: [['/usr/local/bin/claude', '/project/claude']] })
  const api = f.load('claudeLogin')
  const results = []
  api.startClaudeLogin(program, f.cwd, (...args) => results.push(args))
  api.startClaudeLogin({ executable: '/usr/local/bin/node', args: ['/project/cli.js'] }, f.cwd, (...args) => results.push(args))
  await tick()
  assert.equal(results.length, 2)
  assert.ok(results.every(([success]) => success === false))
  assert.equal(f.children.length, 0)
})
