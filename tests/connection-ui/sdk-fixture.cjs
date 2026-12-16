// Test-only service simulation. Never imports a real SDK, starts a CLI, or uses a network.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const CONTROL_FILE = 'connection-sdk-control.json'
let sequence = 0
function event(kind, data = {}) {
  assert.ok(process.env.DC_LAYOUT_REPORT_DIR, 'SDK fixture requires the isolated report directory')
  fs.appendFileSync(path.join(process.env.DC_LAYOUT_REPORT_DIR, 'events.jsonl'), JSON.stringify({ kind, at: Date.now(), ...data }) + '\n')
}
function control() {
  assert.ok(process.env.DC_LAYOUT_ROOT, 'SDK fixture requires the isolated root')
  return JSON.parse(fs.readFileSync(path.join(process.env.DC_LAYOUT_ROOT, CONTROL_FILE), 'utf8'))
}
function query({ prompt, options }) {
  const c = control(), id = ++sequence
  if (!['success', 'error503', 'slow', 'stale'].includes(c.mode)) {
    event('forbidden-sdk-query', { id, reason: 'query without an armed native-click scenario' })
    throw new Error('SDK fixture query is not armed')
  }
  const expected = c.expected
  try {
    assert.ok(expected && options, 'query requires an explicit test expectation')
    assert.equal(prompt, 'hi', 'connection test prompt must be exactly hi')
    assert.equal(options.cwd, expected.cwd, 'connection test cwd')
    assert.equal(options.pathToClaudeCodeExecutable, expected.path, 'connection test fictional CLI path')
    assert.equal(options.model || '', expected.model, 'connection test selected model')
    assert.equal(options.settings?.model || '', expected.model, 'inline settings model matches selection')
    assert.equal(options.effort || '', expected.effort || '', 'connection test effort')
    for (const [key, value] of Object.entries(expected.env || {})) {
      // Do not include actual or expected secret values in assertion errors/logs.
      assert.ok(options.env?.[key] === value, 'connection test env mismatch: ' + key)
    }
    for (const key of expected.absentEnv || []) assert.ok(!options.env?.[key], 'unexpected credential env: ' + key)
    assert.deepEqual(options.settingSources, [], 'SDK must not reload user/project config')
    assert.equal(options.persistSession, false)
    assert.equal(options.maxTurns, 1)
    assert.equal(options.strictMcpConfig, true)
    assert.deepEqual(options.mcpServers, {})
    for (const key of ['tools', 'allowedTools', 'skills', 'plugins']) assert.deepEqual(options[key], [])
    assert.equal(options.permissionMode, 'dontAsk')
    assert.equal(options.settings?.disableAllHooks, true)
    assert.equal(options.settings?.apiKeyHelper, '')
    assert.equal(options.settings?.autoMemoryEnabled, false)
    assert.equal(typeof options.canUseTool, 'function')
    assert.ok(options.abortController?.signal)
  } catch {
    event('fixture-contract-error', { id, reason: 'SDK query options did not match the armed scenario; values omitted' })
    throw new Error('Offline SDK fixture contract mismatch; values omitted')
  }
  let gateway = ''
  try { gateway = new URL(options.env.ANTHROPIC_BASE_URL).origin } catch { /* no raw URL in logs */ }
  event('fixture-query', { id, mode: c.mode, prompt: 'hi', gateway, model: options.model || '', effort: options.effort || '', cwdMatched: true, cliPathMatched: true, envMatched: true, persistSession: false, tools: 0 })
  const signal = options.abortController.signal
  let closed = false, abortCount = 0, closeCount = 0
  const abort = () => { if (!abortCount++) event('fixture-abort', { id, count: abortCount }) }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  function delay(ms) {
    return new Promise((resolve, reject) => {
      const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(new Error('Offline fixture aborted')) }
      const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted || closed) stop()
    })
  }
  const q = {
    close() { closed = true; event('fixture-close', { id, count: ++closeCount }) },
    async *[Symbol.asyncIterator]() {
      event('fixture-iterator-start', { id })
      await delay(c.mode === 'slow' ? 30_000 : c.mode === 'stale' ? 650 : 220)
      if (c.mode === 'error503') {
        // Deliberately include fictional secrets/path to exercise production error redaction.
        throw new Error('HTTP 503 service unavailable; request_id=req_fixture_503; key=' + (options.env.ANTHROPIC_API_KEY || options.env.ANTHROPIC_AUTH_TOKEN || '') + '; endpoint=' + options.env.ANTHROPIC_BASE_URL)
      }
      event('fixture-assistant', { id })
      yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Offline SDK fixture reply (not a real model).' }] } }
      await delay(25)
      event('fixture-result', { id, subtype: 'success' })
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Offline SDK fixture result.', session_id: 'fixture-not-persisted' }
    }
  }
  return q
}
async function listSessions() { event('fixture-list-sessions'); return [] }
module.exports = { CONTROL_FILE, query, listSessions }
