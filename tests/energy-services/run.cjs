// No production build, package installation or real user data. All generated files live in /tmp/dc315-services.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createRequire } = require('node:module')
const repo = path.resolve(__dirname, '../..')
const requireRepo = createRequire(path.join(repo, 'package.json'))
const tmp = '/tmp/dc315-services'
const baseline = process.argv.includes('--before')
const label = baseline ? 'before' : 'after'
let fixtureId = 0

class Clock {
  now = 1_800_000_000_000
  next = 1
  jobs = new Map()
  callbacks = { interval: 0, timeout: 0 }
  add(fn, ms, interval) { const id = this.next++; this.jobs.set(id, { fn, ms, interval, at: this.now + ms }); return id }
  clear(id) { this.jobs.delete(id) }
  async advance(ms) {
    const end = this.now + ms
    for (;;) {
      const item = [...this.jobs.entries()].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!item) break
      const [id, job] = item
      this.now = job.at
      if (job.interval) { job.at += job.ms; this.callbacks.interval++ } else { this.jobs.delete(id); this.callbacks.timeout++ }
      job.fn()
      for (let i = 0; i < 8; i++) await Promise.resolve()
    }
    this.now = end
  }
  intervals() { return [...this.jobs.values()].filter((j) => j.interval).map((j) => j.ms).sort((a, b) => a - b) }
}

