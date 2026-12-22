#!/usr/bin/env node
// Offline: AST-extract actual declarations and transpile them into VM contexts.
// Never import engine.ts, Electron, the real SDK, query(), or a model provider.
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const requireRepo = createRequire(join(repo, 'package.json'))
let ts
for (const candidate of [process.env.DESKCODE_TEST_TYPESCRIPT, 'typescript', resolve(dirname(process.execPath), '../lib/node_modules/typescript')].filter(Boolean)) {
  try {
    const compiler = requireRepo(candidate)
    if (typeof compiler.transpileModule === 'function') { ts = compiler; break }
  } catch { /* Only already-installed compiler APIs; never install dependencies. */ }
}
assert.ok(ts, '需要已安装的 TypeScript compiler API；可设置 DESKCODE_TEST_TYPESCRIPT。测试不下载或安装依赖。')
const plain = value => JSON.parse(JSON.stringify(value))
function compile(source, filename) {
  const result = ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true
  })
  const errors = (result.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error)
  assert.equal(errors.length, 0, errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'))
  return result.outputText
}
function extract(relative, names) {
  const filename = join(repo, relative), source = fs.readFileSync(filename, 'utf8')
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true)
  const wanted = new Set(names), declarations = []
  for (const node of ast.statements) {
    if (node.name && wanted.has(node.name.text)) declarations.push([node.name.text, node.getText(ast)])
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && wanted.has(declaration.name.text)) {
          const kind = node.declarationList.flags & ts.NodeFlags.Const ? 'const' : node.declarationList.flags & ts.NodeFlags.Let ? 'let' : 'var'
          declarations.push([declaration.name.text, `${kind} ${declaration.getText(ast)};`])
        }
      }
    }
  }
  assert.deepEqual(declarations.map(([name]) => name).sort(), [...wanted].sort(), `必须提取所有实际源码声明：${relative}`)
  return compile(declarations.map(([, text]) => text.replace(/^export\s+/, '')).join('\n') + `\nObject.assign(globalThis, { ${names.join(', ')} });\n`, filename)
}
function moduleFrom(relative, imports = {}) {
  const filename = join(repo, relative), module = { exports: {} }
  vm.runInNewContext(compile(fs.readFileSync(filename, 'utf8'), filename), {
    module, exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `禁止导入未列入白名单的模块：${name}`)
      return imports[name]
    }
  }, { filename, timeout: 1000 })
  return module.exports
}
const fileHelpers = moduleFrom('src/shared/files.ts')
const { validateDeliveryPaths, replaceDeliveryRecords } = moduleFrom('src/shared/delivery-records.ts', { './files': fileHelpers })
const { TaskTurns } = moduleFrom('src/main/taskTurns.ts')
const engineCode = extract('src/main/engine.ts', ['runtimeActive', 'publishFiles', 'showFile', 'trackBackground', 'toolKey', 'BG_STATUS', 'onMessage'])
const storeCode = extract('src/main/store.ts', ['getOutputs', 'addOutputs', 'setDeliveryOutputs'])
const existingFileCode = extract('src/main/files.ts', ['isExistingFile'])
const memoryCode = extract('src/main/taskdir.ts', ['real', 'realish', 'slashed', 'configDir', 'memoryZoneOf'])
const engineAst = ts.createSourceFile('engine.ts', fs.readFileSync(join(repo, 'src/main/engine.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
const publishHandlers = []
function findPublishHandler(node) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.getText(engineAst) === 'sdk' && node.expression.name.text === 'tool'
      && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'publish_files') {
    publishHandlers.push(node.arguments[3].getText(engineAst))
  }
  ts.forEachChild(node, findPublishHandler)
}
findPublishHandler(engineAst)
assert.equal(publishHandlers.length, 1, '必须提取正式 sdk.tool(publish_files) 的实际 handler；不调用 SDK')
const publishHandlerCode = compile(`globalThis.publishHandler = ${publishHandlers[0]};`, 'actual-publish-tool-handler.ts')

function fakeStore(initial = {}) {
  const snapshots = []
  const outputsFile = {
    data: plain(initial),
    save() { snapshots.push(JSON.stringify(this.data)) }
  }
  const context = vm.createContext({ outputsFile, replaceDeliveryRecords, Date })
  vm.runInContext(storeCode, context, { filename: 'actual-store-output-functions.js', timeout: 1000 })
  return { context, outputsFile, snapshots, persisted: () => snapshots.length ? JSON.parse(snapshots.at(-1)) : {} }
}
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'deskcode-delivery-backend-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project'), home = join(root, 'home'), data = join(root, 'data'), config = join(home, '.claude')
  for (const path of [cwd, home, data, config]) fs.mkdirSync(path, { recursive: true })
  const store = fakeStore(), events = [], logs = [], backgrounds = [], runtimes = new Map()
  const context = vm.createContext({
    Date, AbortController, structuredClone, runtimes, TaskTurns,
    join, resolve, basename, dirname, existsSync: fs.existsSync, realpathSync: fs.realpathSync, statSync: fs.statSync,
    homedir: () => home, dataDir: () => data, process: { platform: process.platform, env: {} },
    validateDeliveryPaths, resolveIn: fileHelpers.resolveIn,
    addOutputs: store.context.addOutputs, setDeliveryOutputs: store.context.setDeliveryOutputs,
    emit: (channel, payload) => events.push({ channel, payload: plain(payload) }),
    oplog: (...args) => logs.push(plain(args)), bgUpsert: value => backgrounds.push(plain(value)),
    summarizeToolInput: () => 'offline fixture',
    console: { error: (...args) => logs.push(['console.error', ...args.map(String)]) }
  })
  for (const [code, filename] of [[existingFileCode, 'actual-isExistingFile.js'], [memoryCode, 'actual-memoryZoneOf.js'], [engineCode, 'actual-engine-delivery-functions.js']]) {
    vm.runInContext(code, context, { filename, timeout: 1000 })
  }
  function runtime(taskId = 'task', turnId = 'turn-1') {
    const turns = new TaskTurns()
    if (turnId) { turns.enqueue({ uuid: turnId }); turns.takeNext() }
    const rt = {
      taskId, cwd, env: { CLAUDE_CONFIG_DIR: config }, turns, abort: new AbortController(),
      state: turnId ? 'running' : 'idle', interrupted: false, pending: new Map(),
      pendingWrites: new Map(), turnFiles: new Set(), bgCmds: new Map(), toolIds: new Map()
    }
    runtimes.set(taskId, rt)
    return rt
  }
  const rt = runtime()
  context.rt = rt
  vm.runInContext(publishHandlerCode, context, { filename: 'actual-publish-tool-handler.js', timeout: 1000 })
  function file(relative, contents = 'offline artifact\n') {
    const path = resolve(cwd, relative)
    assert.ok(path.startsWith(root + '/'), 'fixture 文件不能逃出临时目录')
    fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, contents)
    return path
  }
  function tool(paths, { id = 'publish-1', target = rt, child = false, viaMessage = false, name = 'mcp__deskcode__publish_files', extra = {} } = {}) {
    const msg = { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { paths } }] }, ...extra }
    if (child) msg.parent_tool_use_id = 'parent-agent'
    context[viaMessage ? 'onMessage' : 'trackBackground'](target, msg)
    return msg
  }
  function nextTurn(turnId = 'turn-2', target = rt) {
    assert.equal(target.turns.finish({ uuid: `result-${target.turns.active.uuid}`, user_message_uuid: target.turns.active.uuid }).accepted, true)
    target.turns.enqueue({ uuid: turnId }); target.turns.takeNext()
  }
  const outputs = taskId => plain(store.context.getOutputs(taskId ?? rt.taskId))
  return { root, cwd, home, data, config, rt, context, runtime, file, tool, nextTurn, outputs, store, events, logs, backgrounds, runtimes }
}
function rejectsWithoutChanges(h, action, pattern) {
  const before = JSON.stringify(h.store.outputsFile.data), saves = h.store.snapshots.length, events = h.events.length, logs = h.logs.length
  assert.throws(action, pattern)
  assert.equal(JSON.stringify(h.store.outputsFile.data), before, '失败不得替换交付记录')
  assert.equal(h.store.snapshots.length, saves, '失败不得触发保存')
  assert.equal(h.events.length, events, '失败不得 emit outputs:changed')
  assert.equal(h.logs.length, logs, '失败不得记录成功交付日志')
}

