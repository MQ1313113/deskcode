const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), { randomUUID, createHash } = require('node:crypto')
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function runSuite({ win, root, reports, phase, bridge, events, event }) {
  const engine = bridge.productEngine, store = bridge.productStore, results = []
  const evaluate = async (fn, ...args) => {
    const r = await win.webContents.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!r.ok) throw new Error(r.error); return r.value
  }
  async function until(fn, label, timeout = 45000) { const end = Date.now() + timeout; while (Date.now() < end) { const r = await fn(); if (r) return r; await sleep(40) } throw new Error('Timeout: ' + label) }
  async function test(name, fn) {
    const at = Date.now()
    try { await fn(); results.push({ name, status: 'pass', durationMs: Date.now() - at }); console.log('PASS ' + name) }
    catch (e) { results.push({ name, status: 'fail', durationMs: Date.now() - at, error: e.stack || String(e) }); console.error('FAIL ' + name + '\n' + e.stack) }
  }
  const rows = () => { try { return fs.readFileSync(path.join(reports, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }
  const modelRows = () => rows().filter(r => r.path.startsWith('/v1/messages') && !r.path.includes('count_tokens'))
  const requestFor = marker => modelRows().filter(r => r.spec?.marker === marker && !r.summary)
  const marker = label => 'CTX_' + label + '_' + randomUUID().replaceAll('-', '_')
  const prompt = (m, kind = 'text', extra = '', file) => 'CTX_CASE ' + JSON.stringify({ kind, marker: m, ...(file ? { file } : {}) }) + '\n' + extra
  const meta = id => structuredClone(store.getTaskMeta(id))
  const actionMeta = id => { const m = meta(id); delete m.contextSnapshot; return m }
  const active = id => store.getTaskMeta(id)?.activeSessionId || id
  const taskEvents = (id, index = 0) => events.slice(index).filter(e => e.channel === 'task:event' && e.payload?.taskId === id)
  const resultEvents = (id, index = 0) => taskEvents(id, index).filter(e => e.payload?.msg?.type === 'result')
  async function done(id, index) { const e = await until(() => resultEvents(id, index)[0], 'official CLI result ' + id); await until(() => !engine.isTaskBusy(id), 'idle after result ' + id); return e.payload.msg }
  const call = async (name, ...args) => { event('engine-call', { name, args }); const r = await engine[name](...args); event('engine-call-result', { name, result: r }); return r }
  async function quiet(fn, label) { const before = modelRows().length; const r = await fn(); await sleep(250); assert.equal(modelRows().length, before, label + ' generated a model request'); return r }
  function refused(r, label) { assert.equal(r?.ok, false, label + ': ' + JSON.stringify(r)); assert.ok(typeof r.error === 'string' && r.error.trim(), label + ' must explain refusal') }
  const invariantKeys = ['id', 'cwd', 'title', 'createdAt', 'permissionMode', 'model', 'effort', 'memory', 'dirMode', 'dirOf', 'dirBranch', 'dirShared', 'dirReadyAt', 'project', 'pinned', 'archived']
  const invariant = id => Object.fromEntries(invariantKeys.map(k => [k, store.getTaskMeta(id)?.[k]]).filter(([, value]) => value !== undefined))
  function sameTask(id, expected) { assert.deepEqual(invariant(id), expected, 'Recovery/compact changed task identity or configuration'); assert.equal(engine.taskItem(id)?.id, id) }
  async function listUnique(id) {
    const list = await evaluate(() => window.api.tasks.list())
    assert.equal(new Set(list.map(t => t.id)).size, list.length, 'List has duplicate IDs')
    assert.equal(list.filter(t => t.id === id).length, 1, 'Stable application task must appear exactly once')
    const ids = (store.getTaskMeta(id)?.sessions || []).map(s => s.id).filter(s => s !== id)
    for (const sid of ids) assert.ok(!list.some(t => t.id === sid), 'Owned child session leaked as another task: ' + sid)
    return list
  }
  function sessionMeta(id, kind, expected) {
    const m = meta(id); assert.equal(m.id, id); assert.equal(m.activeSessionId, expected); assert.ok(Array.isArray(m.sessions), 'Missing persisted session chain')
    assert.equal(new Set(m.sessions.map(s => s.id)).size, m.sessions.length, 'Duplicate sessions metadata')
    assert.equal(m.sessions.filter(s => s.id === id && s.kind === 'original').length, 1, 'Original session missing')
    const entry = m.sessions.find(s => s.id === expected); assert.equal(entry?.kind, kind); assert.ok(Number.isFinite(entry.at) && entry.at > 0)
  }
  async function history(id) { return evaluate(id => window.api.tasks.history(id), id) }
  async function nativeHistory(id, cwd) { return (await engine.loadSdk()).getSessionMessages(id, { dir: cwd, includeSystemMessages: true }) }
  function transcriptFile(id) {
    let found
    const visit = dir => { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) visit(p); else if (e.name === id + '.jsonl') found = p } }
    visit(path.join(root, 'home/.claude/projects')); assert.ok(found, 'Official transcript missing for ' + id); return found
  }
  const fileHash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  // q.close() retires the engine immediately, but the native CLI may still flush local accounting.
  async function stableTranscript(id) {
    const file = transcriptFile(id); let last, stable = 0
    await until(async () => { await sleep(200); const hash = fileHash(file); stable = hash === last ? stable + 1 : 0; last = hash; return stable >= 3 }, 'native transcript flush ' + id, 5000)
    return { file, sha256: last }
  }
  function wireConfig(id, m) {
    const calls = requestFor(m); assert.equal(calls.length, 1, 'Expected one real model call; duplicate/replayed user input: ' + m)
    assert.equal(calls[0].body.output_config?.effort, store.getTaskMeta(id).effort || 'low'); assert.ok(calls[0].body.model.startsWith('claude-opus-'))
    const opt = engine.__qaOptions(id), config = store.getTaskMeta(id)
    assert.equal(opt.cwd, config.cwd); assert.equal(opt.permissionMode, config.permissionMode); assert.equal(opt.model, config.model)
    if (config.effort) assert.equal(opt.effort, config.effort)
    assert.equal(opt.resume || opt.sessionId, active(id), 'SDK still targets old session')
  }
  async function create(label, setup = { dir: 'folder', memory: 'task' }, extra = '') {
    const cwd = path.join(root, 'project-' + label); fs.mkdirSync(cwd, { recursive: true }); store.trustPath(cwd)
    const id = randomUUID(), m = marker(label + '_ORIGINAL'), index = events.length
    const r = await evaluate(p => window.api.tasks.create(p), { id, cwd, text: prompt(m, 'text', extra), images: [], files: [], permissionMode: 'default', model: 'opus', effort: 'high', setup })
    assert.equal(r.ok, true, r.error); assert.equal((await done(id, index)).is_error, false); wireConfig(id, m)
    assert.equal(active(id), id); return { id, marker: m, index, cwd: store.getTaskMeta(id).cwd }
  }
  async function send(id, m = marker('REPLY'), kind = 'text', extra = '', file) {
    const index = events.length, r = await evaluate((id, text) => window.api.tasks.send(id, text, [], []), id, prompt(m, kind, extra, file))
    return { id, marker: m, index, r }
  }
  async function successfulTurn(c, expected = active(c.id)) {
    assert.equal(c.r.ok, true, c.r.error); const r = await done(c.id, c.index); assert.equal(r.is_error, false, JSON.stringify(r)); assert.equal(r.session_id, expected)
    wireConfig(c.id, c.marker); assert.equal(resultEvents(c.id, c.index).length, 1); return r
  }
  await test('production engine exposes the agreed context/compact/recover contract', async () => {
    for (const key of ['contextUsage', 'compactTask', 'recoverTask']) assert.equal(typeof engine[key], 'function', 'Not implemented: ' + key)
  })
  if (results[0].status !== 'pass') return summary('Implementation not ready; no product behavior claim')
  const savedFile = path.join(reports, 'restart-expected.json')
  if (phase === 'restart') {
    const saved = JSON.parse(fs.readFileSync(savedFile))
    await test('new independent Electron process restores stable task IDs, configuration and active session chains', async () => {
      assert.notEqual(process.pid, saved.pid)
      await quiet(async () => { for (const t of saved.tasks) { sameTask(t.id, t.invariant); sessionMeta(t.id, t.kind, t.active); await listUnique(t.id); assert.equal(await engine.memoryDirOf({ taskId: t.id }), t.memoryDir); if (t.memoryFile) assert.equal(fs.readFileSync(t.memoryFile, 'utf8'), t.memoryFixture) } }, 'Restart and task list')
    })
    for (const t of saved.tasks) {
      await test('restart ' + t.kind + (t.pending ? ' pending' : '') + ': inspection does not replay input and old history remains accessible', async () => {
        const before = modelRows().length; assert.equal(active(t.id), t.active); assert.equal(!!store.getTaskMeta(t.id).sessionPending, t.pending)
        const h = await history(t.id); assert.ok(JSON.stringify(h).includes(t.originalMarker)); assert.ok(h.some(m => m.type === 'desk_session'), 'Missing persisted session separator')
        const context = await call('contextUsage', t.id, false); if (context) assert.equal(context.sessionId, t.active)
        await listUnique(t.id); await sleep(250); assert.equal(modelRows().length, before)
      })
      await test('restart ' + t.kind + (t.pending ? ' pending' : '') + ': next real CLI conversation stays on saved new session', async () => {
        const m = marker('RESTART_' + t.kind.toUpperCase()), c = await send(t.id, m); await successfulTurn(c, t.active); sameTask(t.id, t.invariant); assert.equal(!!store.getTaskMeta(t.id).sessionPending, false)
        const text = JSON.stringify(requestFor(m)[0].body.messages)
        if (t.kind === 'fresh') { for (const old of t.oldMarkers) assert.ok(!text.includes(old), 'Fresh restart resent old dialogue: ' + old); assert.ok(!text.includes('CTX_LOCAL_SUMMARY')) }
        else assert.ok(text.includes(t.forkContextMarker), 'Fork restart lost forked context')
        for (const s of t.sourceHashes) assert.equal(fileHash(s.file), s.sha256, 'Restart reply modified an older session')
        await listUnique(t.id)
      })
      await test('restart stale expectedSessionId is rejected without changing session chain or sending model', async () => {
        const before = actionMeta(t.id); for (const kind of ['fork', 'fresh']) refused(await quiet(() => call('recoverTask', t.id, kind, t.id), 'Stale restart recovery'), 'Stale restart ' + kind)
        assert.deepEqual(actionMeta(t.id), before)
      })
    }
    return summary()
  }
  let a, compact, pending, aInv, aMemoryDir, aMemoryFile, aMemoryFixture, originalHistory, originalHash, originalFile, forkId, forkMarker, freshId, freshMarker, compactInv, compactFork, compactForkMarker
  await test('create task and reply use real official CLI, preserve absent activeSessionId legacy default, and do not resend first input', async () => {
    a = await create('MAIN'); const reply = await send(a.id, marker('MAIN_REPLY')); await successfulTurn(reply)
    a.replyMarker = reply.marker; originalHistory = await nativeHistory(a.id, a.cwd)
    assert.ok(JSON.stringify(originalHistory).includes(a.marker)); assert.ok(JSON.stringify(originalHistory).includes(reply.marker))
    await engine.renameTask(a.id, '会话切换仍是同一个任务'); await engine.patchTask(a.id, { pinned: true })
    aMemoryDir = await engine.memoryDirOf({ taskId: a.id }); aMemoryFile = path.join(aMemoryDir, 'MEMORY.md'); aMemoryFixture = 'MEM_CONTEXT_KEEP: task-scoped memory stays at the stable task ID.\n'; fs.writeFileSync(aMemoryFile, aMemoryFixture)
    aInv = invariant(a.id); await listUnique(a.id)
  })
  if (!a) return summary('Could not create official base session')
  await test('getContext summary/full maps native usage, active session and auto flag without model response', async () => {
    for (const full of [false, true]) {
      const info = await quiet(() => call('contextUsage', a.id, full), 'getContext ' + full); assert.ok(info); assert.equal(info.sessionId, a.id)
      assert.ok(Number.isFinite(info.used) && info.used > 0); assert.ok(Number.isFinite(info.max) && info.max > 0); assert.ok(Number.isFinite(info.percent)); assert.equal(typeof info.auto, 'boolean'); assert.ok(Number.isFinite(info.count) && info.count >= 0); assert.equal(info.count, store.getTaskMeta(a.id).compactCount || 0)
      const raw = await engine.__qaRuntime(a.id).q.getContextUsage({ detail: full ? 'full' : 'summary' })
      assert.equal(info.used, raw.totalTokens); assert.ok([raw.rawMaxTokens, raw.maxTokens].includes(info.max), 'Not a native context window'); assert.equal(info.percent, raw.percentage); assert.equal(info.auto, raw.isAutoCompactEnabled)
      if (raw.isAutoCompactEnabled && raw.autoCompactThreshold != null) assert.equal(info.threshold, raw.autoCompactThreshold / info.max * 100)
      if (full) assert.ok(info.categories.every(c => c.name && c.tokens > 0))
      fs.writeFileSync(path.join(reports, 'product-context-' + (full ? 'full' : 'summary') + '.json'), JSON.stringify({ info, raw }, null, 2) + '\n')
    }
  })
  await test('unknown task context is null and compact/recovery refuse without phantom tasks or model traffic', async () => {
    const unknown = randomUUID(), before = structuredClone(store.allTaskMeta())
    assert.equal(await quiet(() => call('contextUsage', unknown, false), 'Unknown context'), null)
    refused(await quiet(() => call('compactTask', unknown, ''), 'Unknown compact'), 'Unknown compact')
    for (const kind of ['fork', 'fresh']) refused(await quiet(() => call('recoverTask', unknown, kind, unknown), 'Unknown recovery'), 'Unknown ' + kind)
    assert.deepEqual(store.allTaskMeta(), before)
  })
  await test('invalid compact focus and recovery inputs refuse atomically without any model request', async () => {
    const before = actionMeta(a.id)
    for (const focus of [null, 'x'.repeat(4001), 'bad\0focus']) refused(await quiet(() => call('compactTask', a.id, focus), 'Invalid compact'), 'Invalid focus')
    for (const [kind, expected] of [['invalid', active(a.id)], ['fork', ''], ['fresh', '']]) refused(await quiet(() => call('recoverTask', a.id, kind, expected), 'Invalid recovery'), 'Invalid recovery')
    assert.deepEqual(actionMeta(a.id), before)
  })
  await test('actual model HTTP failure stays visible and never triggers automatic recovery or message replay', async () => {
    const sid = active(a.id), c = await send(a.id, marker('HTTP_FAILURE'), 'fail'); assert.equal(c.r.ok, true, c.r.error)
    const r = await done(a.id, c.index); assert.equal(r.is_error, true); assert.equal(r.session_id, sid)
    const failureCalls = requestFor(c.marker).length; assert.ok(failureCalls > 0)
    assert.equal(resultEvents(a.id, c.index).length, 1, 'Transport retries must not become duplicate product turns')
    assert.equal(events.slice(c.index).filter(e => e.kind === 'product-ipc' && e.channel === 'tasks:send' && String(e.args?.[1]).includes(c.marker)).length, 1)
    event('official-cli-error-transport-retries', { taskId: a.id, marker: c.marker, modelCalls: failureCalls, productInputs: 1, results: 1 })
    const before = modelRows().length
    await quiet(async () => { await history(a.id); await listUnique(a.id); await call('contextUsage', a.id, false) }, 'Inspect failed task')
    assert.equal(active(a.id), sid); sameTask(a.id, aInv); assert.equal(modelRows().length, before); assert.equal(requestFor(c.marker).length, failureCalls)
    await successfulTurn(await send(a.id, marker('AFTER_HTTP_FAILURE')), sid); assert.equal(requestFor(c.marker).length, failureCalls)
  })
  await test('slow in-flight input refuses compact/fork/fresh; rejected operations never queue/replay another request', async () => {
    const c = await send(a.id, marker('SLOW_BUSY'), 'slow'); assert.equal(c.r.ok, true, c.r.error)
    await until(() => requestFor(c.marker).length, 'slow model input'); const snapshot = meta(a.id), count = modelRows().length
    refused(await call('compactTask', a.id, ''), 'Busy compact')
    for (const kind of ['fork', 'fresh']) refused(await call('recoverTask', a.id, kind, active(a.id)), 'Busy ' + kind)
    assert.deepEqual(meta(a.id), snapshot); await successfulTurn(c); await sleep(250); assert.equal(modelRows().length, count); sameTask(a.id, aInv)
  })
  await test('real pending permission refuses recovery and compact without silently approving or modifying physical file', async () => {
    const target = path.join(a.cwd, 'approval-fixture.txt'), c = await send(a.id, marker('PERMISSION_BUSY'), 'approval', '', target); assert.equal(c.r.ok, true, c.r.error)
    const p = await until(() => engine.pendingPermissions().find(p => p.taskId === a.id && p.toolName === 'Write'), 'actual SDK Write approval')
    const snapshot = meta(a.id), count = modelRows().length
    refused(await call('compactTask', a.id, ''), 'Permission compact')
    for (const kind of ['fork', 'fresh']) refused(await call('recoverTask', a.id, kind, active(a.id)), 'Permission ' + kind)
    assert.deepEqual(meta(a.id), snapshot); assert.ok(!fs.existsSync(target)); assert.ok(engine.pendingPermissions().some(x => x.requestId === p.requestId)); assert.equal(modelRows().length, count)
    assert.equal(await evaluate((id, d) => window.api.perm.respond(id, d), p.requestId, { behavior: 'deny', message: 'CTX user explicitly denies Write' }), true)
    assert.equal((await done(a.id, c.index)).is_error, false); assert.ok(!fs.existsSync(target)); assert.equal(await evaluate(id => window.api.perm.respond(id, { behavior: 'allow' }), p.requestId), false)
  })
  await test('native manual compact accepts asynchronously, emits real manual boundary/result, rejects duplicate compact and concurrent send/recovery', async () => {
    compact = await create('COMPACT', { dir: 'shared', memory: 'off' }, 'Compaction fixture context. '.repeat(1800)); compactInv = invariant(compact.id)
    const index = events.length, before = modelRows().length
    const r = await call('compactTask', compact.id, ''); assert.equal(r.ok, true, r.error); assert.equal(resultEvents(compact.id, index).length, 0, 'compactTask waited for result instead of returning acceptance')
    refused(await call('compactTask', compact.id, ''), 'Duplicate compact')
    for (const kind of ['fork', 'fresh']) refused(await call('recoverTask', compact.id, kind, active(compact.id)), 'Compacting ' + kind)
    const early = await send(compact.id, marker('COMPACT_REJECTED_SEND')); refused(early.r, 'Send during compact'); assert.equal(requestFor(early.marker).length, 0)
    assert.equal((await done(compact.id, index)).is_error, false)
    const boundary = taskEvents(compact.id, index).find(e => e.payload.msg.subtype === 'compact_boundary')?.payload.msg
    assert.ok(boundary, 'Must use native /compact, not ask model to summarize as ordinary chat'); assert.equal(boundary.compact_metadata.trigger, 'manual'); assert.equal(boundary.session_id, compact.id)
    assert.ok(modelRows().slice(before).some(r => r.summary)); assert.equal(resultEvents(compact.id, index).length, 1, 'Duplicate compact result'); sameTask(compact.id, compactInv); assert.equal(active(compact.id), compact.id)
    await sleep(250); assert.equal(requestFor(early.marker).length, 0); const info = await call('contextUsage', compact.id, false); assert.equal(info?.count, 1); await listUnique(compact.id)
  })
  await test('custom native compact puts exact focus on actual summary wire request and preserves task settings', async () => {
    assert.ok(compact); await successfulTurn(await send(compact.id, marker('COMPACT_DETAIL'), 'text', 'More context for second summary. '.repeat(1400)))
    const focus = 'CTX_FOCUS_CUSTOM 保留未解决的问题、目录和权限决定', index = events.length, before = modelRows().length
    const r = await call('compactTask', compact.id, focus); assert.equal(r.ok, true, r.error); assert.equal(resultEvents(compact.id, index).length, 0); assert.equal((await done(compact.id, index)).is_error, false)
    assert.ok(taskEvents(compact.id, index).some(e => e.payload.msg.subtype === 'compact_boundary' && e.payload.msg.compact_metadata?.trigger === 'manual'))
    assert.ok(modelRows().slice(before).some(r => r.summary && JSON.stringify(r.body).includes(focus)), 'Focus missing from native compaction request')
    sameTask(compact.id, compactInv); const info = await quiet(() => call('contextUsage', compact.id, false), 'Context after compact'); assert.equal(info?.count, 2)
  })
  await test('real fork copies existing transcript into new SDK session without model calls, task duplication or changed identity/memory', async () => {
    await engine.releaseRuntime(a.id); const stable = await stableTranscript(a.id); originalHistory = await nativeHistory(a.id, a.cwd); originalFile = stable.file; originalHash = stable.sha256
    fs.writeFileSync(path.join(reports, 'original-before-fork.json'), JSON.stringify({ file: originalFile, sha256: originalHash, history: originalHistory }, null, 2) + '\n')
    const count = Object.keys(store.allTaskMeta()).length
    const r = await quiet(() => call('recoverTask', a.id, 'fork', a.id), 'Fork selection'); assert.equal(r.ok, true, r.error); forkId = active(a.id); assert.notEqual(forkId, a.id)
    sessionMeta(a.id, 'fork', forkId); sameTask(a.id, aInv); assert.equal(Object.keys(store.allTaskMeta()).length, count)
    assert.equal((await history(a.id)).filter(m => m.type === 'user' && JSON.stringify(m.message).includes(a.marker)).length, 1, 'Fork history repeated original input')
    const copied = await nativeHistory(forkId, a.cwd); assert.ok(JSON.stringify(copied).includes(a.marker)); assert.ok(JSON.stringify(copied).includes(a.replyMarker))
    const oldIds = new Set(originalHistory.map(m => m.uuid)); assert.ok(copied.every(m => !m.uuid || !oldIds.has(m.uuid)), 'Not a real remapped fork')
    assert.equal(fileHash(originalFile), originalHash); assert.equal(await engine.memoryDirOf({ taskId: a.id }), aMemoryDir); assert.equal(fs.readFileSync(aMemoryFile, 'utf8'), aMemoryFixture); await listUnique(a.id)
  })
  await test('fork follow-up genuinely resumes forked context and never appends to original session', async () => {
    assert.ok(forkId); forkMarker = marker('FORK_FOLLOWUP'); const c = await send(a.id, forkMarker); await successfulTurn(c, forkId)
    const text = JSON.stringify(requestFor(forkMarker)[0].body.messages); assert.ok(text.includes(a.marker)); assert.ok(text.includes(a.replyMarker)); assert.equal(engine.__qaOptions(a.id).resume, forkId)
    assert.equal(fileHash(originalFile), originalHash); sameTask(a.id, aInv); assert.equal(fs.readFileSync(aMemoryFile, 'utf8'), aMemoryFixture)
    const h = await history(a.id); assert.ok(h.some(m => m.type === 'desk_session')); assert.ok(JSON.stringify(h).includes(a.marker)); assert.ok(JSON.stringify(h).includes(forkMarker)); await listUnique(a.id)
  })
  await test('stale original expected ID refuses both recovery kinds atomically after fork', async () => {
    assert.ok(forkId); const snapshot = meta(a.id)
    for (const kind of ['fork', 'fresh']) refused(await quiet(() => call('recoverTask', a.id, kind, a.id), 'Expired recovery'), 'Expired ' + kind)
    assert.deepEqual(meta(a.id), snapshot); assert.equal(fileHash(originalFile), originalHash)
  })
  await test('fresh recovery is silent, keeps old history and stable directory/permissions/memory/model/effort, and marks pending new session', async () => {
    assert.ok(forkId); const r = await quiet(() => call('recoverTask', a.id, 'fresh', forkId), 'Fresh selection'); assert.equal(r.ok, true, r.error)
    freshId = active(a.id); assert.notEqual(freshId, forkId); assert.notEqual(freshId, a.id); sessionMeta(a.id, 'fresh', freshId); assert.equal(meta(a.id).sessionPending, true); sameTask(a.id, aInv)
    const h = await history(a.id); assert.ok(h.some(m => m.type === 'desk_session')); assert.ok(JSON.stringify(h).includes(a.marker)); assert.ok(JSON.stringify(h).includes(forkMarker))
    assert.equal(fs.readFileSync(aMemoryFile, 'utf8'), aMemoryFixture); await listUnique(a.id)
  })
  await test('fresh follow-up uses new native sessionId and sends no old user/assistant dialogue or summary', async () => {
    assert.ok(freshId); freshMarker = marker('FRESH_FOLLOWUP'); await successfulTurn(await send(a.id, freshMarker), freshId)
    const text = JSON.stringify(requestFor(freshMarker)[0].body.messages)
    for (const old of [a.marker, a.replyMarker, forkMarker]) assert.ok(!text.includes(old), 'Fresh sent old dialogue: ' + old)
    assert.ok(!text.includes('CTX_LOCAL_SUMMARY')); assert.equal(!!meta(a.id).sessionPending, false); assert.equal(engine.__qaOptions(a.id).sessionId, freshId); assert.ok(!engine.__qaOptions(a.id).resume)
    assert.equal(fileHash(originalFile), originalHash); sameTask(a.id, aInv)
    const info = await quiet(() => call('contextUsage', a.id, false), 'Fresh context'); assert.equal(info?.sessionId, freshId); await listUnique(a.id)
  })
  await test('two concurrent recoveries with same expected ID produce exactly one new session and never call model', async () => {
    const previous = active(a.id), before = meta(a.id), count = before.sessions.length
    const replies = await quiet(() => Promise.all([call('recoverTask', a.id, 'fresh', previous), call('recoverTask', a.id, 'fork', previous)]), 'Concurrent recovery')
    assert.equal(replies.filter(r => r.ok).length, 1, JSON.stringify(replies)); refused(replies.find(r => !r.ok), 'Concurrent loser')
    assert.equal(meta(a.id).sessions.length, count + 1); assert.notEqual(active(a.id), previous); sameTask(a.id, aInv); await listUnique(a.id)
    const kind = meta(a.id).sessions.find(s => s.id === active(a.id)).kind
    // Normalize the final restart fixture to a fresh session if the fork won the race.
    if (kind !== 'fresh') { const r = await quiet(() => call('recoverTask', a.id, 'fresh', active(a.id)), 'Final fresh selection'); assert.equal(r.ok, true, r.error) }
    freshId = active(a.id); freshMarker = marker('FINAL_FRESH'); await successfulTurn(await send(a.id, freshMarker), freshId)
    const text = JSON.stringify(requestFor(freshMarker)[0].body.messages); for (const old of [a.marker, a.replyMarker, forkMarker]) assert.ok(!text.includes(old))
  })
  await test('compacted task can fork and continue on a real copied summary session, preserving original ID', async () => {
    assert.ok(compact); const r = await quiet(() => call('recoverTask', compact.id, 'fork', active(compact.id)), 'Compacted fork'); assert.equal(r.ok, true, r.error); compactFork = active(compact.id)
    sessionMeta(compact.id, 'fork', compactFork); compactForkMarker = marker('COMPACT_FORK_FOLLOWUP'); await successfulTurn(await send(compact.id, compactForkMarker), compactFork)
    const expanded = await history(compact.id)
    assert.equal(expanded.filter(m => m.subtype === 'compact_boundary').length, 2, 'Both original boundaries must survive fork without duplicates')
    assert.ok(expanded.some(m => m.type === 'user' && JSON.stringify(m.message).includes(compact.marker)), 'Pre-compact dialogue should be visible, not just a summary')
    assert.ok(JSON.stringify(requestFor(compactForkMarker)[0].body.messages).includes('CTX_LOCAL_SUMMARY')); sameTask(compact.id, compactInv); await listUnique(compact.id)
  })
  await test('fresh session chosen but never sent persists for restart with no hidden model turn', async () => {
    pending = await create('PENDING', { dir: 'shared', memory: 'off' }); pending.invariant = invariant(pending.id)
    const r = await quiet(() => call('recoverTask', pending.id, 'fresh', pending.id), 'Pending fresh selection'); assert.equal(r.ok, true, r.error); pending.active = active(pending.id); assert.equal(meta(pending.id).sessionPending, true)
    const before = actionMeta(pending.id)
    refused(await quiet(() => call('compactTask', pending.id, ''), 'Pending compact'), 'Pending compact')
    for (const kind of ['fork', 'fresh']) refused(await quiet(() => call('recoverTask', pending.id, kind, pending.active), 'Pending duplicate recovery'), 'Pending ' + kind)
    assert.deepEqual(actionMeta(pending.id), before)
    assert.equal(await engine.releaseRuntime(pending.id), true); await quiet(async () => { await history(pending.id); await listUnique(pending.id); const info = await call('contextUsage', pending.id, false); if (info) assert.equal(info.sessionId, pending.active) }, 'Pending fresh inspection')
    assert.equal(meta(pending.id).sessionPending, true); sameTask(pending.id, pending.invariant)
  })
  await test('one-shot supplier anti-abuse HTTP 403 preserves real assistant/result/history and forks within original task without retry or automatic message', async () => {
    const risk = await create('RISK403'), expected = invariant(risk.id), sid = active(risk.id), m = marker('SUPPLIER_RISK403')
    const c = await send(risk.id, m, 'risk403'); assert.equal(c.r.ok, true, c.r.error)
    const result = await done(risk.id, c.index), actualEvents = taskEvents(risk.id, c.index).map(e => e.payload.msg), originalMeta = meta(risk.id)
    const oldHistory = await history(risk.id)
    assert.equal(oldHistory.filter(x => x.error === 'authentication_failed').length, 1, 'Reopened provider error must be recognized once')
    const sample = { taskId: risk.id, originalSessionId: sid, marker: m, prompt: prompt(m, 'risk403'), metaBeforeFork: originalMeta, result, assistant: actualEvents.filter(e => e.type === 'assistant'), sdkEvents: actualEvents, productHistoryBeforeFork: oldHistory, requests: requestFor(m), responses: fs.readFileSync(path.join(reports, 'responses.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(r => r.marker === m) }
    fs.writeFileSync(path.join(reports, 'risk403-sample.json'), JSON.stringify(sample, null, 2) + '\n')
    assert.equal(result.is_error, true, 'One-shot 403 did not produce a failed real CLI result; review sample, not mocked UI')
    assert.equal(sample.responses.length, 1); assert.equal(sample.responses[0].status, 403)
    assert.equal(requestFor(m).length, 1, 'Official CLI unexpectedly retried a permission_error 403')
    assert.equal(resultEvents(risk.id, c.index).length, 1); assert.ok(sample.assistant.length, 'Need real assistant error form for upgrade evidence')
    const actualText = JSON.stringify(actualEvents); assert.ok(actualText.includes('反滥用机制')); assert.ok(actualText.includes('11111111-2222-4333-8444-555555555555')); assert.ok(actualText.includes('2026010100000000000000000000DemoRequest'))
    assert.ok(JSON.stringify(oldHistory).includes('反滥用机制'), 'Old failed history must remain readable')
    const eventIndex = events.length, count = modelRows().length
    const r = await quiet(() => call('recoverTask', risk.id, 'fork', sid), '403 fork without retry'); assert.equal(r.ok, true, r.error)
    const next = active(risk.id); assert.notEqual(next, sid); sessionMeta(risk.id, 'fork', next); sameTask(risk.id, expected)
    assert.equal(modelRows().length, count); assert.equal(requestFor(m).length, 1); assert.equal(resultEvents(risk.id, eventIndex).length, 0, 'Fork must not automatically resend the failed message')
    const after = await history(risk.id); assert.ok(JSON.stringify(after).includes('反滥用机制')); await listUnique(risk.id)
    const native = await stableTranscript(sid); fs.copyFileSync(native.file, path.join(reports, 'risk403-native-source.jsonl'))
    Object.assign(sample, { fork: { result: r, activeSessionId: next, meta: meta(risk.id), modelRequestsBefore: count, modelRequestsAfter: modelRows().length, emittedResults: resultEvents(risk.id, eventIndex).length }, productHistoryAfterFork: after, nativeSource: native, nativeSourceCopy: path.join(reports, 'risk403-native-source.jsonl') })
    fs.writeFileSync(path.join(reports, 'risk403-sample.json'), JSON.stringify(sample, null, 2) + '\n')
  })
  await test('persist fork/fresh/pending bindings and source transcript evidence for independent Electron restart', async () => {
    assert.ok(freshId && compactFork && pending?.active, 'Recovery fixtures incomplete')
    for (const id of [a.id, compact.id, pending.id]) await engine.releaseRuntime(id)
    const tasks = [
      { id: a.id, kind: 'fresh', active: freshId, pending: false, invariant: aInv, originalMarker: a.marker, oldMarkers: [a.marker, a.replyMarker, forkMarker], memoryDir: aMemoryDir, memoryFile: aMemoryFile, memoryFixture: aMemoryFixture },
      { id: compact.id, kind: 'fork', active: compactFork, pending: false, invariant: compactInv, originalMarker: compact.marker, oldMarkers: [], forkContextMarker: 'CTX_LOCAL_SUMMARY', memoryDir: await engine.memoryDirOf({ taskId: compact.id }) },
      { id: pending.id, kind: 'fresh', active: pending.active, pending: true, invariant: pending.invariant, originalMarker: pending.marker, oldMarkers: [pending.marker], memoryDir: await engine.memoryDirOf({ taskId: pending.id }) }
    ]
    for (const t of tasks) { t.sourceHashes = []; for (const s of meta(t.id).sessions.filter(s => s.id !== t.active)) { try { t.sourceHashes.push({ id: s.id, ...await stableTranscript(s.id) }) } catch { /* A fresh session never sent has no official transcript yet. */ } } }
    store.flushStore(); const persisted = JSON.parse(fs.readFileSync(path.join(process.env.DESKCODE_USERDATA, 'data/tasks.json')))
    for (const t of tasks) { assert.equal(persisted[t.id].activeSessionId, t.active); assert.equal(!!persisted[t.id].sessionPending, t.pending); sessionMeta(t.id, t.kind, t.active) }
    fs.writeFileSync(savedFile, JSON.stringify({ pid: process.pid, tasks }, null, 2) + '\n')
  })
  return summary()
  function summary(blocked) { return { phase, pid: process.pid, electron: process.versions.electron, passed: results.filter(r => r.status === 'pass').length, failed: results.filter(r => r.status === 'fail').length + (blocked ? 1 : 0), blocked, tests: results, scope: 'Production main/preload/renderer task IPC and agreed engine exports; real installed official SDK/native CLI; actual transcripts and raw loopback requests. No real provider or Windows/macOS guarantee.' } }
}
module.exports = { runSuite }
