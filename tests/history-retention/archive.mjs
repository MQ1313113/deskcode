#!/usr/bin/env node
// 离线测试真实存档模块：Electron 仅模拟 userData，磁盘使用临时目录；禁止 SDK/网络导入。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import vm from 'node:vm'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const filename = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(filename), '../..')
const sourceFile = path.join(repo, 'src/main/conversationArchive.ts')
const requireRepo = createRequire(path.join(repo, 'package.json'))
const source = fs.readFileSync(sourceFile, 'utf8')
let code
if (process.env.DESKCODE_TEST_TYPESCRIPT) {
  const ts = requireRepo(process.env.DESKCODE_TEST_TYPESCRIPT)
  assert.equal(typeof ts.transpileModule, 'function', '指定 TypeScript 必须提供 compiler API')
  const result = ts.transpileModule(source, {
    fileName: sourceFile,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true
  })
  assert.equal(result.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length ?? 0, 0)
  code = result.outputText
} else {
  // Node 22 原生 strip，不依赖正式 TypeScript7 的不完整 compiler API，也不安装任何包。
  const stripped = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: sourceFile })
  code = stripped
    .replace(/^import \{ app \} from 'electron'$/m, "const { app } = require('electron')")
    .replace(/^import \* as fs from 'node:fs'$/m, "const fs = require('node:fs')")
    .replace(/^import \{ join \} from 'node:path'$/m, "const { join } = require('node:path')")
    .replace(/^import \{ createHash, randomUUID \} from 'node:crypto'$/m, "const { createHash, randomUUID } = require('node:crypto')")
    .replace(/^export /gm, '')
  code += '\nObject.assign(module.exports, { readArchivedConversation, archiveConversation, recordConversationMessage, deleteArchivedConversation, flushConversationArchives });\n'
}
const plain = value => JSON.parse(JSON.stringify(value))
function loadModule(root, overrides = {}) {
  const module = { exports: {} }
  const imports = {
    electron: { app: { getPath(name) { assert.equal(name, 'userData'); return root } } },
    'node:fs': { ...fs, ...overrides },
    'node:path': path,
    'node:crypto': crypto
  }
  vm.runInNewContext(code, {
    module, exports: module.exports, Buffer, setImmediate, process: { platform: process.platform },
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `禁止未授权导入：${name}`)
      return imports[name]
    }
  }, { filename: sourceFile, timeout: 5000 })
  return module.exports
}
const SID = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const id = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`
const user = (n, text = `用户 ${n}`, extra = {}) => ({ type: 'user', uuid: id(n), session_id: SID, message: { role: 'user', content: text }, parent_tool_use_id: null, ...extra })
const assistant = (n, text = `回答 ${n}`, extra = {}) => ({ type: 'assistant', uuid: id(n), session_id: SID, message: { id: `api-${n}`, role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null, ...extra })
const result = n => ({ type: 'result', uuid: id(n), session_id: SID, subtype: 'success', is_error: false, result: '完整结果' })
const system = (n, subtype = 'status') => ({ type: 'system', uuid: id(n), session_id: SID, subtype, status: 'compacting' })
const ids = rows => Array.from(rows, row => row.uuid)
const hasCode = code => error => error?.code === code
function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'deskcode-archive-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const dir = path.join(root, 'data/conversations')
  const file = path.join(dir, `${SID}.jsonl`)
  return { root, dir, file, api: loadModule(root, overrides), reload: () => loadModule(root) }
}
function encoded(data) {
  return JSON.stringify({ checksum: crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex'), data }) + '\n'
}
function rewriteFrame(file, transform) {
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  const envelope = JSON.parse(lines[0]); transform(envelope.data)
  lines[0] = encoded(envelope.data).trimEnd()
  fs.writeFileSync(file, lines.join('\n') + '\n')
}

// 真正新进程读取测试：仅加载本模块，不启动 Electron、不连接模型。
if (process.argv[2] === '--probe') {
  const rows = await loadModule(process.argv[3]).readArchivedConversation(process.argv[4])
  process.stdout.write(JSON.stringify(plain(rows)))
  process.exit(0)
}

test('不存在的会话返回空数组，但不创建目录；空 checkpoint 不清空历史', async t => {
  const h = fixture(t)
  assert.deepEqual(plain(await h.api.readArchivedConversation(SID)), [])
  await h.api.archiveConversation(SID, [])
  assert.equal(fs.existsSync(h.dir), false)
  await h.api.archiveConversation(SID, [user(1)])
  const before = fs.readFileSync(h.file)
  await h.api.archiveConversation(SID, [])
  assert.deepEqual(fs.readFileSync(h.file), before)
})

test('首次 checkpoint 为完整单行且 fsync，文件命名仅用规范化 UUID', async t => {
  let syncs = 0
  const h = fixture(t, { fsyncSync(fd) { syncs++; return fs.fsyncSync(fd) } })
  await h.api.archiveConversation(SID.toUpperCase(), [user(1), assistant(2)])
  const frame = JSON.parse(fs.readFileSync(h.file, 'utf8'))
  assert.equal(frame.data.kind, 'checkpoint'); assert.equal(frame.data.sequence, 0)
  assert.ok(syncs >= 1)
  assert.deepEqual(fs.readdirSync(h.dir), [`${SID}.jsonl`])
  assert.deepEqual(ids(await h.reload().readArchivedConversation(SID)), [id(1), id(2)])
  if (process.platform !== 'win32') assert.equal(fs.statSync(h.file).mode & 0o777, 0o600)
})

test('保留完整正文、thinking、tool_use、tool_result、图像、result 和全部主链 system', async t => {
  const h = fixture(t)
  const rows = [
    user(1, '文字', { message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: '完整图像' } }] } }),
    assistant(2, '', { message: { role: 'assistant', content: [{ type: 'thinking', thinking: '完整思考' }, { type: 'tool_use', id: 'tool-1', input: { command: '不执行的测试文本' } }] } }),
    user(3, '', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '完整工具输出' }] } }),
    result(4), system(5), { ...system(6, 'compact_boundary'), compact_metadata: { trigger: 'auto', pre_tokens: 2000, post_tokens: 600 } }, system(7, 'init')
  ]
  for (const row of rows) assert.equal(h.api.recordConversationMessage(SID, row), undefined)
  assert.deepEqual(plain(await h.api.readArchivedConversation(SID)), rows)
  assert.equal(fs.readFileSync(h.file, 'utf8').trimEnd().split('\n').length, rows.length)
})

test('过滤 stream_event、所有侧链标记和展示警告，它们不落盘也不能当锚点', async t => {
  const h = fixture(t)
  const excluded = [
    { type: 'stream_event', uuid: id(10), event: { delta: '增量' } },
    user(11, '侧链', { isSidechain: true }), user(12, '侧链', { isSideChain: true }), user(13, '侧链', { is_sidechain: true }),
    assistant(14, '子代理', { parent_tool_use_id: 'tool-1' }), assistant(15, '子代理', { parent_agent_id: 'agent-1' }),
    user(16, '内部摘要', { isCompactSummary: true }), user(17, '内部元数据', { isMeta: true }),
    user(18, '内部元数据', { is_meta: true }), user(19, '团队侧链', { teamName: 'team-a' }),
    user(20, '内部展示消息', { isVisibleInTranscriptOnly: true }),
    { type: 'deskcode_history_warning', message: '提示，不是对话' }
  ]
  for (const row of excluded) h.api.recordConversationMessage(SID, row)
  await h.api.archiveConversation(SID, excluded)
  assert.equal(fs.existsSync(h.dir), false)
  assert.deepEqual(plain(await h.api.readArchivedConversation(SID)), [])
})

test('压缩边界不因内部 meta 标记被误删，内部摘要不能充当合并锚点', async t => {
  const h = fixture(t), boundary = { ...system(2, 'compact_boundary'), isMeta: true, is_meta: true }
  h.api.recordConversationMessage(SID, user(1))
  h.api.recordConversationMessage(SID, boundary)
  await h.api.archiveConversation(SID, [{ ...boundary, isCompactSummary: true }, user(3)])
  assert.deepEqual(ids(await h.api.readArchivedConversation(SID)), [1, 2, 3].map(id))
  const before = fs.readFileSync(h.file)
  await assert.rejects(h.api.archiveConversation(SID, [user(1, '摘要不可当锚点', { isCompactSummary: true }), user(9)]), hasCode('ARCHIVE_CONFLICT'))
  assert.deepEqual(fs.readFileSync(h.file), before)
})

test('完整事件去重：UUID 相同不再追加，不能按 message.id 错去重不同内容块', async t => {
  const h = fixture(t), first = assistant(1), next = assistant(2)
  first.message.id = '同一个 API message'; next.message.id = first.message.id
  h.api.recordConversationMessage(SID, first)
  const before = fs.readFileSync(h.file)
  h.api.recordConversationMessage(SID, first)
  assert.deepEqual(fs.readFileSync(h.file), before)
  h.api.recordConversationMessage(SID, next)
  const legacy = { type: 'result', result: '无 UUID 旧事件' }
  h.api.recordConversationMessage(SID, legacy); h.api.recordConversationMessage(SID, legacy)
  assert.equal((await h.api.readArchivedConversation(SID)).length, 3)
})

test('同 UUID 正文/消息类型冲突同步 throw，原件字节不变', async t => {
  const h = fixture(t)
  h.api.recordConversationMessage(SID, user(1, '原文'))
  const before = fs.readFileSync(h.file)
  assert.throws(() => h.api.recordConversationMessage(SID, user(1, '别的分支')), hasCode('ARCHIVE_CONFLICT'))
  assert.throws(() => h.api.recordConversationMessage(SID, assistant(1)), hasCode('ARCHIVE_CONFLICT'))
  await assert.rejects(h.api.archiveConversation(SID, [user(1, '别的分支')]), hasCode('ARCHIVE_CONFLICT'))
  assert.deepEqual(fs.readFileSync(h.file), before)
})

test('较短尾部保留完整前缀/后缀，基于重叠扩展；重复 read/archive 不追加 checkpoint', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1), assistant(2), user(3), assistant(4)])
  const before = fs.readFileSync(h.file)
  await h.api.archiveConversation(SID, [user(3)])
  await h.api.archiveConversation(SID, [assistant(2), user(3)])
  assert.deepEqual(fs.readFileSync(h.file), before)
  await h.api.archiveConversation(SID, [user(3), assistant(4), user(5)])
  assert.deepEqual(ids(await h.api.readArchivedConversation(SID)), [1, 2, 3, 4, 5].map(id))
  const updated = fs.readFileSync(h.file)
  for (let i = 0; i < 15; i++) {
    const rows = await h.api.readArchivedConversation(SID)
    await h.api.archiveConversation(SID, rows)
    await h.api.archiveConversation(SID, [assistant(4), user(5)])
  }
  assert.deepEqual(fs.readFileSync(h.file), updated)
  assert.equal(updated.toString().trimEnd().split('\n').length, 2)
})

test('SDK 缺少 result/status/init 时不阻止新正文追加；旧观测事件按锚点保留', async t => {
  const h = fixture(t)
  for (const row of [system(10, 'init'), user(1), assistant(2), result(3), system(4)]) h.api.recordConversationMessage(SID, row)
  await h.api.archiveConversation(SID, [user(1), assistant(2), user(5), assistant(6)])
  assert.deepEqual(ids(await h.api.readArchivedConversation(SID)), [10, 1, 2, 3, 4, 5, 6].map(id))
  assert.deepEqual(ids(await h.reload().readArchivedConversation(SID)), [10, 1, 2, 3, 4, 5, 6].map(id))
})

test('SDK 省略 system subtype，仍沿用运行时较完整 compact/status 字段', async t => {
  const h = fixture(t), boundary = { ...system(3, 'compact_boundary'), compact_metadata: { trigger: 'auto', pre_tokens: 40 } }
  await h.api.archiveConversation(SID, [user(1), assistant(2), boundary, user(4)])
  const projected = { type: 'system', uuid: id(3), session_id: SID, message: null, parent_agent_id: null, parent_tool_use_id: null }
  await h.api.archiveConversation(SID, [projected, user(4), assistant(5)])
  const saved = (await h.api.readArchivedConversation(SID))[2]
  assert.equal(saved.subtype, 'compact_boundary'); assert.equal(saved.compact_metadata.pre_tokens, 40)
})

test('恢复更早前缀必须经过共同 UUID；系统/result 的内部间隙不会丢失', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(3), system(4), assistant(5), result(6)])
  await h.api.archiveConversation(SID, [user(1), assistant(2), user(3), assistant(5)])
  assert.deepEqual(ids(await h.api.readArchivedConversation(SID)), [1, 2, 3, 4, 5, 6].map(id))
})

test('拒绝无共同 UUID、共同前缀后不同正文分支、共同 UUID 乱序、不同内部间隙', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1), assistant(2), user(3)])
  const before = fs.readFileSync(h.file)
  for (const rows of [
    [user(7), assistant(8)],
    [user(1), assistant(2), user(8)],
    [user(3), assistant(2)],
    [user(1), assistant(8), user(3)]
  ]) await assert.rejects(h.api.archiveConversation(SID, rows), hasCode('ARCHIVE_CONFLICT'))
  assert.deepEqual(fs.readFileSync(h.file), before)
})

test('无 UUID 的相同文本不能证明可拼接分支；合法重复文本不同 UUID 均保留', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [{ type: 'user', message: { content: '同文' } }])
  await assert.rejects(h.api.archiveConversation(SID, [{ type: 'user', message: { content: '同文' } }, user(9)]), hasCode('ARCHIVE_CONFLICT'))
  await h.api.deleteArchivedConversation(SID)
  await h.api.archiveConversation(SID, [user(1, '同文'), user(2, '同文')])
  assert.equal((await h.api.readArchivedConversation(SID)).length, 2)
})

test('严格 UUID 路径校验及两种消息 session 字段校验，整批失败不能保存部分', async t => {
  const h = fixture(t)
  for (const sid of ['../outside', '../' + SID, SID + '.jsonl', 'x'.repeat(36), '{' + SID + '}', '', null]) {
    await assert.rejects(h.api.readArchivedConversation(sid), hasCode('ARCHIVE_INVALID_SESSION'))
    await assert.rejects(h.api.archiveConversation(sid, [user(1)]), hasCode('ARCHIVE_INVALID_SESSION'))
    assert.throws(() => h.api.recordConversationMessage(sid, user(1)), hasCode('ARCHIVE_INVALID_SESSION'))
    await assert.rejects(h.api.deleteArchivedConversation(sid), hasCode('ARCHIVE_INVALID_SESSION'))
  }
  for (const bad of [user(2, '跨会话', { session_id: OTHER }), user(2, '跨会话', { sessionId: OTHER }), user(2, '无效 UUID', { uuid: '../file' })]) {
    await assert.rejects(h.api.archiveConversation(SID, [user(1), bad]), hasCode('ARCHIVE_INVALID_MESSAGE'))
  }
  assert.equal(fs.existsSync(h.dir), false)
})

test('多会话隔离、跨会话相同消息 UUID 不冲突；返回副本不会污染运行时缓存', async t => {
  const h = fixture(t)
  h.api.recordConversationMessage(SID, user(1))
  h.api.recordConversationMessage(OTHER, user(1, '另一个会话', { session_id: OTHER }))
  const rows = await h.api.readArchivedConversation(SID)
  rows[0].message.content = '被调用方改坏'; rows.push(user(3))
  h.api.recordConversationMessage(SID, assistant(2))
  assert.equal((await h.api.readArchivedConversation(SID))[0].message.content, '用户 1')
  assert.equal((await h.api.readArchivedConversation(OTHER))[0].message.content, '另一个会话')
  await h.api.deleteArchivedConversation(SID)
  assert.equal((await h.api.readArchivedConversation(OTHER)).length, 1)
})

test('损坏、空文件、未完成末行、checksum 错误必须可见，之后拒绝写入且不修改原件', async t => {
  for (const broken of ['', '{坏 JSON}\n', '{"未完成":1}', JSON.stringify({ checksum: 'bad', data: {} }) + '\n']) {
    const h = fixture(t)
    fs.mkdirSync(h.dir, { recursive: true }); fs.writeFileSync(h.file, broken)
    await assert.rejects(h.api.readArchivedConversation(SID), hasCode('ARCHIVE_CORRUPT'))
    await assert.rejects(h.api.archiveConversation(SID, [user(1)]), hasCode('ARCHIVE_CORRUPT'))
    assert.throws(() => h.api.recordConversationMessage(SID, user(1)), hasCode('ARCHIVE_CORRUPT'))
    assert.equal(fs.readFileSync(h.file, 'utf8'), broken)
  }
})

test('完整性字段被修改、跨 session checkpoint、乱序、侧链 checkpoint 都拒绝', async t => {
  for (const change of [
    data => { data.sessionId = OTHER }, data => { data.sequence = 7 }, data => { data.version = 99 },
    data => { data.rows[0].isSidechain = true }, data => { data.rows = [] ; data.kind = 'message' }
  ]) {
    const h = fixture(t)
    await h.api.archiveConversation(SID, [user(1)])
    rewriteFrame(h.file, change)
    const before = fs.readFileSync(h.file)
    await assert.rejects(h.api.readArchivedConversation(SID), hasCode('ARCHIVE_CORRUPT'))
    assert.deepEqual(fs.readFileSync(h.file), before)
  }
})

test('缓存不能遮蔽磁盘变更，重读/追加发现损坏后保留原件', async t => {
  const h = fixture(t)
  h.api.recordConversationMessage(SID, user(1))
  h.api.recordConversationMessage(SID, assistant(2))
  fs.appendFileSync(h.file, '{半行')
  const before = fs.readFileSync(h.file)
  assert.throws(() => h.api.recordConversationMessage(SID, user(3)), hasCode('ARCHIVE_CORRUPT'))
  await assert.rejects(h.api.readArchivedConversation(SID), hasCode('ARCHIVE_CORRUPT'))
  assert.deepEqual(fs.readFileSync(h.file), before)
})

test('真实进程重启后读取完整 checkpoint 与追加事件，不靠模块缓存', async t => {
  const h = fixture(t), rows = [user(1), assistant(2), result(3)]
  await h.api.archiveConversation(SID, rows.slice(0, 2))
  h.api.recordConversationMessage(SID, rows[2])
  const child = spawnSync(process.execPath, [filename, '--probe', h.root, SID], { encoding: 'utf8', timeout: 15000 })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), rows)
})

test('初次写盘失败 Promise reject/同步 throw，不能留下空白会话文件', async t => {
  const diskError = Object.assign(new Error('模拟磁盘已满'), { code: 'ENOSPC' })
  const h = fixture(t, { writeSync() { throw diskError } })
  await assert.rejects(h.api.archiveConversation(SID, [user(1)]), error => error.code === 'ARCHIVE_IO' && error.cause === diskError)
  assert.throws(() => h.api.recordConversationMessage(SID, user(1)), hasCode('ARCHIVE_IO'))
  assert.equal(fs.existsSync(h.file), false)
  assert.deepEqual(fs.readdirSync(h.dir), [])
})

test('追加前失败不覆盖旧日志；初次原子发布失败也不能覆盖任何已有原件', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1)])
  const before = fs.readFileSync(h.file)
  const broken = loadModule(h.root, { writeSync() { throw new Error('模拟写盘失败') } })
  await assert.rejects(broken.archiveConversation(SID, [user(1), assistant(2)]), hasCode('ARCHIVE_IO'))
  assert.deepEqual(fs.readFileSync(h.file), before)
  const other = fixture(t, { linkSync() { throw new Error('模拟原子发布失败') } })
  await assert.rejects(other.api.archiveConversation(SID, [user(1)]), hasCode('ARCHIVE_IO'))
  assert.equal(fs.existsSync(other.file), false); assert.deepEqual(fs.readdirSync(other.dir), [])
})

test('处理短写；中途失败不回滚覆盖原件，残缺尾部后续必须报错', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1)])
  const before = fs.readFileSync(h.file)
  let calls = 0
  const broken = loadModule(h.root, { writeSync(fd, bytes, offset, length) {
    if (++calls > 1) throw new Error('短写后失败')
    return fs.writeSync(fd, bytes, offset, Math.min(7, length))
  } })
  assert.throws(() => broken.recordConversationMessage(SID, assistant(2)), hasCode('ARCHIVE_IO'))
  assert.deepEqual(fs.readFileSync(h.file).subarray(0, before.length), before)
  await assert.rejects(h.reload().readArchivedConversation(SID), hasCode('ARCHIVE_CORRUPT'))
  const good = fixture(t, { writeSync(fd, bytes, offset, length) { return fs.writeSync(fd, bytes, offset, Math.min(17, length)) } })
  good.api.recordConversationMessage(SID, user(1))
  assert.equal((await good.api.readArchivedConversation(SID)).length, 1)
})

test('fsync 失败必须显式报错，不把已写磁盘的事件留在失效缓存；安全重试不重复', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1)])
  const before = fs.readFileSync(h.file)
  const broken = loadModule(h.root, { fsyncSync() { throw new Error('模拟 fsync 失败') } })
  assert.throws(() => broken.recordConversationMessage(SID, assistant(2)), hasCode('ARCHIVE_IO'))
  assert.deepEqual(fs.readFileSync(h.file).subarray(0, before.length), before)
  const recovered = h.reload()
  recovered.recordConversationMessage(SID, assistant(2))
  assert.equal((await recovered.readArchivedConversation(SID)).length, 2)
})

test('路径软链接拒绝跟随：会话文件和存档子目录都不能写到目录外', async t => {
  const h = fixture(t), outside = path.join(h.root, 'outside.txt')
  fs.writeFileSync(outside, '外部文件')
  fs.mkdirSync(h.dir, { recursive: true }); fs.symlinkSync(outside, h.file)
  await assert.rejects(h.api.readArchivedConversation(SID), hasCode('ARCHIVE_IO'))
  assert.throws(() => h.api.recordConversationMessage(SID, user(1)), hasCode('ARCHIVE_IO'))
  await assert.rejects(h.api.deleteArchivedConversation(SID), hasCode('ARCHIVE_IO'))
  assert.equal(fs.readFileSync(outside, 'utf8'), '外部文件')
  const other = fixture(t), target = path.join(other.root, 'outside-dir')
  fs.mkdirSync(target); fs.mkdirSync(path.join(other.root, 'data'))
  fs.symlinkSync(target, other.dir)
  await assert.rejects(other.api.archiveConversation(SID, [user(1)]), hasCode('ARCHIVE_IO'))
  assert.deepEqual(fs.readdirSync(target), [])
})

test('不可序列化或不完整消息失败；整批验证先于落盘', async t => {
  const h = fixture(t), circular = user(1)
  circular.cycle = circular
  for (const bad of [null, {}, { type: 'user' }, { type: 'assistant', message: {} }, user(1, '', { counter: 1n }), circular]) {
    await assert.rejects(h.api.archiveConversation(SID, [user(2), bad]), hasCode('ARCHIVE_INVALID_MESSAGE'))
  }
  assert.equal(fs.existsSync(h.dir), false)
})

test('显式删除可移除损坏文件；unlink 错误可见且原件不变', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1)])
  const before = fs.readFileSync(h.file)
  const broken = loadModule(h.root, { unlinkSync() { throw new Error('模拟禁止删除') } })
  await assert.rejects(broken.deleteArchivedConversation(SID), hasCode('ARCHIVE_IO'))
  assert.deepEqual(fs.readFileSync(h.file), before)
  fs.writeFileSync(h.file, '{损坏')
  await h.api.deleteArchivedConversation(SID)
  await h.api.deleteArchivedConversation(SID)
  assert.deepEqual(plain(await h.api.readArchivedConversation(SID)), [])
})

test('写入/合并/删除按调用顺序完成，flush 是退出屏障，删除后没有旧队列回写', async t => {
  const h = fixture(t)
  h.api.recordConversationMessage(SID, user(1))
  const pending = h.api.archiveConversation(SID, [user(1), assistant(2)])
  const removed = h.api.deleteArchivedConversation(SID)
  await Promise.all([pending, removed, h.api.flushConversationArchives()])
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(fs.existsSync(h.file), false)
  h.api.recordConversationMessage(SID, user(3))
  await h.api.flushConversationArchives()
  assert.deepEqual(ids(await h.reload().readArchivedConversation(SID)), [id(3)])
})

test('不按时间、会话数或消息数清理；完整读取旧记录和超长正文', async t => {
  const h = fixture(t), large = '早期完整历史'.repeat(20000)
  const rows = Array.from({ length: 1400 }, (_, n) => user(n + 1, n === 0 ? large : `正文 ${n}`, { timestamp: '2000-01-01T00:00:00.000Z' }))
  await h.api.archiveConversation(SID, rows)
  await h.api.archiveConversation(SID, rows.slice(-2))
  const restored = await h.reload().readArchivedConversation(SID)
  assert.equal(restored.length, rows.length); assert.equal(restored[0].message.content, large)
})

test('长任务追加仅写当前完整消息，不重读/重写整份历史；stream 增量零磁盘 IO', async t => {
  let reads = 0, bytes = 0, syncs = 0
  const h = fixture(t, {
    readFileSync(...args) { reads++; return fs.readFileSync(...args) },
    writeSync(fd, buffer, offset, length) { bytes += length; return fs.writeSync(fd, buffer, offset, length) },
    fsyncSync(fd) { syncs++; return fs.fsyncSync(fd) }
  })
  await h.api.archiveConversation(SID, Array.from({ length: 1000 }, (_, n) => user(n + 1)))
  await h.api.readArchivedConversation(SID)
  reads = 0; bytes = 0; syncs = 0
  const start = performance.now()
  for (let n = 0; n < 200; n++) h.api.recordConversationMessage(SID, assistant(n + 1001))
  const elapsed = performance.now() - start
  assert.equal(reads, 0, '稳定文件命中已验证缓存，不应逐事件重读整个日志')
  assert.equal(syncs, 200, '仅完整消息逐条 fsync')
  assert.ok(bytes < 200 * 2000, '追加量应与新消息大小相关，而非已有历史长度')
  const baseline = { reads, bytes, syncs }
  for (let n = 0; n < 10000; n++) h.api.recordConversationMessage(SID, { type: 'stream_event', event: { delta: '不落盘' } })
  assert.deepEqual({ reads, bytes, syncs }, baseline)
  t.diagnostic(`当前临时文件系统：200 条完整事件 ${elapsed.toFixed(1)}ms，${(elapsed / 200).toFixed(3)}ms/条；追加 ${bytes} 字节。耗时不是跨设备保证。`)
  assert.equal((await h.api.readArchivedConversation(SID)).length, 1200)
})


test('显式读取全程使用fs.promises，长checkpoint逐批让出事件循环', async t => {
  const h = fixture(t), rows = Array.from({ length: 4096 }, (_, n) => user(n + 1, `原文 ${n}`))
  await h.api.archiveConversation(SID, rows)
  const forbidden = () => { throw new Error('历史读取不能调用同步文件读取') }
  const cold = loadModule(h.root, { readFileSync: forbidden, openSync: forbidden, lstatSync: forbidden })
  let ticks = 0, running = true
  const beat = () => { if (running) { ticks++; setImmediate(beat) } }; setImmediate(beat)
  const start = performance.now(), restored = await cold.readArchivedConversation(SID)
  running = false
  assert.equal(restored.length, 4096); assert.ok(ticks > 50, `事件循环应持续响应：${ticks}`)
  assert.deepEqual(ids(restored), rows.map(row => row.uuid))
  t.diagnostic(`4096条checkpoint异步完整验证：${(performance.now() - start).toFixed(1)}ms，heartbeat=${ticks}。`)
})

test('archive异步读到旧快照后runtime追加，最终检查重新merge且不丢新消息', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1)])
  const prefix = fs.readFileSync(h.file)
  let api, injected = false
  const promises = { ...fs.promises, async open(...args) {
    const handle = await fs.promises.open(...args)
    return {
      stat: (...args) => handle.stat(...args), close: () => handle.close(),
      async readFile(...args) {
        const text = await handle.readFile(...args)
        if (!injected) {
          injected = true
          api.recordConversationMessage(SID, assistant(2))
          api.recordConversationMessage(SID, user(3, 'await期间新追加，绝不能被旧checkpoint覆盖'))
          await new Promise(resolve => setImmediate(resolve))
        }
        return text
      }
    }
  } }
  api = loadModule(h.root, { promises })
  const saved = await api.archiveConversation(SID, [user(1), assistant(2)])
  assert.equal(injected, true)
  assert.deepEqual(ids(saved), [1, 2, 3].map(id))
  assert.deepEqual(ids(await h.reload().readArchivedConversation(SID)), [1, 2, 3].map(id))
  assert.deepEqual(fs.readFileSync(h.file).subarray(0, prefix.length), prefix)
})

test('读取期间runtime追加仍显式报指纹变化，且保存完整最新原件', async t => {
  const h = fixture(t)
  await h.api.archiveConversation(SID, [user(1)])
  let once = false
  const promises = { ...fs.promises, async open(...args) {
    const handle = await fs.promises.open(...args)
    return {
      stat: (...args) => handle.stat(...args), close: () => handle.close(),
      async readFile(...args) {
        const text = await handle.readFile(...args)
        if (!once) { once = true; h.api.recordConversationMessage(SID, assistant(2)) }
        return text
      }
    }
  } }
  await assert.rejects(loadModule(h.root, { promises }).readArchivedConversation(SID), hasCode('ARCHIVE_IO'))
  assert.deepEqual(ids(await h.reload().readArchivedConversation(SID)), [1, 2].map(id))
})

test('flush等待异步历史导入完成并fsync，删除会撤销尚在await中的导入', async t => {
  const h = fixture(t), rows = Array.from({ length: 2048 }, (_, n) => user(n + 1))
  const pending = h.api.archiveConversation(SID, rows)
  await h.api.flushConversationArchives()
  assert.equal((await h.reload().readArchivedConversation(SID)).length, rows.length)
  await pending
  const second = h.api.archiveConversation(SID, [...rows, assistant(2049)])
  await h.api.deleteArchivedConversation(SID)
  await Promise.all([second, h.api.flushConversationArchives()])
  assert.equal(fs.existsSync(h.file), false)
})