// Shared validator: all paths are validated before any engine/store commit.
test('validateDeliveryPaths：真实普通文件、相对路径、规范化与任意 .bin/未知扩展名/无扩展名', t => {
  const h = fixture(t), bin = h.file('out/firmware.bin', Buffer.from([0, 1, 255])), unknown = h.file('out/result.opaque'), bare = h.file('out/README')
  assert.deepEqual(plain(validateDeliveryPaths(['./out/temp/../firmware.bin', unknown, 'out/README'], h.cwd, h.home, h.context.isExistingFile, () => false)), [bin, unknown, bare])
})
test('validateDeliveryPaths：~、file:// 与文件名空格', t => {
  const h = fixture(t), path = h.file('../home/最终 文件.bin')
  assert.deepEqual(plain(validateDeliveryPaths(['~/最终 文件.bin', `file://${encodeURI(path)}`], h.cwd, h.home, h.context.isExistingFile, () => false)), [path])
})
test('validateDeliveryPaths：去重 POSIX 规范化路径，不修改输入', t => {
  const h = fixture(t), path = h.file('out/a.bin'), input = ['out/a.bin', path, './out/x/../a.bin'], before = [...input]
  assert.deepEqual(plain(validateDeliveryPaths(input, h.cwd, h.home, h.context.isExistingFile, () => false)), [path])
  assert.deepEqual(input, before)
})
test('validateDeliveryPaths：Windows drive 大小写与斜杠去重，仅校验一次', () => {
  const checked = [], internal = []
  const paths = validateDeliveryPaths(['C:\\Build\\Firmware.bin', 'c:/build/FIRMWARE.BIN', '.\\Firmware.bin'], 'C:\\Build', 'C:\\Users\\me', path => (checked.push(path), true), path => (internal.push(path), false))
  assert.deepEqual(plain(paths), ['C:\\Build\\Firmware.bin']); assert.equal(checked.length, 1); assert.equal(internal.length, 1)
})
test('validateDeliveryPaths：POSIX 大小写不同仍是两个文件', () => {
  assert.deepEqual(plain(validateDeliveryPaths(['A.bin', 'a.bin'], '/work', '/home', () => true, () => false)), ['/work/A.bin', '/work/a.bin'])
})
test('validateDeliveryPaths：空清单是合法的无交付，不能扫描或调用文件判定', () => {
  assert.deepEqual(plain(validateDeliveryPaths([], '/work', '/home', () => assert.fail('不可扫描'), () => assert.fail('不可扫描'))), [])
})
test('validateDeliveryPaths：100 项恰好允许；101 项即使重复也整单拒绝', () => {
  assert.equal(validateDeliveryPaths(Array.from({ length: 100 }, (_, i) => `${i}.bin`), '/work', '/home', () => true, () => false).length, 100)
  assert.throws(() => validateDeliveryPaths(Array(101).fill('same.bin'), '/work', '/home', () => assert.fail('超限前不能检查文件'), () => false), /100/)
})
for (const [label, paths] of [['非数组 null', null], ['非数组 object', {}], ['空字符串', ['']], ['纯空白', [' \t ']], ['含 NUL', ['a\0.bin']], ['非字符串', [42]], ['undefined 项', [undefined]]]) {
  test(`validateDeliveryPaths：拒绝${label}`, () => {
    assert.throws(() => validateDeliveryPaths(paths, '/work', '/home', () => true, () => false), /100|无效路径/)
  })
}
test('validateDeliveryPaths：不存在与真实目录均拒绝，不接受非普通文件', t => {
  const h = fixture(t)
  for (const path of [join(h.cwd, 'missing.bin'), h.cwd]) {
    assert.throws(() => validateDeliveryPaths([path], h.cwd, h.home, h.context.isExistingFile, () => false), /不存在或不是普通文件/)
  }
})
test('validateDeliveryPaths：整单 good + missing 不返回部分成功', t => {
  const h = fixture(t), good = h.file('good.bin')
  assert.throws(() => validateDeliveryPaths([good, 'missing.bin'], h.cwd, h.home, h.context.isExistingFile, () => false), /不存在或不是普通文件/)
})
test('validateDeliveryPaths：真实 DeskCode/Claude 记忆路径和软链接记忆均拒绝', t => {
  const h = fixture(t)
  const mine = h.file('../data/memory/tasks/task/MEMORY.md'), claude = h.file('../home/.claude/projects/project-key/memory/notes.md')
  const alias = join(h.cwd, 'memory-alias.md'); fs.symlinkSync(mine, alias)
  for (const path of [mine, claude, alias]) {
    assert.throws(() => validateDeliveryPaths([path], h.cwd, h.home, h.context.isExistingFile, p => !!h.context.memoryZoneOf(p, h.rt.env)), /内部记忆文件/)
  }
})
test('validateDeliveryPaths：内部路径在文件判定前拒绝', () => {
  assert.throws(() => validateDeliveryPaths(['memory.md'], '/work', '/home', () => assert.fail('内部路径不可继续文件检查'), () => true), /内部记忆文件/)
})

