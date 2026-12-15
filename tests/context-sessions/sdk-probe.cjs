const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), { randomUUID } = require('node:crypto')
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function runSuite({ root, reports, phase, bridge, event }) {
  const sdk = await bridge.productEngine.loadSdk(), results = [], messages = [], handles = [], cwd = path.join(root, 'probe-project')
  fs.mkdirSync(cwd, { recursive: true })
  const rows = () => fs.readFileSync(path.join(reports, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const modelRows = () => rows().filter(r => r.path.startsWith('/v1/messages') && !r.path.includes('count_tokens'))
  async function until(fn, label, timeout = 35000) { const end = Date.now() + timeout; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(40) } throw new Error('Timeout: ' + label) }
  async function test(name, fn) { const at = Date.now(); try { await fn(); results.push({ name, status: 'pass', durationMs: Date.now() - at }); console.log('PASS ' + name) } catch (e) { results.push({ name, status: 'fail', error: e.stack || String(e) }); console.error('FAIL ' + name + '\n' + e.stack) } }
  const prompt = (marker, extra = '') => 'CTX_CASE ' + JSON.stringify({ kind: 'text', marker }) + '\n' + extra
  function start(options = {}) {
    const queue = [], waiters = []; let closed = false
    const input = { push(text) { const m = { type: 'user', session_id: '', message: { role: 'user', content: text }, parent_tool_use_id: null }; if (waiters.length) waiters.shift()({ value: m, done: false }); else queue.push(m) }, close() { closed = true; while (waiters.length) waiters.shift()({ done: true }) }, [Symbol.asyncIterator]() { return { next() { if (queue.length) return Promise.resolve({ value: queue.shift(), done: false }); if (closed) return Promise.resolve({ done: true }); return new Promise(r => waiters.push(r)) } } } }
    const q = sdk.query({ prompt: input, options: { cwd, env: { ...process.env }, pathToClaudeCodeExecutable: process.env.DC_CONTEXT_CLI, model: 'opus', permissionMode: 'default', tools: [], strictMcpConfig: true, mcpServers: {}, persistSession: true, settingSources: ['user', 'project', 'local'], ...options } })
    const h = { q, input, results: [], sessionId: options.sessionId || options.resume }
    h.loop = (async () => { for await (const m of q) { messages.push(m); event('probe-sdk-message', { msg: m }); if (m.session_id) h.sessionId = m.session_id; if (m.type === 'result') h.results.push(m) } })().catch(e => { h.error = e.stack || String(e) })
    handles.push(h); return h
  }
  async function turn(h, text) { const n = h.results.length; h.input.push(text); const r = await until(() => h.results[n] || (h.error && Promise.reject(new Error(h.error))), 'SDK result'); assert.equal(r.is_error, false, JSON.stringify(r)); return r }
  const original = randomUUID(), oldMarker = 'CTX_PROBE_ORIGINAL_' + randomUUID().replaceAll('-', '_'), followMarker = 'CTX_PROBE_REPLY_' + randomUUID().replaceAll('-', '_')
  let a, fork
  try {
    await test('official SDK creates and replies in the explicitly named persisted session', async () => {
      a = start({ sessionId: original }); await a.q.supportedModels()
      await turn(a, prompt(oldMarker, 'Original context detail. '.repeat(1800))); await turn(a, prompt(followMarker))
      assert.equal(a.sessionId, original); const h = await sdk.getSessionMessages(original, { dir: cwd }); assert.ok(JSON.stringify(h).includes(oldMarker)); assert.ok(JSON.stringify(h).includes('CTX_LOCAL_DONE'))
    })
    if (!a || a.results.length < 2) return summary('No official base session')
    await test('getContextUsage summary and full return native numeric statistics without generating a model response', async () => {
      const before = modelRows().length
      for (const detail of ['summary', 'full']) { const raw = await a.q.getContextUsage({ detail }); assert.ok(Number.isFinite(raw.totalTokens) && raw.totalTokens > 0); assert.ok(raw.rawMaxTokens > 0); assert.ok(Number.isFinite(raw.percentage)); assert.equal(typeof raw.isAutoCompactEnabled, 'boolean'); fs.writeFileSync(path.join(reports, 'probe-context-' + detail + '.json'), JSON.stringify(raw, null, 2) + '\n') }
      await sleep(150); assert.equal(modelRows().length, before, 'Context must not ask a model to write a /context answer')
    })
    await test('native /compact emits an actual manual compact_boundary and result, not a normal chat reply', async () => {
      const at = messages.length, before = modelRows().length; await turn(a, '/compact')
      const boundary = messages.slice(at).find(m => m.type === 'system' && m.subtype === 'compact_boundary')
      assert.ok(boundary, JSON.stringify(messages.slice(at))); assert.equal(boundary.compact_metadata.trigger, 'manual'); assert.equal(boundary.session_id, original)
      assert.ok(modelRows().length > before, 'Native compaction did not call the local summary model'); assert.ok(modelRows().slice(before).some(r => r.summary), 'Fake summary classifier needs review against actual native prompt')
    })
    await test('native custom /compact forwards focus to the actual summary request and finishes asynchronously', async () => {
      await turn(a, prompt('CTX_PROBE_PRE_CUSTOM', 'More details for custom compaction. '.repeat(1400)))
      const before = modelRows().length, at = messages.length, focus = 'CTX_FOCUS_PROBE Keep folder and pending decisions'
      await turn(a, '/compact ' + focus)
      assert.ok(messages.slice(at).some(m => m.subtype === 'compact_boundary' && m.compact_metadata?.trigger === 'manual'))
      assert.ok(modelRows().slice(before).some(r => JSON.stringify(r.body).includes(focus)), 'Custom focus absent on actual wire')
    })
    await test('real forkSession copies and remaps transcript; resume binds the new ID and keeps source history', async () => {
      a.q.close(); a.input.close(); await a.loop
      const source = await sdk.getSessionMessages(original, { dir: cwd, includeSystemMessages: true })
      const before = modelRows().length, r = await sdk.forkSession(original, { dir: cwd }); fork = r.sessionId
      assert.ok(fork && fork !== original); assert.equal(modelRows().length, before)
      const copied = await sdk.getSessionMessages(fork, { dir: cwd, includeSystemMessages: true }); assert.ok(copied.length); assert.ok(JSON.stringify(copied).includes('CTX_LOCAL_SUMMARY'))
      const sourceIds = new Set(source.map(m => m.uuid)); assert.ok(copied.every(m => !m.uuid || !sourceIds.has(m.uuid)), 'Fork did not remap message UUIDs')
      const h = start({ resume: fork }); await h.q.supportedModels(); await sleep(150); assert.equal(modelRows().length, before, 'Resume initialization must not resend input')
      await turn(h, prompt('CTX_PROBE_FORK_REPLY')); assert.equal(h.sessionId, fork)
      assert.ok(modelRows().slice(before).some(r => JSON.stringify(r.body.messages).includes('CTX_LOCAL_SUMMARY')))
      assert.deepEqual(await sdk.getSessionMessages(original, { dir: cwd, includeSystemMessages: true }), source, 'Reply modified original transcript')
    })
    await test('fresh explicitly named session initialization is silent and its next turn excludes all old conversation', async () => {
      const fresh = randomUUID(), before = modelRows().length, h = start({ sessionId: fresh })
      await h.q.supportedModels(); await sleep(150); assert.equal(modelRows().length, before)
      await turn(h, prompt('CTX_PROBE_FRESH_REPLY')); assert.equal(h.sessionId, fresh)
      const calls = modelRows().slice(before); assert.ok(calls.length)
      for (const r of calls) { const text = JSON.stringify(r.body.messages); assert.ok(!text.includes(oldMarker)); assert.ok(!text.includes(followMarker)); assert.ok(!text.includes('CTX_LOCAL_SUMMARY')) }
      assert.ok((await sdk.getSessionMessages(fork, { dir: cwd })).length, 'Old fork history disappeared')
    })
  } finally {
    for (const h of handles) { try { h.q.close(); h.input.close() } catch {} }
    await Promise.all(handles.map(h => h.loop))
    fs.writeFileSync(path.join(reports, 'probe-sdk-messages.json'), JSON.stringify(messages, null, 2) + '\n')
  }
  return summary()
  function summary(blocked) { return { phase, pid: process.pid, electron: process.versions.electron, passed: results.filter(r => r.status === 'pass').length, failed: results.filter(r => r.status === 'fail').length + (blocked ? 1 : 0), blocked, tests: results, scope: 'Official SDK + installed native CLI, actual JSONL/SSE/context controls; loopback model only. This probe is not product recovery acceptance.' } }
}
module.exports = { runSuite }
