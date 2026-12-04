'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const output = require('./compile.cjs')
const { WORKBENCH_CHANNELS: CORE } = require(path.join(output, 'shared/terminal.js'))
const { CHAT_CHANNELS: CHAT } = require(path.join(output, 'shared/chat.js'))
const { ChatStore } = require(path.join(output, 'main/chatStore.js'))
const source = fs.readFileSync(path.join(output, 'main/workbench.js'), 'utf8')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-chat-ipc-'))
  const script = path.join(directory, 'literal-tool.js'); fs.writeFileSync(script, '// fixture; never executed in IPC unit test\n')
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  const calls = [], handlers = new Map(), ptys = new Map()
  let beginGate = Promise.resolve(), decision = 0
  class Store {
    tasks = ids.map((id) => ({ id, projectId: 'p', title: id, cwd: directory, terminalState: 'ready' }))
    async onboarding() {}
    list() { return { projects: [{ id: 'p', path: directory }], tasks: this.tasks, version: 'test' } }
    getTask(id) { const task = this.tasks.find((t) => t.id === id); if (!task) throw Error('任务不存在'); return task }
    taskDirectory(id) { return this.getTask(id).cwd }
    getProject() { return { path: directory } }
    markStarted(id) { this.getTask(id).terminalState = 'stopped'; calls.push(['markStarted', id]) }
    removeTask(id) { this.getTask(id); this.tasks = this.tasks.filter((t) => t.id !== id); calls.push(['removeTask', id]) }
  }
  class Artifacts {
    async begin(id) { calls.push(['begin', id]); await beginGate; calls.push(['baseline-ready', id]) }
    async finish(id) { calls.push(['finish', id]); await sleep(2); calls.push(['finished', id]) }
    async remove(id) { calls.push(['removeArtifacts', id]) }
    async dispose() { calls.push(['disposeArtifacts']) }
  }
  function pty(kind, args) {
    const id = args[0], onData = args.at(-2), onExit = args.at(-1)
    calls.push(['spawn', kind, ...args.slice(0, -2)])
    let exited = false
    const proc = {
      write(data) { if (exited) throw Error('exited'); calls.push(['write', id, data]); if (proc.exitOnWrite) proc.exit(9) },
      resize(c, r) { calls.push(['resize', id, c, r]) },
      kill() { calls.push(['kill', id]); proc.onKill?.(); if (proc.killData) onData(proc.killData); queueMicrotask(() => proc.exit(0)) },
      exit(code) { if (exited) return; exited = true; onExit(code) },
      data: onData
    }
    ptys.set(id, proc)
    return proc
  }
  const pageUrl = 'file:///desk/index.html'
  const mainFrame = { url: pageUrl }
  const webContents = { mainFrame, getURL: () => pageUrl, send: (...args) => calls.push(['emit', ...args]) }
  const window = { webContents, isDestroyed: () => false, isMinimized: () => false, show() {}, restore() {} }
  const exports = {}
  vm.runInNewContext(source, {
    exports, Buffer, console, setTimeout, clearTimeout,
    require(name) {
      if (name === 'electron') return {
        app: { getPath: () => directory, quit: () => calls.push(['quit']) },
        dialog: { showMessageBox: async () => ({ response: decision }) }, shell: {},
        ipcMain: { removeHandler: (channel) => handlers.delete(channel), handle: (channel, fn) => handlers.set(channel, fn) }
      }
      if (name === './workbenchStore') return { WorkbenchStore: Store, assertId: (id) => id }
      if (name === './artifactTracker') return { ArtifactTracker: Artifacts }
      if (name === './terminalPty') return { openPty: (...args) => pty('shell', args), openProgramPty: (...args) => pty('tool', args) }
      if (name === './oplog') return { oplog: (...args) => calls.push(['oplog', ...args]) }
      if (name.startsWith('./claude')) return require(path.join(output, 'main', name + '.js'))
      if (name.startsWith('./chat')) return require(path.join(output, 'main', name + '.js'))
      if (name.startsWith('../shared/')) return require(path.join(output, 'main', name + '.js'))
      return require(name)
    }
  })
  const wb = new exports.Workbench(window, pageUrl)
  const event = { sender: webContents, senderFrame: mainFrame }
  const invoke = (channel, ...args) => handlers.get(channel)(event, ...args)
  return {
    directory, script, ids, calls, ptys, wb, exports, invoke,
    invokeBad: (channel, ...args) => handlers.get(channel)({ sender: {}, senderFrame: mainFrame }, ...args),
    gate: (promise) => { beginGate = promise }, decision: (value) => { decision = value },
    configure: () => invoke(CHAT.configure, process.execPath, [script, '--literal', '$(touch nope); &']),
    async close() { await wb.shutdown(); fs.rmSync(directory, { recursive: true, force: true }) }
  }
}

