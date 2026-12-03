'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const vm = require('node:vm')
const code = require('./compile-driver.cjs')()
function fixture(platform = 'linux', env = {}, available = () => true) {
  const calls = []
  let onData, onExit
  const terminal = {
    write: (data) => calls.push(['write', data]), resize: (cols, rows) => calls.push(['resize', cols, rows]),
    kill: () => calls.push(['kill']),
    onData: (fn) => { onData = fn; return { dispose: () => calls.push(['disposeData']) } },
    onExit: (fn) => { onExit = fn; return { dispose: () => calls.push(['disposeExit']) } }
  }
  const exports = {}
  const context = { exports, process: { platform, env }, require: (name) => {
    if (name === '@lydell/node-pty') return { spawn: (...args) => { calls.push(['spawn', ...args]); return terminal } }
    if (name === 'node:fs') return {
      constants: { F_OK: 0, X_OK: 1 }, accessSync(file) { if (!available(file)) throw Error('missing') },
      statSync: (file) => ({ isFile: () => available(file), isDirectory: () => file === '/project; echo UNSAFE' })
    }
    if (name === 'node:path') return path
    throw Error(`Unexpected module ${name}`)
  } }
  vm.runInNewContext(code, context)
  return { open: exports.openPty, calls, data: (data) => onData(data), exit: (exitCode) => onExit({ exitCode }) }
}
const cwd = '/project; echo UNSAFE'
test('Linux uses literal inherited absolute login/interactive shell and cwd; never injects a command', () => {
  const f = fixture('linux', { SHELL: '/opt/user/fish', PATH: '/custom/path', LANG: 'zh_CN.UTF-8', HTTP_PROXY: 'http://localhost:1', SSH_AUTH_SOCK: '/tmp/agent', SECRET_TEST: 'inherited', UNDEFINED: undefined })
  f.open('one', cwd, 80, 24, () => {}, () => {})
  assert.equal(f.calls.length, 1)
  const [, shell, args, options] = f.calls[0]
  assert.equal(shell, '/opt/user/fish')
  assert.equal(JSON.stringify(args), JSON.stringify(['-l', '-i']))
  assert.equal(options.cwd, cwd)
  assert.equal(options.env.PATH, '/custom/path')
  assert.equal(options.env.SSH_AUTH_SOCK, '/tmp/agent')
  assert.equal(options.env.HTTP_PROXY, 'http://localhost:1')
  assert.equal(options.env.SECRET_TEST, 'inherited')
  assert.equal(options.env.TERM, 'xterm-256color')
  assert.equal('UNDEFINED' in options.env, false)
})
test('Mac defaults to system zsh and preserves TERM', () => {
  const f = fixture('darwin', { TERM: 'screen-256color' })
  f.open('mac', cwd, 90, 30, () => {}, () => {})
  assert.equal(f.calls[0][1], '/bin/zsh')
  assert.equal(f.calls[0][3].env.TERM, 'screen-256color')
})
test('relative or missing Unix SHELL is not PATH searched or interpreted', () => {
  for (const shell of ['bash -c touch /tmp/pwned', '/missing/bash']) {
    const f = fixture('linux', { SHELL: shell }, (file) => file === '/bin/bash')
    f.open('fallback', cwd, 80, 24, () => {}, () => {})
    assert.equal(f.calls[0][1], '/bin/bash')
  }
})
test('Windows ignores PATH/ComSpec and uses only the inherited system root', () => {
  const f = fixture('win32', { SystemRoot: 'D:\\Windows', ComSpec: 'C:\\attacker\\cmd.exe', PATH: 'C:\\attacker' })
  f.open('win', cwd, 80, 24, () => {}, () => {})
  assert.equal(f.calls[0][1], 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(JSON.stringify(f.calls[0][2]), JSON.stringify(['-NoLogo', '-NoExit']))
  assert.equal(f.calls.length, 1)
})
test('Windows fallback cmd disables AutoRun; relative SystemRoot cannot hijack executable', () => {
  const f = fixture('win32', { SystemRoot: 'evil' }, (file) => file.endsWith('cmd.exe'))
  f.open('win', cwd, 80, 24, () => {}, () => {})
  assert.equal(f.calls[0][1], 'C:\\Windows\\System32\\cmd.exe')
  assert.equal(JSON.stringify(f.calls[0][2]), JSON.stringify(['/D']))
})
test('data, write, resize, idempotent kill and once-only exit', () => {
  const f = fixture()
  const data = [], exits = []
  const p = f.open('one', cwd, 80, 24, (s) => data.push(s), (code) => exits.push(code))
  f.data('你好\x1b[31m')
  p.write('a\rb\x03'); p.resize(120, 40); p.kill(); p.kill()
  f.exit(7); f.exit(8); f.data('late'); p.write('late'); p.resize(1, 1); p.kill()
  assert.deepEqual(data, ['你好\x1b[31m'])
  assert.deepEqual(exits, [7])
  assert.equal(f.calls.filter((c) => c[0] === 'kill').length, 1)
  assert.equal(f.calls.filter((c) => c[0] === 'write').length, 1)
  assert.equal(f.calls.filter((c) => c[0] === 'resize').length, 1)
})
test('reject invalid directory, id and sizes before native spawn', () => {
  const f = fixture()
  for (const [id, directory, cols, rows] of [['', cwd, 80, 24], ['x', 'relative', 80, 24], ['x', '/missing', 80, 24], ['x', cwd, 0, 24], ['x', cwd, 80, Infinity], ['x', cwd, 1.5, 24], ['x', cwd, 1001, 24]]) {
    assert.throws(() => f.open(id, directory, cols, rows, () => {}, () => {}))
  }
  assert.equal(f.calls.length, 0)
})
