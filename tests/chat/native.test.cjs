'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const output = require('./compile.cjs')
const { openProgramPty } = require(path.join(output, 'main/terminalPty.js'))
const { ChatStore } = require(path.join(output, 'main/chatStore.js'))
const { ChatScreen } = require(path.join(output, 'main/chatScreen.js'))
const { chatEnvironment, resolveChatProgram } = require(path.join(output, 'main/chatProgram.js'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, message, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await sleep(15) }
  throw Error('Timeout: ' + message)
}

test('real direct PTY: Chinese multiline actual program output, literal shell-looking text and no stale writes', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-chat-native-'))
  const id = crypto.randomUUID(), store = new ChatStore(directory), screen = new ChatScreen(id, store, 90, 24)
  let pty, exitCode
  try {
    const program = resolveChatProgram({ executable: process.execPath, args: [path.join(__dirname, 'fixture-tool.cjs')] })
    pty = openProgramPty(id, directory, 90, 24, program.executable, program.args, chatEnvironment(program.executable), (data) => screen.feed(data), (code) => { exitCode = code })
    await until(async () => { await screen.flush(); return screen.bracketedPaste }, 'real CLI bracketed-paste enable')
    await screen.beforeMessage()
    const payload = '真实中文第一行\n第二行 $(touch SHOULD_NOT_EXIST); & |'
    pty.write('\x1b[200~' + payload + '\x1b[201~')
    await sleep(40); pty.write('\r')
    const expected = '程序结果：' + [...payload].reverse().join('')
    await until(async () => { await screen.flush(); return store.entries(id).some((entry) => entry.text.includes(expected)) }, 'computed output from real child, not input echo')
    assert.equal(fs.existsSync(path.join(directory, 'SHOULD_NOT_EXIST')), false)
    assert.ok(!store.entries(id).some((entry) => entry.text.includes('\x1b')))
    pty.write('EXIT\r')
    await until(() => exitCode !== undefined, 'actual process exit')
    assert.equal(exitCode, 0)
    assert.throws(() => pty.write('NEVER_REPLAY\r'), /已退出/)
    await screen.finish(); store.flush()
    const loaded = new ChatStore(directory)
    assert.ok(loaded.entries(id).some((entry) => entry.text.includes(expected)))
  } finally {
    pty?.kill(); await screen.finish(); store.flush()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
