'use strict'
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const profile = process.env.FA_PROFILE, project = process.env.FA_PROJECT, root = process.env.FA_ROOT
const phase = process.argv[2], log = path.join(root, 'cli-' + phase + '.jsonl')
const events = [], actions = [], no = () => {}, memoryDir = id => path.join(profile, 'memory/tasks', id)
const env = { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, FA_ROOT: root, FA_LOG: log }
globalThis.__fullAccess = { mods: {
  claude: { buildSpawnEnv: async () => ({ ...env }), findClaude: async () => ({ path: process.env.FA_CLI, version: 'offline-fixture' }), trustedByClaudeCode: () => false },
  taskdir: { carryProjectMemory: () => 0, clearMemory: () => 0, copyMemory: () => { throw Error('unexpected copy') }, createTaskDir: async () => { throw Error('test requires shared directory') }, listMemory: () => [], memoryZoneOf: p => p.match(/^(.*\/memory\/(?:tasks|projects)\/[^/]+)/)?.[1] || null, projectMemoryDir: p => path.join(profile, 'memory/projects', crypto.createHash('sha256').update(p).digest('hex').slice(0, 12)), readMemoryFile: () => ({ ok: false }), samePlace: (a, b) => path.resolve(a) === path.resolve(b), taskMemoryDir: memoryDir },
  notify: { closeStale: () => [], notify: no, resolveForTask: no },
  files: { isExistingFile: p => fs.existsSync(p) && fs.statSync(p).isFile(), scanChangedFiles: async () => [] },
  services: { bgEndForTask: no, bgRunningFor: () => false, bgUpsert: no, setBgStopper: no, addService: input => { actions.push(input); return { ...input, id: crypto.randomUUID() } }, findService: no, getLogs: () => ({ lines: [] }), isServiceLive: () => false, listBgTasks: () => [], listServices: () => [], restartService: no, startService: no, stopService: no, updateService: no, waitSettled: no },
  folders: { mapMoved: p => p, movesOf: () => [], onFolderMoved: no, replacePrefix: (p, from, to) => p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : null, setTaskDirs: no, syncFolders: no },
  oplog: { oplog: no, summarizeToolInput: (_name, input) => JSON.stringify(input) }
} }
const { engine, store } = require(process.env.FA_BUILD)
store.initStore(); engine.setEmitter((channel, payload) => events.push({ channel, payload }))
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, name) { const end = Date.now() + 6000; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(15) } throw Error('timeout: ' + name) }
const rows = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
const spawns = () => rows().filter(r => r.event === 'spawn')
const disk = () => JSON.parse(fs.readFileSync(path.join(profile, 'data/tasks.json'), 'utf8'))
const stateFile = path.join(root, 'expected.json')
async function settled(id) { await until(() => !engine.isTaskBusy(id), 'turn settles'); assert.equal(store.getTaskMeta(id).lastError, undefined) }
async function create(extra = {}) { const id = crypto.randomUUID(); const r = await engine.createTask({ id, cwd: project, text: 'DONE', images: [], model: '', permissionMode: 'default', setup: { dir: 'shared', memory: 'task' }, ...extra }); return { id, ...r } }
async function deniedSend(id, text) {
  await engine.sendMessage(id, text, [])
  const req = await until(() => engine.pendingPermissions().find(p => p.taskId === id), 'real pending write')
  assert.equal(req.toolName, 'Write'); await engine.respondPermission(req.requestId, { behavior: 'deny' }); await settled(id)
}
async function guards() {
  store.addProject(project); store.trustPath(project)
  for (const confirmed of [undefined, false, 'true', 1]) {
    const id = crypto.randomUUID(), before = spawns().length
    await assert.rejects(create({ id, permissionMode: 'bypassPermissions', ...(confirmed === undefined ? {} : { fullAccessConfirmed: confirmed }) }))
    assert.equal(spawns().length, before, 'unconfirmed create must not spawn'); assert.equal(store.getTaskMeta(id), undefined, 'rejected create must not leave upgraded metadata')
  }
  console.log('PASS absent/false/nonboolean confirmation rejects create before spawn or metadata mutation')
  const b = await create({ fullAccessConfirmed: true }); await settled(b.id)
  assert.equal(store.getTaskMeta(b.id).fullAccessConfirmed === true, false, 'confirmation on a safe mode cannot become a latent upgrade grant')
  const before = spawns().length
  await assert.rejects(engine.setPermissionMode(b.id, 'bypassPermissions')); assert.equal(store.getTaskMeta(b.id).permissionMode, 'default'); assert.equal(spawns().length, before)
  const hold = await create({ text: 'HOLD' })
  assert.equal(engine.isTaskBusy(hold.id), true)
  await assert.rejects(engine.setPermissionMode(hold.id, 'bypassPermissions', true))
  assert.equal(store.getTaskMeta(hold.id).permissionMode, 'default'); assert.equal(rows().some(r => r.session === hold.id && r.row?.request?.mode === 'bypassPermissions'), false)
  await until(() => rows().some(r => r.session === hold.id && r.row?.type === 'user' && r.row.message.content === 'HOLD'), 'CLI consumed held turn')
  await engine.interrupt(hold.id); await settled(hold.id)
  console.log('PASS running task cannot silently upgrade even with confirmation')
  const marker = path.join(root, 'pending-must-not-write')
  await engine.sendMessage(b.id, 'WRITE ' + marker, [])
  const pending = await until(() => engine.pendingPermissions().find(p => p.taskId === b.id), 'pending write')
  await assert.rejects(engine.setPermissionMode(b.id, 'bypassPermissions', true))
  await assert.rejects(engine.respondPermission(pending.requestId, { behavior: 'allow', switchMode: 'bypassPermissions' }))
  assert.equal(engine.pendingPermissions().some(p => p.requestId === pending.requestId), true); assert.equal(fs.existsSync(marker), false)
  await engine.respondPermission(pending.requestId, { behavior: 'deny' }); await settled(b.id); assert.equal(fs.existsSync(marker), false)
  console.log('PASS pending approval survives rejected full-access switch and cannot execute without explicit approval')
  const untrusted = path.join(root, 'untrusted'); fs.mkdirSync(untrusted)
  await assert.rejects(create({ cwd: untrusted, permissionMode: 'bypassPermissions', fullAccessConfirmed: true }), /UNTRUSTED/)
  const legacy = crypto.randomUUID()
  store.upsertTaskMeta(legacy, { cwd: project, title: 'legacy bypass', source: 'desk', permissionMode: 'bypassPermissions', classicImport: { kind: 'directory', version: 1 }, memory: 'task', dirMode: 'folder' }); store.flushStore()
  const oldSpawns = spawns().length
  try { await engine.sendMessage(legacy, 'DONE', []) } catch (_) { /* Reject or safe downgrade is permitted; bypass is not. */ }
  await sleep(100)
  assert.equal(spawns().slice(oldSpawns).some(s => s.args.includes('bypassPermissions') || s.args.includes('--allow-dangerously-skip-permissions')), false, 'legacy archive must never authorize bypass')
  console.log('PASS full access does not grant directory trust and old bypass archive does not authorize unsafe spawn')
  engine.shutdownAll()
}
async function seed() {
  store.addProject(project); store.trustPath(project)
  const a = await create({ permissionMode: 'bypassPermissions', fullAccessConfirmed: true }); await settled(a.id)
  const b = await create(); await settled(b.id)
  assert.equal(a.task.fullAccessConfirmed, true); assert.equal(store.getTaskMeta(a.id).fullAccessConfirmed, true)
  const marker = path.join(root, 'seed-a-write')
  await engine.sendMessage(a.id, 'WRITE ' + marker, []); await settled(a.id)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'offline-approved\n'); assert.equal(engine.pendingPermissions().length, 0)
  const spawn = spawns().find(s => s.session === a.id); assert.ok(spawn.args.includes('--allow-dangerously-skip-permissions')); assert.equal(spawn.args[spawn.args.indexOf('--permission-mode') + 1], 'bypassPermissions'); assert.deepEqual(spawn.credentialKeys, [])
  const bMarker = path.join(root, 'seed-b-denied'); await deniedSend(b.id, 'WRITE ' + bMarker); assert.equal(fs.existsSync(bMarker), false)
  const foreign = path.join(memoryDir(b.id), 'MEMORY.md')
  await engine.sendMessage(a.id, 'WRITE ' + foreign, []); await settled(a.id); assert.equal(fs.existsSync(foreign), false); assert.ok(rows().some(r => r.event === 'hook-deny' && r.target === foreign))
  store.flushStore(); assert.equal(disk()[a.id].fullAccessConfirmed, true); assert.equal(disk()[b.id].permissionMode, 'default'); assert.notEqual(disk()[b.id].fullAccessConfirmed, true)
  fs.writeFileSync(stateFile, JSON.stringify({ a: a.id, b: b.id }))
  console.log('PASS explicitly confirmed A writes via controlled CLI, B still asks/denies, actual memory hook blocks cross-task write, and disk stores A only')
}
async function restart() {
  const { a, b } = JSON.parse(fs.readFileSync(stateFile))
  const tasks = await engine.listTasks(), aa = tasks.find(t => t.id === a), bb = tasks.find(t => t.id === b)
  assert.equal(aa.permissionMode, 'bypassPermissions'); assert.equal(aa.fullAccessConfirmed, true); assert.equal(bb.permissionMode, 'default'); assert.notEqual(bb.fullAccessConfirmed, true)
  const marker = path.join(root, 'restart-a-write')
  await engine.sendMessage(a, 'WRITE ' + marker, []); await settled(a); assert.equal(fs.existsSync(marker), true)
  assert.ok(spawns().find(s => s.session === a).args.includes('--resume'))
  await engine.setPermissionMode(a, 'default', false)
  assert.equal(store.getTaskMeta(a).permissionMode, 'default'); assert.notEqual(store.getTaskMeta(a).fullAccessConfirmed, true)
  await assert.rejects(engine.setPermissionMode(a, 'bypassPermissions'))
  assert.equal(store.getTaskMeta(a).permissionMode, 'default')
  const denied = path.join(root, 'revoked-a-denied'); await deniedSend(a, 'WRITE ' + denied); assert.equal(fs.existsSync(denied), false)
  store.flushStore(); assert.notEqual(disk()[a].fullAccessConfirmed, true); assert.equal(disk()[b].permissionMode, 'default')
  console.log('PASS independent restart restores A confirmation and resume only; safe mode revokes grant and omitted reconfirmation cannot re-upgrade')
}
async function revokedRestart() {
  const { a, b } = JSON.parse(fs.readFileSync(stateFile))
  assert.equal(store.getTaskMeta(a).permissionMode, 'default'); assert.notEqual(store.getTaskMeta(a).fullAccessConfirmed, true)
  await assert.rejects(engine.setPermissionMode(a, 'bypassPermissions'))
  const marker = path.join(root, 'revoked-restart-denied'); await deniedSend(a, 'WRITE ' + marker); assert.equal(fs.existsSync(marker), false)
  assert.equal(spawns().some(s => s.args.includes('--allow-dangerously-skip-permissions')), false)
  assert.equal(store.getTaskMeta(b).permissionMode, 'default')
  await engine.setPermissionMode(a, 'bypassPermissions', true)
  const regrant = path.join(root, 'explicit-regrant'); await engine.sendMessage(a, 'WRITE ' + regrant, []); await settled(a); assert.equal(fs.existsSync(regrant), true)
  console.log('PASS revoked grant remains revoked across another process restart; only fresh explicit confirmation re-enables A')
}
;(async () => { try { await ({ guards, seed, restart, 'revoked-restart': revokedRestart })[phase]() } finally { engine.shutdownAll(); store.flushStore() } })().catch(e => { console.error(e.stack); process.exitCode = 1 })
