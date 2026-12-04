'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fixture = require('./discovery-support.cjs')
const spawnCalls = (f) => f.calls.filter(([kind]) => kind === 'spawn')

for (const [name, install, text, extra] of [
  ['native ~/.local/bin', '/Users/me/.local/bin/claude', 'native', []],
  ['Apple Silicon Homebrew', '/opt/homebrew/bin/claude', 'native', []],
  ['Intel Homebrew', '/usr/local/bin/claude', 'native', []],
  ['npm global', '/Users/me/.npm-global/bin/claude', '#!/usr/bin/env node\n', []],
  ['Volta', '/Users/me/.volta/bin/claude', 'native', []],
  ['NVM', '/Users/me/.nvm/versions/node/v22.3.0/bin/claude', '#!/usr/bin/env node\n', [
    ['/Users/me/.nvm/versions/node', ['v22.3.0', 'v20.1.0', 'bad']],
    ['/Users/me/.nvm/versions/node/v22.3.0/bin', []]
  ]]
]) test('GUI Mac auto-discovers ' + name + ' without shell or user arguments', async () => {
  const directory = install.slice(0, install.lastIndexOf('/'))
  const f = fixture({ files: [[directory, []], [install, text], ...extra], onSpawn(child) { f.finish(child) } })
  const result = await f.load('claudeDiscovery').discoverClaude()
  assert.equal(result.executable, install)
  assert.equal(result.args.length, 0)
  const [call] = spawnCalls(f)
  assert.equal(spawnCalls(f).length, 1)
  assert.deepEqual(call[2], ['--version'])
  assert.equal(call[3].shell, false)
  assert.equal(call[3].cwd, directory)
  if (name === 'NVM') assert.equal(call[3].env.PATH.split(':')[0], directory)
  assert.equal(f.calls.some(([kind]) => kind === 'read'), false, 'No profile or credential reads')
})

test('PATH cannot execute cwd, absolute aliases of cwd, relative paths or shell wrappers', async () => {
  const f = fixture({ env: { PATH: '.:relative:/project:/alias:/evil:/opt/homebrew/bin' },
    files: [['/project/claude', 'native'], ['/evil', []], ['/evil/claude', '#!/bin/sh\nexit 0'], ['/opt/homebrew/bin/claude', 'native']],
    links: [['/alias', '/project']], onSpawn(child) { f.finish(child) } })
  const program = await f.load('claudeDiscovery').discoverClaude()
  assert.equal(program.executable, '/opt/homebrew/bin/claude')
  assert.deepEqual(spawnCalls(f).map((c) => c[1]), ['/opt/homebrew/bin/claude'])
})

test('a wrong first PATH tool does not shadow later real Claude Code', async () => {
  const f = fixture({ env: { PATH: '/fake:/usr/local/bin' }, files: [['/fake', []], ['/fake/claude', 'native'], ['/usr/local/bin/claude', 'native']],
    onSpawn(child, file) { f.finish(child, file.startsWith('/fake') ? 'claude version 2.1.335\n' : undefined) } })
  assert.equal((await f.load('claudeDiscovery').discoverClaude()).executable, '/usr/local/bin/claude')
  assert.equal(spawnCalls(f).length, 2)
})

test('strict version marker rejects spoofing, multiline, escapes, whitespace and unrelated programs', () => {
  const { isClaudeVersion } = fixture().load('claudeDiscovery')
  for (const text of ['2.1.335 (Claude Code)', '2.1.335 (Claude Code)\n', '2.1.335 (Claude Code)\r\n', '2.2.0-beta.1 (Claude Code)\n']) assert.equal(isClaudeVersion(text), true, text)
  for (const text of ['claude 2.1.335', '2.1.335', '2.1.335 (Claude Code)\n\n', ' 2.1.335 (Claude Code)', '2.1.335 (claude code)', 'bad\n2.1.335 (Claude Code)', '2.1.335 (Claude Code)\nmalicious', '\x1b[32m2.1.335 (Claude Code)', '2.1.335 (Claude Code)\r']) assert.equal(isClaudeVersion(text), false, text)
})

test('failed discovery is never negatively cached; installation and explicit retry work', async () => {
  const f = fixture({ onSpawn(child) { f.finish(child) } })
  const api = f.load('claudeDiscovery')
  await assert.rejects(api.discoverClaude(), /未找到/)
  f.files.set('/usr/local/bin/claude', 'native')
  const program = await api.discoverClaude()
  assert.equal(program.executable, '/usr/local/bin/claude')
  program.args.push('MUTATION')
  assert.equal((await api.discoverClaude()).args.length, 0)
  assert.equal(spawnCalls(f).length, 1)
  api.invalidateClaudeDiscovery()
  await api.discoverClaude()
  assert.equal(spawnCalls(f).length, 2)
  f.expire(30_001)
  await api.discoverClaude()
  assert.equal(spawnCalls(f).length, 3)
})

test('concurrent discovery coalesces one probe and returns independent argv', async () => {
  const f = fixture({ files: [['/usr/local/bin/claude', 'native']] })
  const api = f.load('claudeDiscovery')
  const a = api.discoverClaude(), b = api.discoverClaude()
  assert.equal(f.children.length, 1)
  f.finish(f.children[0])
  const [first, second] = await Promise.all([a, b])
  first.args.push('changed')
  assert.equal(second.args.length, 0)
})