async function bundle(kind) {
  const { rolldown } = await import(requireRepo.resolve('rolldown'))
  const original = kind === 'main' ? 'services.ts' : 'Services.tsx'
  const source = baseline ? path.join(tmp, 'before', original) : path.join(repo, kind === 'main' ? 'src/main/services.ts' : 'src/renderer/src/components/Services.tsx')
  const input = path.join(tmp, `${label}-${original}`)
  const probe = kind === 'main' ? '\nexport const energyProbe = { lives, bg, ensureLoops, tailTick, statTick, portTick, onExit, markReady, readTail, flushLog };\n' : '\nexport { useNow, Line };\n'
  fs.writeFileSync(input, fs.readFileSync(source, 'utf8') + probe)
  const build = await rolldown({ input, platform: 'node', external: (id) => id !== '@shared/services', resolve: { alias: { '@shared': path.join(repo, 'src/shared') } }, transform: { jsx: { runtime: 'automatic' } } })
  try { return (await build.generate({ format: 'cjs' })).output.find((o) => o.type === 'chunk').code }
  finally { await build.close() }
}
function context(clock, localRequire) {
  class FakeDate extends Date { constructor(...args) { super(...(args.length ? args : [clock.now])) } static now() { return clock.now } }
  const module = { exports: {} }
  return vm.createContext({ require: localRequire, module, exports: module.exports, console, Buffer, TextDecoder, Date: FakeDate, process: { ...process }, setTimeout: (fn, ms) => clock.add(fn, ms, false), clearTimeout: (id) => clock.clear(id), setInterval: (fn, ms) => clock.add(fn, ms, true), clearInterval: (id) => clock.clear(id) })
}
function mainHarness(code, opts = {}) {
  const root = opts.root || path.join(tmp, `${label}-fixture-${fixtureId++}`)
  if (!opts.root) fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  const clock = new Clock()
  const calls = { stat: 0, ps: 0, spawn: 0 }
  const events = []
  const notices = []
  let nextPid = 4242
  const children = new Map()
  const stopped = new Set()
  let responder = async (cmd) => { if (cmd === 'ps') { calls.ps++; return { stdout: `${nextPid} 1 ${nextPid} 2.5 10240\n${nextPid + 1} ${nextPid} ${nextPid} 1.5 2048`, stderr: '' } } return { stdout: '', stderr: '' } }
  const fakeFs = { ...fs, statSync: (...args) => { calls.stat++; return fs.statSync(...args) } }
  const spawn = (...args) => { calls.spawn++; const child = new EventEmitter(); child.pid = nextPid++; child.stdin = new EventEmitter(); child.stdin.write = () => true; child.unref = () => {}; children.set(child.pid, child); return child }
  const localRequire = (id) => {
    if (id === 'node:fs') return fakeFs
    if (id === 'node:child_process') return { ...require(id), spawn: opts.realProcesses ? require(id).spawn : spawn }
    if (id === './claude') return { loadShellEnv: async () => ({ ...process.env }), run: (...args) => responder(...args) }
    if (id === './store') return { dataDir: () => root, allTaskMeta: () => ({}) }
    if (id === './notify') return { notify: (n) => notices.push(n), resolveRef: () => {} }
    if (id === './oplog') return { oplog: () => {} }
    if (id === './folders') return { onFolderMoved: () => {}, replacePrefix: () => null }
    return requireRepo(id)
  }
  const ctx = context(clock, localRequire)
  ctx.process.platform = opts.platform || 'linux'
  ctx.process.kill = opts.realProcesses ? process.kill.bind(process) : (pid, sig) => { if (opts.exitOnSignal && sig && children.has(Math.abs(pid))) { const root = Math.abs(pid); if (stopped.has(root)) return; stopped.add(root); children.get(root).emit('exit', null, sig); return } if ((opts.dead || opts.eperm || stopped.has(pid)) && pid > 0) { const e = new Error('gone'); e.code = opts.eperm ? 'EPERM' : 'ESRCH'; throw e } }
  vm.runInContext(code, ctx)
  const api = ctx.module.exports
  // init has only a finite save/change timeout when there are no persisted services.
  api.initServices((channel, payload) => events.push({ channel, payload }))
  return { api, probe: api.energyProbe, clock, root, calls, events, notices, setResponder: (fn) => { responder = fn } }
}
function rendererHarness(code) {
  const clock = new Clock()
  let state = { services: [], bgTasks: [], svcSel: null }
  let cursor = 0
  const slots = []
  const effects = []
  const memo = (fn) => ({ memoized: true, render: fn })
  const react = {
    memo,
    useState: (initial) => { const i = cursor++; slots[i] ??= { value: initial }; return [slots[i].value, (v) => { slots[i].value = typeof v === 'function' ? v(slots[i].value) : v }] },
    useMemo: (fn) => fn(), useRef: (value) => ({ current: value }),
    useEffect: (fn, deps) => { const i = cursor++; const old = slots[i]; if (!old || deps.some((v, j) => v !== old.deps[j])) effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() } }) },
    useLayoutEffect: () => {}
  }
  const localRequire = (id) => {
    if (id === 'react') return react
    if (id === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
    if (id === '../store') return { useStore: (fn) => fn(state), projectServices: (all, cwd) => all.filter((v) => v.project === cwd) }
    if (id === '../api') return { api: {}, errMsg: String }
    if (id === '../utils') return { cx: (...s) => s.filter(Boolean).join(' '), fmtTime: () => '', ago: () => '' }
    if (id === './ui' || id === 'lucide-react') return new Proxy({}, { get: (_, p) => String(p) })
    return requireRepo(id)
  }
  const ctx = context(clock, localRequire)
  vm.runInContext(code, ctx)
  const api = ctx.module.exports
  return { api, clock, render: (next) => { state = next; cursor = 0; const tree = api.ServicesTab({ cwd: '/project', taskId: 'task' }); effects.splice(0).forEach((fn) => fn()); return tree } }
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const service = (status = 'running') => ({ id: 'svc-test', name: 'test', project: '/project', command: 'echo test', cwd: '/project', origin: 'user', ready: { kind: 'none' }, run: { status, runId: 'run', pid: 4242, ports: [], urls: [], canInput: false }, runs: [] })
async function measure(mainCode, rendererCode) {
  const result = {}
  const idle = mainHarness(mainCode); await idle.clock.advance(1000); idle.clock.callbacks = { interval: 0, timeout: 0 }; await idle.clock.advance(60_000)
  result.emptyMain = { callbacks: idle.clock.callbacks.interval, ps: idle.calls.ps, stat: idle.calls.stat }
  const bg = mainHarness(mainCode); await bg.clock.advance(1000); bg.api.bgUpsert({ id: 'quiet', taskId: 'task', description: 'unwatched background' }); bg.clock.callbacks = { interval: 0, timeout: 0 }; await bg.clock.advance(60_000)
  result.unwatchedBg = { callbacks: bg.clock.callbacks.interval, ps: bg.calls.ps, stat: bg.calls.stat, intervals: bg.clock.intervals() }
  const complete = mainHarness(mainCode); await complete.clock.advance(1000); const output = path.join(complete.root, 'completed.out'); fs.writeFileSync(output, 'complete\n'); complete.api.setWatched(['bg:done']); complete.api.bgUpsert({ id: 'done', taskId: 'task', description: 'done', outputFile: output }); complete.api.bgUpsert({ id: 'other', taskId: 'task', description: 'unwatched' }); complete.api.bgUpsert({ id: 'done', taskId: 'task', status: 'completed' }); complete.calls.stat = 0; complete.clock.callbacks = { interval: 0, timeout: 0 }; await complete.clock.advance(60_000)
  result.completedWatchedBgWithOtherRunning = { callbacks: complete.clock.callbacks.interval, stat: complete.calls.stat }
  const stats = mainHarness(mainCode); await stats.clock.advance(1000); const v = service(); const l = { def: v, run: v.run, child: {}, lines: [], emitBuf: [], timers: [], waiters: [], logBytes: 0, logBuf: '', actor: 'system', seq: 0 }; stats.probe.lives.set(v.id, l); stats.probe.ensureLoops(); stats.events.length = 0; await stats.clock.advance(60_000)
  result.unchangedMetrics = { ps: stats.calls.ps, changes: stats.events.filter((e) => e.channel === 'services:changed').length }
  const r = rendererHarness(rendererCode); const state = { services: [], bgTasks: [], svcSel: null }; r.render(state); await r.clock.advance(60_000); result.emptyRendererCallbacks = r.clock.callbacks.interval
  r.clock.callbacks.interval = 0; r.render({ ...state, services: [service('exited')].map((v) => ({ ...v, run: { ...v.run, endedAt: r.clock.now - 120_000 } })) }); await r.clock.advance(60_000); result.historyRendererCallbacks = r.clock.callbacks.interval
  return result
}
async function regressions(mainCode, rendererCode) {
  let passed = 0
  async function check(name, fn) { await fn(); passed++; console.log(`PASS ${name}`) }
  await check('empty and unwatched background have no monitoring intervals', async () => { const h = mainHarness(mainCode); await h.clock.advance(1000); h.api.bgUpsert({ id: 'b', taskId: 't', description: 'quiet' }); assert.deepEqual(h.clock.intervals(), []); await h.clock.advance(60_000); assert.equal(h.calls.ps, 0) })
  await check('watch starts 250ms tail only; unwatch stops; completion retains final partial line', async () => { const h = mainHarness(mainCode); const p = path.join(h.root, 'bg.out'); fs.writeFileSync(p, 'first\n'); h.api.bgUpsert({ id: 'b', taskId: 't', description: 'bg', outputFile: p }); h.api.setWatched(['bg:b']); assert.deepEqual(h.clock.intervals(), [250]); await h.clock.advance(250); assert.equal(h.api.getLogs('bg:b').lines[0].text, 'first'); h.api.setWatched([]); assert.deepEqual(h.clock.intervals(), []); fs.appendFileSync(p, 'last partial'); h.api.bgUpsert({ id: 'b', taskId: 't', status: 'completed' }); assert.equal(h.api.getLogs('bg:b').lines.at(-1).text, 'last partial'); assert.equal(h.api.listBgTasks()[0].canStop, false); assert.deepEqual(h.clock.intervals(), []) })
  await check('running services retain 250ms logs / 3s metrics; metrics aggregate descendants and suppress only identical updates', async () => { const h = mainHarness(mainCode); await h.clock.advance(1000); const v = service(); const l = { def: v, run: v.run, child: {}, lines: [], emitBuf: [], timers: [], waiters: [], logBytes: 0, logBuf: '', actor: 'system', seq: 0 }; h.probe.lives.set(v.id, l); h.probe.ensureLoops(); assert.deepEqual(h.clock.intervals(), [250, 3000]); await h.probe.statTick(); assert.equal(l.run.cpu, 4); assert.equal(l.run.memMB, 12); await h.clock.advance(120); h.events.length = 0; await h.probe.statTick(); await h.clock.advance(120); assert.equal(h.events.filter((e) => e.channel === 'services:changed').length, 0); h.setResponder(async () => ({ stdout: '4242 1 4242 9.0 20480', stderr: '' })); await h.probe.statTick(); await h.clock.advance(120); assert.equal(l.run.cpu, 9); assert.equal(l.run.memMB, 20); assert.equal(h.events.filter((e) => e.channel === 'services:changed').length, 1) })
  await check('slow metric queries do not overlap or mutate restarted/exited runs; rejection allows retry', async () => { const h = mainHarness(mainCode); const v = service(); const l = { def: v, run: v.run, child: {} }; h.probe.lives.set(v.id, l); let resolve; let requests = 0; h.setResponder(() => { requests++; return new Promise((r) => { resolve = r }) }); const work = h.probe.statTick(); await h.probe.statTick(); assert.equal(requests, 1); l.run = { ...v.run, runId: 'new' }; resolve({ stdout: '4242 1 4242 9 20000' }); await work; assert.equal(l.run.cpu, undefined); h.setResponder(async () => { throw Error('temporary') }); await h.probe.statTick(); h.setResponder(async () => ({ stdout: '4242 1 4242 5 1024' })); await h.probe.statTick(); assert.equal(l.run.cpu, 5) })
  await check('late port query cannot attach stale ports to a new run or revive idle timers', async () => { const h = mainHarness(mainCode); const v = service(); const l = { def: v, run: v.run, child: {} }; h.probe.lives.set(v.id, l); let resolve; h.setResponder((cmd) => cmd === 'ps' ? new Promise((r) => { resolve = r }) : Promise.resolve({ stdout: 'LISTEN 0 128 127.0.0.1:4321 0.0.0.0:* users:(("node",pid=4242,fd=1))' })); const work = h.probe.portTick(); l.run = { ...v.run, runId: 'new', status: 'exited' }; resolve({ stdout: '4242 1 4242 0 1024' }); await work; assert.deepEqual(plain(l.run.ports), []); assert.equal([...h.clock.jobs.values()].some((j) => j.ms === 6000), false) })
  await check('adopted missing PID is detected and monitoring stops', async () => { const h = mainHarness(mainCode, { dead: true }); const v = service(); const l = { def: v, run: { ...v.run, adopted: true }, lines: [], emitBuf: [], timers: [], waiters: [], logBytes: 0, logBuf: '', actor: 'system', seq: 0 }; h.probe.lives.set(v.id, l); h.setResponder(async () => ({ stdout: '99 1 99 0 1000' })); await h.probe.statTick(); assert.equal(l.run.status, 'exited'); assert.equal(l.run.cpu, undefined); assert.deepEqual(h.clock.intervals(), []) })
  await check('real POSIX service launch, final UTF-8 logs, exit status and history persist without user data', async () => { const h = mainHarness(mainCode, { realProcesses: true }); const v = h.api.addService({ name: 'real local test', project: h.root, cwd: '.', command: "printf '真实日志\\n'; printf 'final partial'; sleep 0.1", origin: 'user', ready: { kind: 'none' } }); const started = await h.api.startService(v.id); assert.ok(started.run.pid); await new Promise((resolve) => setTimeout(resolve, 500)); const current = h.api.listServices()[0]; assert.equal(current.run.status, 'exited'); assert.equal(current.run.exitCode, 0); assert.ok(h.api.getLogs(v.id).lines.some((l) => l.text === '真实日志')); assert.ok(h.api.getLogs(v.id).lines.some((l) => l.text === 'final partial')); assert.deepEqual(h.clock.intervals(), []); h.api.flushServices(); assert.equal(JSON.parse(fs.readFileSync(path.join(h.root, 'services.json'))).runs[v.id][0].status, 'exited') })
  await check('renderer hooks transition empty→running→history→empty with cleanup; log rows memoized', async () => { const h = rendererHarness(rendererCode); const state = { services: [], bgTasks: [], svcSel: null }; h.render(state); assert.deepEqual(h.clock.intervals(), []); h.render({ ...state, services: [service()] }); assert.deepEqual(h.clock.intervals(), [5000]); h.render({ ...state, services: [{ ...service('exited'), run: { ...service('exited').run, endedAt: h.clock.now } }] }); assert.deepEqual(h.clock.intervals(), [60_000]); h.render(state); assert.deepEqual(h.clock.intervals(), []); assert.equal(h.api.Line.memoized, true) })
  await check('completed watched logs over 4MB drain within original per-tick budget then stop', async () => { const h = mainHarness(mainCode); const p = path.join(h.root, 'large.out'); fs.writeFileSync(p, ('x'.repeat(3999) + '\n').repeat(1300) + 'FINAL\n'); h.api.setWatched(['bg:b']); h.api.bgUpsert({ id: 'b', taskId: 't', description: 'large', outputFile: p }); h.api.bgUpsert({ id: 'b', taskId: 't', status: 'completed' }); assert.deepEqual(h.clock.intervals(), [250]); await h.clock.advance(250); assert.equal(h.api.getLogs('bg:b').lines.at(-1).text, 'FINAL'); assert.deepEqual(h.clock.intervals(), []); assert.equal('tailPending' in h.api.listBgTasks()[0], false) })
  await check('Windows retains 5s stat interval; EPERM is not misreported as an exit', async () => { const win = mainHarness(mainCode, { platform: 'win32' }); const v = service(); win.probe.lives.set(v.id, { def: v, run: v.run, child: {} }); win.probe.ensureLoops(); assert.deepEqual(win.clock.intervals(), [250, 5000]); const h = mainHarness(mainCode, { eperm: true }); const l = { def: v, run: { ...v.run, adopted: true }, child: undefined }; h.probe.lives.set(v.id, l); h.setResponder(async () => ({ stdout: '99 1 99 0 1000' })); await h.probe.statTick(); assert.equal(l.run.status, 'running') })
  await check('start/input/stop/restart keep capabilities; detach preserves PID and adoption restarts monitors', async () => { const h = mainHarness(mainCode, { exitOnSignal: true }); const v = h.api.addService({ name: 'lifecycle', project: h.root, cwd: '.', command: 'user command unchanged', origin: 'user', ready: { kind: 'none' } }); const first = await h.api.startService(v.id); assert.ok(first.run.canInput); assert.equal(h.api.sendInput(v.id, 'hello'), true); await h.clock.advance(300); assert.equal(h.api.listServices()[0].run.status, 'running'); await h.api.stopService(v.id); assert.equal(h.api.listServices()[0].run.status, 'exited'); assert.deepEqual(h.clock.intervals(), []); const second = await h.api.startService(v.id); assert.notEqual(second.run.runId, first.run.runId); const third = await h.api.restartService(v.id); assert.notEqual(third.run.runId, second.run.runId); assert.deepEqual(h.clock.intervals(), [250, 3000]); await h.clock.advance(300); h.api.detachAll(); const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'services.json'))).runs[v.id][0]; assert.equal(persisted.pid, third.run.pid); assert.equal(persisted.status, 'running'); assert.ok(fs.existsSync(persisted.fifo)); const adopted = mainHarness(mainCode, { root: h.root }); await new Promise((resolve) => setTimeout(resolve, 0)); await adopted.clock.advance(1000); const resumed = adopted.api.listServices()[0]; assert.equal(resumed.run.adopted, true); assert.equal(resumed.run.pid, third.run.pid); assert.equal(resumed.run.canInput, true); assert.deepEqual(adopted.clock.intervals(), [250, 3000]); assert.ok(adopted.api.getLogs(v.id).lines.some((l) => l.text.includes('接管'))); adopted.api.flushServices() })
  await check('服务由另一任务启动和重启，保留创建者，接管后仍记录本次启动任务', async () => {
    const h = mainHarness(mainCode, { exitOnSignal: true })
    const v = h.api.addService({ name: '共享服务', project: h.root, cwd: '.', command: 'test', origin: 'user', taskId: 'creator', ready: { kind: 'none' } })
    const first = await h.api.startService(v.id, 'user', 'first')
    assert.equal(first.taskId, 'creator')
    assert.equal(first.run.taskId, 'first')
    await h.clock.advance(300)
    assert.equal((await h.api.startService(v.id, 'user', 'another')).run.taskId, 'first')
    const next = await h.api.restartService(v.id, 'agent', 'second')
    assert.equal(next.run.taskId, 'second')
    await h.clock.advance(300)
    h.api.detachAll()
    const db = JSON.parse(fs.readFileSync(path.join(h.root, 'services.json')))
    assert.deepEqual(db.runs[v.id].map(r => r.taskId), ['second', 'first'])
    const adopted = mainHarness(mainCode, { root: h.root })
    await new Promise(r => setTimeout(r, 0))
    await adopted.clock.advance(1000)
    const current = adopted.api.listServices()[0]
    assert.equal(current.run.adopted, true)
    assert.equal(current.taskId, 'creator')
    assert.equal(current.run.taskId, 'second')
    adopted.api.flushServices()
  })
  return passed
}
;(async () => {
  fs.mkdirSync(tmp, { recursive: true })
  const [mainCode, rendererCode] = await Promise.all([bundle('main'), bundle('renderer')])
  const measurements = await measure(mainCode, rendererCode)
  console.log(JSON.stringify({ label, measurements }, null, 2))
  const passed = baseline ? null : await regressions(mainCode, rendererCode)
  fs.writeFileSync(path.join(tmp, `${label}-results.json`), JSON.stringify({ label, measurements, passed }, null, 2) + '\n')
})().catch((e) => { console.error(e); process.exitCode = 1 })
