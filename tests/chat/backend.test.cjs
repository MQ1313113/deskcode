'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const output = require('./compile.cjs')
const programFile = path.join(output, 'main/chatProgram.js')
const { validateChatSettings, validateChatText, resolveChatProgram, npmShimTarget } = require(programFile)
const { ChatStore, CHAT_LIMITS } = require(path.join(output, 'main/chatStore.js'))
const { ChatScreen } = require(path.join(output, 'main/chatScreen.js'))
const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), 'desk-chat-'))
const id = () => crypto.randomUUID()
const shim = (target = 'node_modules\\@fixture\\tool\\bin\\cli.js') => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*\r\n`
function foreign(platform, files = new Map(), env = {}) {
  const exports = {}
  const calls = []
  const context = { exports, Buffer, process: { platform, env }, require(name) {
    if (name === 'node:fs') return {
      constants: { F_OK: 0, X_OK: 1 },
      statSync(file) { calls.push(['stat', file]); if (!files.has(file)) throw Error('ENOENT'); return { isFile: () => !Array.isArray(files.get(file)) } },
      lstatSync(file) { if (!files.has(file)) throw Error('ENOENT'); return { isFile: () => !Array.isArray(files.get(file)), isSymbolicLink: () => false, size: String(files.get(file)).length } },
      readFileSync(file) { calls.push(['read', file]); return files.get(file) }, realpathSync: (file) => file,
      accessSync(file) { if (!files.has(file)) throw Error('ENOENT') }, readdirSync(file) { return files.get(file) || [] }
      , openSync: (file) => file, closeSync() {}, readSync(file, buffer) { const text = Buffer.from(files.get(file) || ''); text.copy(buffer); return Math.min(text.length, buffer.length) }
    }
    if (name === 'node:path') return path
    if (name === 'node:os') return { homedir: () => platform === 'win32' ? 'C:\\Users\\Me' : '/Users/me' }
    throw Error(name)
  } }
  vm.runInNewContext(fs.readFileSync(programFile, 'utf8'), context)
  return { ...exports, calls }
}

test('only literal executable + argv; shell, wrappers, controls and credential args rejected', () => {
  for (const file of ['bash', '/bin/sh', 'C:\\Windows\\cmd.exe', 'pwsh', 'npm', 'npx', 'wsl', 'ssh', 'evil.bat', 'tool\u001b']) assert.throws(() => validateChatSettings(file, []))
  assert.throws(() => validateChatSettings('tool', ['--api-key', 'never-save']))
  assert.throws(() => validateChatSettings('tool', ['arg\ncommand']))
  const safe = validateChatSettings('/opt/Tool With Spaces/tool', ['--label', '$(touch NO); & | <>'])
  assert.equal(safe.args[1], '$(touch NO); & | <>')
  assert.throws(() => resolveChatProgram({ executable: 'relative/tool', args: [] }))
  assert.throws(() => resolveChatProgram({ executable: process.execPath, args: ['-e', 'process.exit()'] }))
  const directory = temporary()
  try {
    const file = path.join(directory, 'looks-like-tool'); fs.writeFileSync(file, '#!/usr/bin/env bash\nexec bash\n', { mode: 0o700 })
    assert.throws(() => resolveChatProgram({ executable: file, args: [] }), /shell 脚本/)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('chat text refuses dangerous control bytes and permits literal shell-looking ordinary prose', () => {
  assert.equal(validateChatText('请解释 $(echo x); rm -rf / # 只是文本'), '请解释 $(echo x); rm -rf / # 只是文本')
  assert.equal(validateChatText('第一行\n第二行'), '第一行\n第二行')
  for (const text of ['', '\x03', 'a\rwhoami', '\x1b[201~yes\r', 'x\x7f', '\t', 'a\u0085b', 'a\u2028b', 'x'.repeat(32769)]) assert.throws(() => validateChatText(text))
})

test('standard npm shim is parsed but never executed; mutations and traversal are refused', () => {
  assert.equal(npmShimTarget(shim()), 'node_modules\\@fixture\\tool\\bin\\cli.js')
  for (const text of [shim() + 'echo evil\r\n', shim().replace('SETLOCAL', 'echo evil'), shim('node_modules\\@fixture\\tool\\..\\evil.js'), shim('node_modules\\@fixture\\tool\\bin\\a&evil.js'), shim().replace('node.exe', 'cmd.exe')]) assert.throws(() => npmShimTarget(text))
})

test('Windows npm .cmd resolves into real installed Node + manifest-confirmed absolute JS entry', () => {
  const root = 'C:\\Users\\Me\\AppData\\Roaming\\npm'
  const bin = root + '\\node_modules\\@fixture\\tool\\bin\\cli.js'
  const files = new Map([[root + '\\tool.cmd', shim()], [bin, '#!/usr/bin/env node'], [root + '\\node_modules\\@fixture\\tool', []], [root + '\\node_modules\\@fixture\\tool\\package.json', JSON.stringify({ name: '@fixture/tool', bin: { tool: 'bin/cli.js' } })], ['C:\\Node\\node.exe', 'native']])
  const f = foreign('win32', files, { Path: root + ';C:\\Node', ComSpec: 'C:\\Evil\\cmd.exe' })
  const result = f.resolveChatProgram({ executable: 'tool', args: ['--ordinary'] })
  assert.equal(result.executable, 'C:\\Node\\node.exe')
  assert.deepEqual(Array.from(result.args), [bin, '--ordinary'])
  assert.equal(f.calls.some(([, file]) => /cmd\.exe/.test(file)), false)
  files.set(root + '\\node_modules\\@fixture\\tool\\package.json', JSON.stringify({ name: '@fixture/tool', bin: { other: 'bin/cli.js' } }))
  assert.throws(() => f.resolveChatProgram({ executable: 'tool.cmd', args: [] }), /bin/)
})

test('Mac GUI PATH adds bounded NVM groups and keeps tool shebang Node in the same group', () => {
  const root = '/Users/me/.nvm/versions/node'
  const files = new Map([[root, ['v22.3.0', 'v20.1.0', 'invalid']], [root + '/v22.3.0/bin/tool', 'executable']])
  const f = foreign('darwin', files, { PATH: '/usr/bin:/bin' })
  const result = f.resolveChatProgram({ executable: 'tool', args: [] })
  assert.equal(result.executable, root + '/v22.3.0/bin/tool')
  const env = f.chatEnvironment(result.executable)
  assert.equal(env.PATH.split(':')[0], root + '/v22.3.0/bin')
  assert.equal(f.calls.filter(([kind]) => kind === 'read').length, 0, 'No profiles or credentials read')
})

test('history is per-task, searchable, bounded, redacted, atomic and reloadable without raw terminal', () => {
  const directory = temporary(), a = id(), b = id()
  try {
    const store = new ChatStore(directory)
    store.append(a, 'user', '中文需求一'); store.append(b, 'output', 'answer-two')
    store.append(a, 'output', 'password=DO_NOT_SAVE api_key=KEY_DO_NOT_SAVE\x1b[31m')
    for (let n = 0; n < 800; n++) store.append(b, 'output', String(n) + '测'.repeat(1024))
    store.flush()
    const disk = fs.readFileSync(path.join(directory, 'chat-v1.json'), 'utf8')
    assert.ok(!disk.includes('DO_NOT_SAVE'))
    assert.ok(!disk.includes('\\u001b'))
    assert.ok(Buffer.byteLength(disk) < CHAT_LIMITS.fileBytes)
    assert.ok(store.entries(b).length <= CHAT_LIMITS.taskEntries)
    assert.ok(store.entries(b).reduce((n, e) => n + Buffer.byteLength(e.text) + 128, 0) <= CHAT_LIMITS.taskBytes)
    const reloaded = new ChatStore(directory)
    assert.equal(reloaded.search('中文', new Set([a]))[0].id, a)
    assert.equal(reloaded.search('中文', new Set([b])).length, 0)
    reloaded.remove(a); assert.equal(reloaded.entries(a).length, 0)
    assert.deepEqual(fs.readdirSync(directory), ['chat-v1.json'])
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('malformed or symlink history is preserved instead of silently overwritten', () => {
  const directory = temporary()
  try {
    const file = path.join(directory, 'chat-v1.json'); fs.writeFileSync(file, '{invalid')
    const store = new ChatStore(directory)
    assert.throws(() => store.append(id(), 'user', 'x'), /原文件已保留/)
    assert.equal(fs.readFileSync(file, 'utf8'), '{invalid')
    fs.unlinkSync(file); const target = path.join(directory, 'target'); fs.writeFileSync(target, 'do not touch'); fs.symlinkSync(target, file)
    const symlink = new ChatStore(directory); assert.throws(() => symlink.settings()); assert.equal(fs.readFileSync(target, 'utf8'), 'do not touch')
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('headless emulation records genuine readable Chinese, ANSI cursor overwrite, wrapped text and no OSC secrets', async () => {
  const directory = temporary(), task = id(), store = new ChatStore(directory), screen = new ChatScreen(task, store, 30, 10)
  try {
    screen.feed('\x1b]52;c;SECRET_CLIPBOARD\x07\x1b[31m你好，这是实际工具输出。\x1b[0m\r\n进度 10%\r\x1b[2K完成 100%\r\n')
    await screen.flush()
    const text = store.entries(task).map((e) => e.text).join('\n')
    assert.match(text, /你好，这是实际工具输出/)
    assert.match(text, /完成 100%/); assert.ok(!text.includes('进度 10%')); assert.ok(!text.includes('SECRET_CLIPBOARD')); assert.ok(!text.includes('\x1b'))
    await screen.beforeMessage(); store.append(task, 'user', '下一条')
    screen.feed('第二轮的真实回复\r\n'); await screen.flush()
    assert.equal(store.entries(task).filter((e) => e.kind === 'output').at(-1).text.trim(), '第二轮的真实回复')
  } finally { await screen.finish(); store.flush(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('native editing is never persisted and capture resumes in same tool process at next explicit send', async () => {
  const directory = temporary(), task = id(), store = new ChatStore(directory), screen = new ChatScreen(task, store, 80, 24)
  try {
    screen.feed('登录提示\r\n'); await screen.flush()
    screen.nativeInput('SUPER_PRIVATE'); screen.feed('SUPER_PRIVATE'); await screen.flush()
    assert.ok(!store.entries(task).some((e) => e.text.includes('SUPER_PRIVATE')))
    await screen.beforeMessage(); screen.feed('\r\n下一条回复还在同一个程序\r\n'); await screen.flush()
    const text = store.entries(task).map((e) => e.text).join('\n')
    assert.ok(!text.includes('SUPER_PRIVATE')); assert.match(text, /下一条回复还在同一个程序/)
    screen.nativeInput('\x1b[A'); screen.nativeInput('\r'); screen.feed('箭头确认后的真实输出\r\n'); await screen.flush()
    assert.ok(store.entries(task).some((e) => e.text.includes('箭头确认后的真实输出')))
  } finally { await screen.finish(); store.flush(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('alternate-screen repeated redraws update one real output entry, not an unbounded frame log', async () => {
  const directory = temporary(), task = id(), store = new ChatStore(directory), screen = new ChatScreen(task, store, 80, 24)
  try {
    screen.feed('\x1b[?1049h')
    for (let n = 0; n < 200; n++) { screen.feed(`\x1b[H\x1b[2J运行中的真实内容 ${n}`); await screen.flush() }
    const entries = store.entries(task)
    assert.equal(entries.length, 1); assert.equal(entries[0].text.trim(), '运行中的真实内容 199')
    assert.equal(screen.bracketedPaste, false); screen.feed('\x1b[?2004h'); await screen.flush(); assert.equal(screen.bracketedPaste, true)
  } finally { await screen.finish(); store.flush(); fs.rmSync(directory, { recursive: true, force: true }) }
})