// Shared record replacement: turn isolation, explicit empty marker, process coexistence.
test('replaceDeliveryRecords：同 turn 整体替换而非路径合并；其他 turn 与过程保持', () => {
  const initial = [
    { path: 'old.bin', ts: 1, src: 'deliver', turnId: 'a', toolUseId: 'old-tool' },
    { path: 'other.bin', ts: 2, src: 'deliver', turnId: 'b' },
    { path: 'old.bin', ts: 3, src: 'show' }, { path: 'build.bin', ts: 4, src: 'scan' }
  ], before = plain(initial)
  const result = plain(replaceDeliveryRecords(initial, ['new.bin'], 'a', 'new-tool', 5))
  assert.deepEqual(result, [initial[1], initial[2], initial[3], { path: 'new.bin', ts: 5, src: 'deliver', turnId: 'a', toolUseId: 'new-tool' }])
  assert.deepEqual(initial, before)
})
test('replaceDeliveryRecords：空清单持久化空路径标记，再次交付移除标记', () => {
  const empty = replaceDeliveryRecords([{ path: 'old.bin', ts: 1, src: 'deliver', turnId: 'a' }, { path: 'b.bin', ts: 2, src: 'deliver', turnId: 'b' }], [], 'a', 'empty-tool', 3)
  assert.deepEqual(plain(empty).at(-1), { path: '', ts: 3, src: 'deliver', turnId: 'a', toolUseId: 'empty-tool' })
  const next = plain(replaceDeliveryRecords(empty, ['fresh.bin'], 'a', 'next-tool', 4))
  assert.equal(next.some(record => record.path === ''), false); assert.equal(next[0].turnId, 'b')
})
test('replaceDeliveryRecords：不把同路径过程记录覆盖到交付；按 ts 排序并上限 300', () => {
  const initial = Array.from({ length: 300 }, (_, i) => ({ path: `file-${i}`, ts: i, src: 'scan' }))
  const result = plain(replaceDeliveryRecords(initial, ['file-299'], 'a', undefined, 301))
  assert.equal(result.length, 300); assert.equal(result[0].ts, 1)
  assert.deepEqual(result.slice(-2).map(record => record.src), ['scan', 'deliver'])
})

