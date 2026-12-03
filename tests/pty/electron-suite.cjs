'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { app } = require('electron')
const { openPty } = require('./terminalPty.cjs')
const clean = (data) => data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\r/g, '').replace(/\n/g, '\r\n')
let active
function session(id, cols = 80, rows = 24) {
  let output = '', exitCode, exitCount = 0
  const pty = openPty(id, process.env.DESKCODE_PTY_CWD, cols, rows, (data) => { output += data }, (code) => { exitCode = code; exitCount++ })
  active = pty
  return {
    pty, output: () => clean(output), exit: () => exitCode, count: () => exitCount,
    async wait(predicate) {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        if (predicate(clean(output), exitCode)) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw Error(`Timed out: ${JSON.stringify(clean(output))}; exit=${exitCode}`)
    }
  }
}
app.whenReady().then(async () => {
  const resources = path.dirname(app.getAppPath())
  const resolvedWrapper = require.resolve('@lydell/node-pty')
  const resolvedPlatform = require.resolve('@lydell/node-pty-linux-x64')
  const resolvedNative = Object.keys(require.cache).find((file) => file.endsWith('/prebuilds/linux-x64/pty.node'))
  assert.ok(resolvedNative, 'the actual native addon was not loaded')
  for (const file of [resolvedWrapper, resolvedPlatform, resolvedNative]) {
    assert.ok(file.startsWith(path.join(resources, 'node_modules', '@lydell') + path.sep), `Project dependency fallback: ${file}`)
    assert.ok(!file.includes('/home/ubuntu/deskcode/node_modules/'))
  }
  assert.ok(app.getAppPath().endsWith('app.asar'))
  assert.equal(process.env.DESKCODE_PTY_SENTINEL, '环境继承_OK')
  const s = session('smoke')
  await s.wait((data) => /[$#] /.test(data))
  s.pty.write("printf '\\nPTY_ENV:%s\\n' \"$DESKCODE_PTY_SENTINEL\"; printf 'PTY_CWD:%s\\n' \"$PWD\"; test -t 0 && test -t 1 && printf 'PTY_IS_TTY\\n'; case $- in *i*) printf 'PTY_INTERACTIVE\\n';; esac; shopt -q login_shell && printf 'PTY_LOGIN\\n'\r")
  await s.wait((data) => data.includes('\r\nPTY_LOGIN\r\n'))
  assert.ok(s.output().includes('\r\nPTY_ENV:环境继承_OK\r\n'))
  assert.ok(s.output().includes(`\r\nPTY_CWD:${process.env.DESKCODE_PTY_CWD}\r\n`))
  assert.ok(s.output().includes('\r\nPTY_IS_TTY\r\n'))
  assert.ok(s.output().includes('\r\nPTY_INTERACTIVE\r\n'))
  s.pty.resize(113, 37)
  s.pty.write("printf '\\nPTY_SIZE:'; stty size\r")
  await s.wait((data) => data.includes('\r\nPTY_SIZE:37 113\r\n'))
  // User input may be multiline, Unicode, ANSI/fullscreen, or interrupts; the driver forwards it verbatim.
  s.pty.write("printf '\\nPTY_MULTI_1\\n'\nprintf 'PTY_UNICODE:中文🚀\\n'\r")
  await s.wait((data) => data.includes('\r\nPTY_UNICODE:中文🚀\r\n'))
  s.pty.write("sleep 30\r")
  await new Promise((resolve) => setTimeout(resolve, 150))
  s.pty.write('\x03')
  s.pty.write("printf '\\nPTY_INTERRUPT_OK\\n'\r")
  await s.wait((data) => data.includes('\r\nPTY_INTERRUPT_OK\r\n'))
  s.pty.write('exit 7\r')
  await s.wait((_, code) => code === 7)
  s.pty.write('ignored'); s.pty.resize(80, 24); s.pty.kill(); s.pty.kill()
  assert.equal(s.count(), 1)
  const k = session('kill')
  await k.wait((data) => /[$#] /.test(data))
  k.pty.kill(); k.pty.kill()
  await k.wait((_, code) => code !== undefined)
  assert.equal(k.count(), 1)
  const report = {
    success: true, electron: process.versions.electron, node: process.versions.node, napi: process.versions.napi,
    appPath: app.getAppPath(), resolvedWrapper, resolvedPlatform, resolvedNative,
    checks: ['isolated app.asar native resolution', 'real TTY', 'login interactive shell', 'literal cwd with shell metacharacters', 'inherited Unicode environment', 'write/multiline/Unicode', 'resize 113x37', 'Ctrl-C', 'exit code 7 once', 'idempotent kill', 'post-exit no-op'],
    output: s.output()
  }
  fs.writeFileSync(process.env.DESKCODE_PTY_SMOKE_REPORT, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
  app.exit(0)
}).catch((error) => {
  console.error(error)
  try { active?.kill() } catch {}
  app.exit(1)
})
