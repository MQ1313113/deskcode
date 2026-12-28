#!/usr/bin/env node
// Run the original 47 connection-runtime cases without modifying their source.
// Adapt only its VM import allowlist and three obsolete queue/interrupt assertions.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
let source = fs.readFileSync(join(repo, 'tests/connection-runtime/run.mjs'), 'utf8')
function replace(old, next) {
  assert.equal(source.split(old).length - 1, 1, 'Adapter must match exactly one original source block')
  source = source.replace(old, next)
}
replace("    './sessions': {", "    'electron': { app: { getPath() { throw new Error('连接回归不应读取Electron存档路径') } } },\n    './historyWork': { readLocalSessionMessages() { throw new Error('连接回归不应读取历史worker') } },\n    './historySources': { historySourceFingerprint() { throw new Error('连接回归不应读取历史来源') } },\n    './historyDiskCache': { HistoryDiskCache: class {} },\n    './compactHistory': { configureHistoryParsing() {} },\n    './conversationArchive': { configureArchiveJSON() {}, recordConversationMessage() {}, deleteArchivedConversation: async () => {} },\n    './historyPages': { HistoryPageService: class { load() { throw new Error('连接回归不应读取分页历史') } } },\n    './sessions': { configureSessionReader() {},")
replace("      if (id === './connection-config') return load(join(repo, 'src/main/connection-config.ts'))", "      if (id === './taskTurns') return load(join(repo, 'src/main/taskTurns.ts'))\n      if (id === './connection-config') return load(join(repo, 'src/main/connection-config.ts'))")
replace("    assert.equal(h.queries[0].inputs.length, 2)\n    assert.equal(h.runtime().queuedInputs, 2)", "    assert.equal(h.queries[0].inputs.length, 1, 'Supplementary input remains in local FIFO until first result')\n    assert.equal(h.runtime().queuedInputs, 2)")
replace("" + `  await test('queued input after interrupt blocks refresh even when public state is idle', async (h) => {
    await h.create()
    await h.engine.interrupt('task-connection')
    assert.equal(h.engine.taskItem('task-connection').state, 'idle')
    assert.equal(h.runtime().queuedInputs, 1)
    keyChange(h); await refused(h)
    await h.done()
    assert.equal(h.queries[0].inputs.length, 1)
    await h.send(); resumed(h)
  })`, `  await test('interrupt retires old runtime and permits only explicit send with refreshed configuration', async (h) => {
    await h.create()
    const old = h.runtime()
    await h.engine.interrupt('task-connection')
    assert.equal(h.engine.taskItem('task-connection').state, 'idle')
    assert.equal(old.retired, true)
    assert.equal(h.runtime(), undefined)
    assert.equal(h.queries[0].closeCalls, 1)
    assert.equal(h.queries[0].inputs.length, 1)
    keyChange(h)
    assert.equal(h.queries.length, 1, 'Never automatically resend after stop')
    await h.send(); resumed(h)
  })`)
replace("    assert.equal(h.queries[1].inputs.length, 2)\n    assert.equal(h.queries[1].closeCalls, 0)", "    assert.equal(h.queries[1].inputs.length, 1, 'Follow-up stays local while replacement turn runs')\n    assert.equal(h.runtime().queuedInputs, 2)\n    assert.equal(h.queries[1].closeCalls, 0)")
// A sibling runner preserves the original repo-path calculation. Remove it even on failure.
const temporary = join(repo, 'tests/task-state-backend', `.connection-regression-${process.pid}.mjs`)
try { fs.writeFileSync(temporary, source); await import(pathToFileURL(temporary).href) } finally { fs.rmSync(temporary, { force:true }) }