// Actual store functions, with only the outputsFile persistence boundary faked.
test('实际 store addOutputs：deliver 与 show/write/scan 不合并，既有交付字段完整保留', () => {
  const delivery = { path: '/work/a.bin', ts: 100, src: 'deliver', turnId: 'a', toolUseId: 'publish-a' }
  const h = fakeStore({ task: [delivery] })
  h.context.addOutputs('task', [{ path: delivery.path, ts: 101, src: 'scan' }, { path: delivery.path, ts: 102, src: 'write' }, { path: delivery.path, ts: 103, src: 'show' }])
  assert.deepEqual(plain(h.context.getOutputs('task')), [delivery, { path: delivery.path, ts: 101, src: 'show' }])
  assert.deepEqual(h.persisted().task[0], delivery)
})
test('实际 store addOutputs：新 deliver 不能与已有过程或其他 deliver 合并', () => {
  const h = fakeStore({ task: [{ path: 'same.bin', ts: 1, src: 'show' }] })
  h.context.addOutputs('task', [{ path: 'same.bin', ts: 2, src: 'deliver', turnId: 'a' }, { path: 'same.bin', ts: 3, src: 'deliver', turnId: 'b' }])
  assert.equal(h.context.getOutputs('task').length, 3); assert.equal(h.snapshots.length, 1)
})
test('实际 store addOutputs：保留过程等级去重、10 秒边界、空输入不保存', () => {
  const h = fakeStore()
  h.context.addOutputs('task', [{ path: 'a', ts: 1, src: 'show' }, { path: 'a', ts: 2, src: 'scan' }, { path: 'a', ts: 10001, src: 'write' }])
  assert.deepEqual(plain(h.context.getOutputs('task')).map(record => record.src), ['show', 'write'])
  const count = h.snapshots.length; h.context.addOutputs('task', []); assert.equal(h.snapshots.length, count)
})
test('实际 store setDeliveryOutputs：同 turn 替换、其他 task/turn 保持，保存序列化身份', () => {
  const otherTask = [{ path: 'other-task.bin', ts: 1, src: 'deliver', turnId: 'a' }]
  const h = fakeStore({ task: [{ path: 'other-turn.bin', ts: 1, src: 'deliver', turnId: 'b' }], other: otherTask })
  h.context.setDeliveryOutputs('task', ['a.bin', 'b.bin'], 'a', 'publish-1')
  h.context.setDeliveryOutputs('task', ['c.bin'], 'a', 'publish-2')
  assert.deepEqual(h.persisted().task.filter(record => record.turnId === 'a').map(({ path, src, turnId, toolUseId }) => ({ path, src, turnId, toolUseId })), [{ path: 'c.bin', src: 'deliver', turnId: 'a', toolUseId: 'publish-2' }])
  assert.equal(h.persisted().task.some(record => record.turnId === 'b'), true)
  assert.deepEqual(h.persisted().other, otherTask); assert.equal(h.snapshots.length, 2)
})
test('实际 store setDeliveryOutputs：无交付空标记确实保存，reload 不恢复旧清单', () => {
  const h = fakeStore({ task: [{ path: 'old.bin', ts: 1, src: 'deliver', turnId: 'a' }] })
  h.context.setDeliveryOutputs('task', [], 'a', 'empty-tool')
  const reloaded = fakeStore(h.persisted()), records = plain(reloaded.context.getOutputs('task'))
  assert.equal(records.length, 1); assert.equal(records[0].path, ''); assert.equal(records[0].toolUseId, 'empty-tool')
})

