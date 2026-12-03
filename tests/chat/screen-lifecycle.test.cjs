'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const output = require('./compile.cjs')
const { ChatStore } = require(path.join(output, 'main/chatStore.js'))
const { ChatScreen } = require(path.join(output, 'main/chatScreen.js'))

async function fixture(run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-chat-lifecycle-'))
  const task = crypto.randomUUID(), store = new ChatStore(directory), screen = new ChatScreen(task, store, 80, 24)
  const entries = () => store.entries(task).filter((entry) => entry.kind === 'output')
  try { await run({ directory, task, store, screen, entries }) }
  finally { await screen.finish(); store.flush(); fs.rmSync(directory, { recursive: true, force: true }) }
}

for (const mode of [1049, 1047, 47]) {
  for (const fragmented of [false, true]) {
    test(`natural fast exit seals mode ${mode}, ${fragmented ? 'fragmented CSI' : 'single chunk'}, before footer and reload`, async () => fixture(async ({ directory, task, store, screen, entries }) => {
      // No explicit flush occurs while the reply is visible, even in one PTY callback.
      const data = `old normal screen\r\n\x1b[?${mode};2004h\x1b[H\x1b[2JFINAL_REPLY_中文\x1b[?${mode};2004l\r\nEXIT_FOOTER\r\n`
      for (const chunk of fragmented ? [...data] : [data]) screen.feed(chunk)
      await screen.finish(); store.flush()
      assert.equal(screen.terminal.buffer.active.type, 'normal', 'CSI handler must allow the real buffer switch')
      assert.equal(screen.bracketedPaste, false, 'other mode changes in the same CSI must still be applied')
      const saved = entries()
      assert.deepEqual(saved.map((entry) => entry.text.trim()), ['old normal screen', 'FINAL_REPLY_中文', 'EXIT_FOOTER'])
      assert.notEqual(saved[1].id, saved[2].id, 'footer never replaces the reply entry')
      assert.deepEqual(new ChatStore(directory).entries(task), store.entries(task))
    }))
  }
}

test('RIS captures a fast alternate frame before resetting the terminal', async () => fixture(async ({ screen, entries }) => {
  screen.feed('\x1b[?1049h\x1b[H\x1b[2JRESET_REPLY\x1bcRESET_FOOTER')
  await screen.flush()
  assert.deepEqual(entries().map((entry) => entry.text.trim()), ['RESET_REPLY', 'RESET_FOOTER'])
  assert.equal(screen.terminal.buffer.active.type, 'normal')
}))

test('explicit stop drains pending writes, freezes before teardown even without a buffer switch, and persists', async () => fixture(async ({ directory, task, store, screen, entries }) => {
  screen.feed('STOP_REPLY_中文')
  await screen.beforeStop()
  const reply = entries()[0]
  assert.match(new ChatStore(directory).entries(task)[0].text, /STOP_REPLY_中文/, 'already on disk before kill')
  screen.feed('\x1b[H\x1b[2JSTOP_FOOTER')
  await screen.finish(); store.flush()
  assert.deepEqual(entries().map((entry) => entry.text.trim()), ['STOP_REPLY_中文', 'STOP_FOOTER'])
  assert.deepEqual(entries()[0], reply)
  assert.deepEqual(new ChatStore(directory).entries(task), store.entries(task))
}))

test('alternate stop does not duplicate its frozen reply or restored normal screen', async () => fixture(async ({ screen, entries }) => {
  screen.feed('old normal\r\n\x1b[?1049h\x1b[H\x1b[2JSTOP_ALT_REPLY')
  await screen.beforeStop()
  const frozen = entries().at(-1)
  screen.feed('\x1b[?1049l\r\nSTOP_ALT_FOOTER')
  await screen.flush()
  for (let n = 0; n < 12; n++) await screen.flush()
  assert.deepEqual(entries().map((entry) => entry.text.trim()), ['old normal', 'STOP_ALT_REPLY', 'STOP_ALT_FOOTER'])
  assert.deepEqual(entries()[1], frozen)
}))

test('repeated buffer lifetimes keep one frame per response and never recapture the old normal buffer', async () => fixture(async ({ screen, entries }) => {
  screen.feed('stable normal\r\n'); await screen.flush()
  for (let round = 0; round < 8; round++) {
    screen.feed('\x1b[?1049h')
    for (let frame = 0; frame < 15; frame++) {
      screen.feed(`\x1b[H\x1b[2JROUND_${round}_FRAME_${frame}_END`); await screen.flush()
    }
    screen.feed(`\x1b[?1049l\r\nFOOTER_${round}_END\r\n`); await screen.flush()
  }
  const texts = entries().map((entry) => entry.text.trim())
  assert.equal(texts.length, 17)
  assert.equal(texts.filter((text) => text.includes('stable normal')).length, 1)
  for (let round = 0; round < 8; round++) {
    assert.equal(texts.filter((text) => text.includes(`ROUND_${round}_FRAME_14_END`)).length, 1)
    assert.equal(texts.filter((text) => text.includes(`FOOTER_${round}_END`)).length, 1)
  }
}))

test('fast private alternate output is neither sealed nor leaked after a later explicit send', async () => fixture(async ({ directory, task, store, screen, entries }) => {
  screen.feed('public normal\r\n'); await screen.flush()
  screen.nativeInput('NATIVE_PRIVATE_VALUE')
  screen.feed('\x1b[?1049h\x1b[H\x1b[2JNATIVE_PRIVATE_VALUE\x1b[?1049l\r\nPRIVATE_EXIT_VALUE')
  await screen.beforeStop()
  await screen.flush()
  assert.deepEqual(entries().map((entry) => entry.text.trim()), ['public normal'])
  await screen.beforeMessage()
  // A private row seen just before the fast alt exit must stay excluded on redraw.
  screen.feed('\x1b[?1049h\x1b[H\x1b[2JNATIVE_PRIVATE_VALUE\r\nPUBLIC_REPLY\x1b[?1049l\r\nPUBLIC_FOOTER')
  await screen.finish(); store.flush()
  const disk = fs.readFileSync(path.join(directory, 'chat-v1.json'), 'utf8')
  assert.ok(!disk.includes('NATIVE_PRIVATE_VALUE'))
  assert.ok(!disk.includes('PRIVATE_EXIT_VALUE'))
  const saved = new ChatStore(directory).entries(task).map((entry) => entry.text).join('\n')
  assert.match(saved, /PUBLIC_REPLY/); assert.match(saved, /PUBLIC_FOOTER/)
  assert.ok(!saved.includes('\x1b'))
}))