test('select + native open are attach-only; activeId updates Extras directory and no automatic shell launch', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    assert.equal((await f.invoke(CHAT.select, a)).running, false)
    assert.equal(f.wb.getDirectories().projectPath, f.directory)
    assert.equal(f.wb.getDirectories().cwd, f.directory)
    assert.equal((await f.invoke(CORE.open, a, 80, 24)).running, false)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 0)
    await assert.rejects(f.invoke(CHAT.send, a, 'no silent start'), /直属工具未运行/)
    await assert.rejects(f.invokeBad(CHAT.start, a), /IPC/)
  } finally { await f.close() }
})

test('explicit tool start awaits artifact baseline, reserves against duplicate start, directly spawns literal argv', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure()
    let release; f.gate(new Promise((r) => { release = r }))
    const start = f.invoke(CHAT.start, a)
    await sleep(2)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 0)
    await assert.rejects(f.invoke(CHAT.start, a), /正在准备启动/)
    release(); assert.equal((await start).running, true)
    const spawn = f.calls.find(([kind]) => kind === 'spawn')
    assert.equal(spawn[1], 'tool'); assert.equal(spawn[6], fs.realpathSync(process.execPath))
    assert.equal(spawn[7].at(-1), '$(touch nope); &')
    assert.ok(f.calls.findIndex(([kind]) => kind === 'baseline-ready') < f.calls.findIndex(([kind]) => kind === 'spawn'))
    assert.equal((await f.invoke(CORE.open, a, 100, 40)).running, true)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 1)
  } finally { await f.close() }
})

test('chat sends only to live tool; multiline requires actual bracketed paste, paste and Enter are separate', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure(); await f.invoke(CHAT.start, a)
    await assert.rejects(f.invoke(CHAT.send, a, 'line1\nline2'), /bracketed paste/)
    for (const text of ['\x03', '\x1b[200~Y', 'a\rY']) await assert.rejects(f.invoke(CHAT.send, a, text), /控制字符/)
    f.ptys.get(a).data('\x1b[?2004h实际工具就绪\r\n')
    await f.invoke(CHAT.state, a)
    await f.invoke(CHAT.send, a, '第一行\n第二行 $(whoami)')
    const writes = f.calls.filter(([kind]) => kind === 'write')
    assert.deepEqual(writes.map((call) => call[2]), ['\x1b[200~第一行\n第二行 $(whoami)\x1b[201~', '\r'])
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 1)
    f.ptys.get(a).data('真实回复：已收到中文\r\n')
    const state = await f.invoke(CHAT.state, a)
    assert.ok(state.entries.some((e) => e.kind === 'user' && e.text.includes('第二行')))
    assert.ok(state.entries.some((e) => e.kind === 'output' && e.text.includes('真实回复')))
    f.ptys.get(a).exit(3)
    await assert.rejects(f.invoke(CHAT.send, a, 'never replay'), /已经退出/)
    assert.equal((await f.invoke(CORE.open, a, 80, 24)).running, false)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 1)
  } finally { await f.close() }
})