// Actual trackBackground registration and publishFiles guards / side effects.
test('实际 trackBackground：主代理 top-level tool_use 登记 ID、turn、完整 paths key；重复事件不重复入队', t => {
  const h = fixture(t), paths = ['out/a.bin', 'out/b.bin'], msg = h.tool(paths)
  h.context.trackBackground(h.rt, msg)
  assert.deepEqual(plain(h.rt.deliveryCalls), [{ id: 'publish-1', turnId: 'turn-1', child: false, key: JSON.stringify(paths) }])
})
test('实际 trackBackground：subagent 标志、非 publish 工具与非 tool_use 块', t => {
  const h = fixture(t); h.tool(['child.bin'], { child: true })
  h.tool(['show.bin'], { name: 'mcp__deskcode__show_file', id: 'show-1' })
  h.context.trackBackground(h.rt, { type: 'assistant', message: { content: [{ type: 'text', text: 'publish_files' }] } })
  assert.equal(h.rt.deliveryCalls.length, 1); assert.equal(h.rt.deliveryCalls[0].child, true)
})
test('实际 trackBackground：pending 交付队列最多 100，不影响 Bash/service 登记', t => {
  const h = fixture(t)
  for (let i = 0; i < 105; i++) h.tool([`file-${i}.bin`], { id: `publish-${i}` })
  assert.equal(h.rt.deliveryCalls.length, 100); assert.equal(h.rt.deliveryCalls[0].id, 'publish-5')
  h.context.trackBackground(h.rt, { type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'never-executed', description: 'offline' } },
    { type: 'tool_use', id: 'service-1', name: 'mcp__deskcode__service_start', input: { name: 'offline', command: 'never-executed' } }
  ] } })
  assert.equal(h.rt.bgCmds.get('bash-1').command, 'never-executed')
  assert.deepEqual(plain(h.rt.toolIds.get('mcp__deskcode__service_start')), ['service-1']); assert.equal(h.backgrounds.length, 0)
})
test('实际 publishFiles：成功来自真实 onMessage → trackBackground → 校验 → store，emit 一次并记录 ID', t => {
  const h = fixture(t), path = h.file('firmware.bin'); h.tool(['firmware.bin'], { viaMessage: true })
  h.events.length = 0
  assert.deepEqual(plain(h.context.publishFiles(h.rt, ['firmware.bin'])), [path])
  assert.deepEqual(h.events, [{ channel: 'outputs:changed', payload: { taskId: 'task' } }])
  const record = h.outputs()[0]
  assert.equal(record.path, path); assert.equal(record.src, 'deliver'); assert.equal(record.turnId, 'turn-1'); assert.equal(record.toolUseId, 'publish-1')
  assert.deepEqual(h.store.persisted().task, h.outputs())
  assert.equal(h.logs.at(-1)[1], 'file.deliver'); assert.equal(h.rt.deliveryCalls.length, 0)
  assert.equal(h.events.some(event => event.channel === 'preview:show'), false)
})
test('实际 publish_files MCP handler：成功文本与空清单文本，由正式回调返回', async t => {
  const h = fixture(t), path = h.file('a.bin'); h.tool(['a.bin'])
  const success = await h.context.publishHandler({ paths: ['a.bin'] })
  assert.equal(success.isError, undefined); assert.match(success.content[0].text, /已登记本轮交付文件/)
  assert.equal(success.content[0].text.includes(path), true)
  h.tool([], { id: 'empty-tool' }); const empty = await h.context.publishHandler({ paths: [] })
  assert.equal(empty.isError, undefined); assert.match(empty.content[0].text, /无交付文件/)
})
test('实际 publish_files MCP handler：缺身份或路径失败返回 isError，不保存和 emit', async t => {
  const h = fixture(t)
  const missingIdentity = await h.context.publishHandler({ paths: ['a.bin'] })
  assert.equal(missingIdentity.isError, true); assert.match(missingIdentity.content[0].text, /主代理/)
  h.tool(['missing.bin']); const missingFile = await h.context.publishHandler({ paths: ['missing.bin'] })
  assert.equal(missingFile.isError, true); assert.match(missingFile.content[0].text, /不存在/)
  assert.equal(h.store.snapshots.length, 0); assert.equal(h.events.length, 0); assert.equal(h.outputs().length, 0)
})
test('实际 publishFiles：最后成功整单替换；空清单明确无交付；其他 turn 和过程保留', t => {
  const h = fixture(t), a = h.file('a.bin'), b = h.file('b.bin')
  h.context.showFile(h.rt, a)
  h.tool(['a.bin']); h.context.publishFiles(h.rt, ['a.bin'])
  h.tool(['b.bin'], { id: 'publish-2' }); h.context.publishFiles(h.rt, ['b.bin'])
  assert.deepEqual(h.outputs().filter(record => record.src === 'deliver').map(record => record.path), [b])
  h.nextTurn(); h.tool([], { id: 'empty-2' }); h.context.publishFiles(h.rt, [])
  assert.deepEqual(h.outputs().filter(record => record.src === 'deliver').map(record => [record.turnId, record.path]), [['turn-1', b], ['turn-2', '']])
  assert.equal(h.outputs().some(record => record.src === 'show' && record.path === a), true)
  assert.equal(h.logs.at(-1)[2].detail, '本轮无交付文件')
})
test('实际 showFile：交付后的过程预览不盖交付，预览事件与 deliver 各自保留', t => {
  const h = fixture(t), path = h.file('a.bin'); h.tool(['a.bin']); h.context.publishFiles(h.rt, ['a.bin'])
  const delivery = h.outputs()[0]
  h.context.showFile(h.rt, path, '过程预览')
  assert.deepEqual(h.outputs().find(record => record.src === 'deliver'), delivery)
  assert.equal(h.outputs().some(record => record.src === 'show' && record.path === path), true)
  assert.equal(h.events.at(-1).channel, 'preview:show')
})
test('实际 publishFiles：已登记的超限或无效路径整单失败，不覆盖有效交付', t => {
  const h = fixture(t); h.file('a.bin'); h.tool(['a.bin']); h.context.publishFiles(h.rt, ['a.bin'])
  for (const [i, paths] of [[''], ['a.bin', '\0bad.bin'], Array(101).fill('a.bin')].entries()) {
    h.tool(paths, { id: `invalid-list-${i}` })
    rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, paths), /无效路径|100/)
  }
})
test('实际 trackBackground：没有 active turn 时的登记不能迟到绑定后续输入', t => {
  const h = fixture(t); h.file('a.bin'); h.rt.turns.finish({ uuid: 'done', user_message_uuid: 'turn-1' })
  h.tool(['a.bin']); h.rt.turns.enqueue({ uuid: 'turn-2' }); h.rt.turns.takeNext()
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /当前主代理输入/)
})
for (const [label, change] of [
  ['stopping', h => { h.rt.stopping = true }], ['retired', h => { h.rt.retired = true }],
  ['interrupted', h => { h.rt.interrupted = true }], ['abort', h => { h.rt.abort.abort() }],
  ['没有 active turn', h => { h.rt.turns.finish({ uuid: 'done', user_message_uuid: 'turn-1' }) }],
  ['不在 runtimes', h => { h.runtimes.delete(h.rt.taskId) }], ['同 task 新 runtime 已取代', h => { h.runtime('task', 'new-turn') }]
]) {
  test(`实际 publishFiles：拒绝 ${label}，不保存/emit/日志`, t => {
    const h = fixture(t); h.file('a.bin'); h.tool(['a.bin']); change(h)
    rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /停止|执行中的输入/)
  })
}
test('实际 publishFiles：旧 turn 的已登记调用不能交付到新 turn', t => {
  const h = fixture(t); h.file('a.bin'); h.tool(['a.bin']); h.nextTurn()
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /当前主代理输入/)
})
test('实际 publishFiles：subagent 调用和没有工具事件身份均拒绝', t => {
  const h = fixture(t); h.file('a.bin')
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /当前主代理输入/)
  h.tool(['a.bin'], { child: true })
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /主代理/)
})
test('实际 publishFiles：参数不匹配不能偷用另一份已登记清单', t => {
  const h = fixture(t); h.file('a.bin'); h.file('b.bin'); h.tool(['a.bin'])
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['b.bin']), /当前主代理输入/)
  assert.equal(h.rt.deliveryCalls.length, 1)
  assert.equal(h.context.publishFiles(h.rt, ['a.bin']).length, 1)
})
test('实际 publishFiles：good + missing/internal/directory 整单失败保留之前成功，消费失败 ID，重试需新事件', t => {
  const h = fixture(t), good = h.file('good.bin'), internal = h.file('../data/memory/tasks/task/MEMORY.md')
  h.tool(['good.bin']); h.context.publishFiles(h.rt, ['good.bin'])
  for (const [i, invalid] of ['missing.bin', internal, h.cwd].entries()) {
    const paths = ['good.bin', invalid]; h.tool(paths, { id: `bad-${i}` })
    rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, paths), /不存在|内部记忆/)
    assert.equal(h.rt.deliveryCalls.length, 0)
  }
  assert.deepEqual(h.outputs().map(record => record.path), [good])
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['good.bin']), /主代理/)
  h.tool(['good.bin'], { id: 'retry-new-id' }); h.context.publishFiles(h.rt, ['good.bin'])
  assert.equal(h.outputs()[0].toolUseId, 'retry-new-id')
})
test('实际 publishFiles：重复直接调用不能重复保存/emit 或覆盖新 turn', t => {
  const h = fixture(t); h.file('a.bin'); h.tool(['a.bin']); h.context.publishFiles(h.rt, ['a.bin'])
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /主代理/)
  h.nextTurn(); rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /主代理/)
})
test('实际 onMessage：已 retired/被替代旧 runtime 的迟到工具事件不登记，新 runtime 交付保持', t => {
  const h = fixture(t); h.file('old.bin'); const late = h.tool(['old.bin'])
  const next = h.runtime('task', 'new-turn'); h.file('new.bin')
  h.tool(['new.bin'], { target: next, viaMessage: true, id: 'new-publish' }); h.context.publishFiles(next, ['new.bin'])
  const pending = plain(h.rt.deliveryCalls), eventCount = h.events.length
  h.context.onMessage(h.rt, late); h.rt.retired = true; h.context.onMessage(h.rt, late)
  assert.deepEqual(plain(h.rt.deliveryCalls), pending); assert.equal(h.events.length, eventCount)
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['old.bin']), /停止/)
  assert.equal(h.runtimes.get('task'), next); assert.equal(h.outputs()[0].toolUseId, 'new-publish')
})
test('实际 publishFiles：同路径旧 turn pending 先拒绝，新 turn 独立 ID 后成功', t => {
  const h = fixture(t); h.file('same.bin'); h.tool(['same.bin'], { id: 'old-publish' }); h.nextTurn()
  h.tool(['same.bin'], { id: 'new-publish' })
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['same.bin']), /主代理/)
  h.context.publishFiles(h.rt, ['same.bin']); assert.equal(h.outputs()[0].toolUseId, 'new-publish'); assert.equal(h.outputs()[0].turnId, 'turn-2')
})