test('expired/missing successful executable retries rather than serving stale installation', async () => {
  const f = fixture({ files: [['/usr/local/bin/claude', 'native']], onSpawn(child) { f.finish(child) } })
  const api = f.load('claudeDiscovery')
  await api.discoverClaude()
  f.files.delete('/usr/local/bin/claude')
  assert.equal((await api.detectClaude()).available, false)
  f.files.set('/opt/homebrew/bin/claude', 'native')
  assert.equal((await api.detectClaude()).available, true)
})

test('a cold-starting desktop CLI still has time to return its version', async () => {
  const f = fixture({ files: [['/usr/local/bin/claude', 'native']] })
  const pending = f.load('claudeDiscovery').detectClaude()
  f.expire(3500)
  assert.equal(f.calls.some(([kind]) => kind === 'killGroup'), false)
  f.finish(f.children[0])
  assert.equal((await pending).available, true)
})

for (const failure of ['stdout flood', 'stderr flood', 'timeout', 'nonzero', 'spawn error']) test('bounded probe handles ' + failure + ' without leaking output', async () => {
  const f = fixture({ files: [['/usr/local/bin/claude', 'native']] })
  const promise = f.load('claudeDiscovery').detectClaude()
  const child = f.children[0]
  if (failure === 'stdout flood') child.stdout.emit('data', Buffer.alloc(4097, 'x'))
  if (failure === 'stderr flood') child.stderr.emit('data', Buffer.alloc(4097, 'x'))
  if (failure === 'timeout') f.expire(6000)
  if (failure === 'nonzero') f.finish(child, '2.1.335 (Claude Code)\n', 1)
  if (failure === 'spawn error') child.emit('error', Error('SECRET_AUTH_URL'))
  const result = await promise
  assert.equal(result.available, false)
  assert.ok(!result.message.includes('SECRET_AUTH_URL'))
  assert.equal(f.timers.size, 0)
  if (/flood|timeout/.test(failure)) assert.ok(f.calls.some(([kind, pid, signal]) => kind === 'killGroup' && pid === -child.pid && signal === 'SIGKILL'))
})

test('automatic launch excludes interpreter injection controls but preserves provider routing', () => {
  const names = ['NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'ZDOTDIR', 'LD_PRELOAD', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'ELECTRON_RUN_AS_NODE']
  const env = { ...Object.fromEntries(names.map(name => [name, 'test-marker'])), HTTPS_PROXY: 'http://127.0.0.1:80', ANTHROPIC_BASE_URL: 'https://route.invalid' }
  const f = fixture({ env })
  const result = f.load('claudeDiscovery').claudeEnvironment('/usr/local/bin/claude', f.cwd)
  for (const name of names) assert.equal(result[name], undefined)
  assert.equal(result.HTTPS_PROXY, env.HTTPS_PROXY)
  assert.equal(result.ANTHROPIC_BASE_URL, env.ANTHROPIC_BASE_URL)
})

test('discovery inherits gateway and proxy routes unchanged, never sends a model request', async () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:8080', ALL_PROXY: 'socks5://127.0.0.1:1080', NO_PROXY: 'localhost', ANTHROPIC_BASE_URL: 'https://gateway.example/api', ANTHROPIC_API_KEY: 'inherited-not-read-from-disk' }
  const f = fixture({ env, files: [['/usr/local/bin/claude', 'native']], onSpawn(child) { f.finish(child) } })
  await f.load('claudeDiscovery').detectClaude()
  for (const [key, value] of Object.entries(env)) assert.equal(spawnCalls(f)[0][3].env[key], value)
  assert.deepEqual(spawnCalls(f)[0][2], ['--version'])
})

test('env-node metadata probe cannot resolve Node from cwd or its absolute alias', async () => {
  const f = fixture({ env: { PATH: '.:relative:/project:/alias:/usr/local/bin' }, files: [['/usr/local/bin/claude', '#!/usr/bin/env node\n']], links: [['/alias', '/project']], onSpawn(child) { f.finish(child) } })
  await f.load('claudeDiscovery').discoverClaude()
  const env = spawnCalls(f)[0][3].env
  for (const directory of ['.', 'relative', '/project', '/alias']) assert.equal(env.PATH.split(':').includes(directory), false)
})

test('explicit retry while probe is running cannot repopulate cache with the stale flight', async () => {
  const f = fixture({ files: [['/usr/local/bin/claude', 'native'], ['/opt/homebrew/bin/claude', 'native']] })
  const api = f.load('claudeDiscovery')
  const old = api.discoverClaude()
  api.invalidateClaudeDiscovery()
  const fresh = api.discoverClaude()
  assert.equal(f.children.length, 2)
  f.finish(f.children[1])
  await fresh
  f.finish(f.children[0])
  await old
  await api.discoverClaude()
  assert.equal(f.children.length, 2)
})

test('an installation-looking symlink may not target a cwd-local executable', async () => {
  const f = fixture({ files: [['/project/claude', 'native']], links: [['/usr/local/bin/claude', '/project/claude']] })
  const result = await f.load('claudeDiscovery').detectClaude()
  assert.equal(result.available, false)
  assert.equal(f.children.length, 0)
})