test('default native APIs are attach-only; advanced tools require explicit chat.start and stay isolated', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]
    assert.equal((await f.invoke(CORE.open, a, 80, 24)).running, false)
    assert.equal((await f.invoke(CORE.restart, a, 80, 24)).running, false)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 0)
    await assert.rejects(f.invoke(CORE.input, a, 'no implicit shell\r'), /未运行/)
    await assert.rejects(f.invoke(CHAT.send, a, 'no default PTY'), /直属工具未运行/)
    await f.invoke(CHAT.select, a)
    await f.configure()
    await f.invoke(CHAT.start, a)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').at(-1)[1], 'tool')
    await f.invoke(CORE.input, a, 'explicit advanced native input\r')
    await f.invoke(CORE.restart, a, 80, 24)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').at(-1)[1], 'tool')
    assert.equal(f.calls.filter(([kind]) => kind === 'write').length, 1)
  } finally { await f.close() }
})

test('process exit between paste and submit never sends Enter to another process or shell', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure(); await f.invoke(CHAT.start, a)
    f.ptys.get(a).exitOnWrite = true
    await assert.rejects(f.invoke(CHAT.send, a, 'one literal request'), /粘贴后退出/)
    assert.equal(f.calls.filter(([kind]) => kind === 'write').length, 1)
    assert.equal(f.calls.filter(([kind]) => kind === 'spawn').length, 1)
    await assert.rejects(f.invoke(CORE.input, a, 'late'), /未运行/)
  } finally { await f.close() }
})

test('restart waits previous artifact finish; remove clears artifacts, chat index and metadata, not cwd files', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure(); await f.invoke(CHAT.start, a)
    f.ptys.get(a).data('可搜索的输出标记\r\n'); await f.invoke(CHAT.state, a)
    assert.equal((await f.invoke(CHAT.search, '可搜索'))[0].id, a)
    await f.invoke(CORE.restart, a, 80, 24)
    const finished = f.calls.findIndex(([kind]) => kind === 'finished')
    const begins = f.calls.map(([kind], at) => kind === 'begin' ? at : -1).filter((at) => at >= 0)
    assert.ok(finished < begins[1])
    f.decision(1); await f.invoke(CORE.removeTask, a)
    assert.ok(fs.existsSync(f.script), 'User work directory retained')
    assert.equal((await f.invoke(CHAT.search, '可搜索')).length, 0)
    assert.ok(f.calls.some(([kind]) => kind === 'removeArtifacts'))
    await assert.rejects(f.invoke(CHAT.state, a), /任务不存在/)
  } finally { await f.close() }
})

test('canceling quit or canceled preparation never kills; approved quit waits records/artifacts flush', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure(); await f.invoke(CHAT.start, a)
    f.ptys.get(a).data('最后真实输出\r\n')
    f.decision(0); assert.equal(await f.exports.requestWorkbenchQuit(), false)
    assert.equal(f.calls.filter(([kind]) => kind === 'kill').length, 0)
    f.decision(1); assert.equal(await f.exports.requestWorkbenchQuit(async () => false), false)
    assert.equal(f.calls.filter(([kind]) => kind === 'kill').length, 0)
    assert.equal(await f.exports.requestWorkbenchQuit(), true)
    assert.ok(f.calls.findIndex(([kind]) => kind === 'disposeArtifacts') < f.calls.findIndex(([kind]) => kind === 'quit'))
    const store = new ChatStore(f.directory)
    assert.ok(store.entries(a).some((e) => e.text.includes('最后真实输出')))
    assert.ok(store.entries(a).some((e) => e.kind === 'notice' && e.text.includes('已退出')))
  } finally { await f.close() }
})