// Safety regressions are strict assertions, not TODO/skips. They intentionally fail
// if production still re-registers consumed IDs or accepts missing tool identity.
test('安全回归：已消费 publish ID 的重复 tool_use 不能重新授权同 turn', t => {
  const h = fixture(t); h.file('a.bin'); const msg = h.tool(['a.bin']); h.context.publishFiles(h.rt, ['a.bin'])
  h.context.onMessage(h.rt, msg)
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /主代理|重复|身份/)
})
test('安全回归：已消费旧 publish ID 的迟到事件不能登记到新 turn', t => {
  const h = fixture(t); h.file('a.bin'); const msg = h.tool(['a.bin']); h.context.publishFiles(h.rt, ['a.bin']); h.nextTurn()
  h.context.onMessage(h.rt, msg)
  rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /主代理|重复|身份/)
  assert.equal(h.outputs().some(record => record.turnId === 'turn-2'), false)
})
for (const [label, id] of [['缺失', undefined], ['空', ''], ['非字符串', 42]]) {
  test(`安全回归：${label} tool_use ID 不得授权 publishFiles`, t => {
    const h = fixture(t); h.file('a.bin')
    h.context.trackBackground(h.rt, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__deskcode__publish_files', id, input: { paths: ['a.bin'] } }] } })
    rejectsWithoutChanges(h, () => h.context.publishFiles(h.rt, ['a.bin']), /主代理|身份|无效/)
  })
}