test('explicit stop freezes and persists pending reply before kill, footer stays separate across task switches and reopen', async () => {
  const f = fixture()
  try {
    const [a, b] = f.ids; await f.configure(); await f.invoke(CHAT.start, a)
    const proc = f.ptys.get(a)
    proc.data('OLD_NORMAL\r\n\x1b[?1049h\x1b[H\x1b[2JSTOP_FINAL_REPLY_中文')
    let frozen
    proc.onKill = () => {
      frozen = new ChatStore(f.directory).entries(a).find((entry) => entry.text.includes('STOP_FINAL_REPLY_中文'))
      assert.ok(frozen, 'reply is flushed and persisted before invoking PTY.kill')
    }
    proc.killData = '\x1b[?1049l\r\nSTOP_EXIT_FOOTER\r\n'
    await f.invoke(CORE.stop, a)
    await f.invoke(CHAT.select, b)
    assert.equal((await f.invoke(CHAT.state, b)).entries.length, 0)
    const state = await f.invoke(CHAT.select, a)
    assert.equal(state.running, false)
    assert.deepEqual(state.entries.find((entry) => entry.id === frozen.id), frozen)
    assert.equal(state.entries.filter((entry) => entry.text.includes('STOP_FINAL_REPLY_中文')).length, 1)
    assert.equal(state.entries.filter((entry) => entry.text.includes('OLD_NORMAL')).length, 1)
    const footer = state.entries.find((entry) => entry.text.includes('STOP_EXIT_FOOTER'))
    assert.ok(footer); assert.notEqual(footer.id, frozen.id)
    assert.equal(state.entries.filter((entry) => entry.kind === 'notice').length, 1)
    assert.deepEqual(new ChatStore(f.directory).entries(a), state.entries)
    await f.invoke(CHAT.start, a)
    assert.deepEqual((await f.invoke(CHAT.state, a)).entries, state.entries, 'explicit reopen keeps history without replay')
    assert.equal(f.calls.filter(([kind]) => kind === 'write').length, 0, 'no automatic input or confirmation')
  } finally { await f.close() }
})

test('natural exit with reply and alternate reset in one PTY chunk persists before restart', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure(); await f.invoke(CHAT.start, a)
    f.ptys.get(a).data('\x1b[?1047h\x1b[H\x1b[2JNATURAL_FINAL_REPLY\x1b[?1047l\r\nNATURAL_FOOTER')
    f.ptys.get(a).exit(0)
    const state = await f.invoke(CHAT.state, a)
    const outputs = state.entries.filter((entry) => entry.kind === 'output')
    assert.deepEqual(outputs.map((entry) => entry.text.trim()), ['NATURAL_FINAL_REPLY', 'NATURAL_FOOTER'])
    assert.equal(state.running, false)
    assert.deepEqual(new ChatStore(f.directory).entries(a), state.entries)
    await f.invoke(CHAT.start, a)
    assert.deepEqual((await f.invoke(CHAT.state, a)).entries, state.entries)
    assert.equal(f.calls.filter(([kind]) => kind === 'write').length, 0)
  } finally { await f.close() }
})

test('stopping during native private input never seals it or its teardown echo', async () => {
  const f = fixture()
  try {
    const a = f.ids[0]; await f.configure(); await f.invoke(CHAT.start, a)
    f.ptys.get(a).data('PUBLIC_BEFORE_NATIVE\r\n'); await f.invoke(CHAT.state, a)
    await f.invoke(CORE.input, a, 'NEVER_PERSIST_NATIVE')
    f.ptys.get(a).data('\x1b[?1049h\x1b[H\x1b[2JNEVER_PERSIST_NATIVE')
    f.ptys.get(a).killData = '\x1b[?1049l\r\nNEVER_PERSIST_TEARDOWN'
    await f.invoke(CORE.stop, a)
    const state = await f.invoke(CHAT.state, a)
    assert.match(state.entries.map((entry) => entry.text).join('\n'), /PUBLIC_BEFORE_NATIVE/)
    const disk = fs.readFileSync(path.join(f.directory, 'chat-v1.json'), 'utf8')
    assert.ok(!disk.includes('NEVER_PERSIST_NATIVE')); assert.ok(!disk.includes('NEVER_PERSIST_TEARDOWN'))
    assert.equal(f.calls.filter(([kind]) => kind === 'write').length, 1, 'only the authorized native input was written')
  } finally { await f.close() }
})
