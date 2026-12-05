// Actual product TypeScript, real temporary files. Only Electron's path/crypto boundary is stubbed.
const assert = require('node:assert/strict')
const { test, before } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { rolldown } = require('rolldown')
const repo = path.resolve(__dirname, '../..')
let storeCode
before(async () => {
  const bundle = await rolldown({ input: path.join(repo, 'src/main/store.ts'), platform: 'node', external: ['electron'], resolve: { alias: { '@shared': path.join(repo, 'src/shared') } } })
  try { storeCode = (await bundle.generate({ format: 'cjs' })).output.find((item) => item.type === 'chunk').code }
  finally { await bundle.close() }
})

function loadStore(root) {
  assert.ok(storeCode, 'await node:test before hook first')
  const module = { exports: {} }
  const localRequire = (id) => {
    if (id === 'electron') return { app: { getPath: (key) => { assert.equal(key, 'userData'); return root } }, safeStorage: { isEncryptionAvailable: () => false } }
    return require(id)
  }
  vm.runInThisContext(`(function(require,module,exports){${storeCode}\n})`, { filename: 'actual-product-store.cjs' })(localRequire, module, module.exports)
  const store = module.exports
  store.initStore()
  return store
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-inbox-store-'))
  const store = loadStore(root)
  const notification = (id, extra = {}) => ({ id, ts: Date.now(), kind: 'system', level: 'normal', title: `通知 ${id}`, body: '只用于本地回归', read: false, handled: false, ...extra })
  const seed = (items) => { for (const item of items) store.addNotification(item); store.flushStore() }
  const disk = () => JSON.parse(fs.readFileSync(path.join(root, 'data/notifications.json'), 'utf8'))
  const cleanup = () => { store.flushStore(); fs.rmSync(root, { recursive: true, force: true }) }
  return { root, store, notification, seed, disk, cleanup }
}
const ids = (items) => items.map((n) => n.id).sort()
const remove = (store, id) => { assert.equal(typeof store.removeNotification, 'function', '产品应导出 removeNotification(id): boolean'); return store.removeNotification(id) }

test('删除精确匹配一项，保留其他通知全部字段并真实落盘，重新实例化不复活', () => {
  const f = fixture()
  try {
    f.seed(['a', 'ab', 'b'].map((id) => f.notification(id)))
    const before = structuredClone(f.store.allNotifications())
    assert.equal(remove(f.store, 'a'), true)
    assert.deepEqual(f.store.allNotifications(), before.filter((n) => n.id !== 'a'))
    f.store.flushStore()
    assert.deepEqual(f.disk(), before.filter((n) => n.id !== 'a'))
    assert.deepEqual(loadStore(f.root).allNotifications(), f.disk())
  } finally { f.cleanup() }
})

test('不存在和重复 ID 幂等、空 ID 返回 false，不删其他通知', () => {
  const f = fixture()
  try {
    f.seed([f.notification('keep'), f.notification('remove')])
    assert.equal(typeof remove(f.store, 'missing'), 'boolean')
    assert.equal(remove(f.store, ''), false)
    assert.equal(remove(f.store, 'remove'), true)
    assert.equal(typeof remove(f.store, 'remove'), 'boolean')
    f.store.flushStore()
    assert.deepEqual(ids(f.disk()), ['keep'])
  } finally { f.cleanup() }
})

test('所有 kind、普通/强提醒、已读/未读、待处理/已处理/已取消都可以单条删除', () => {
  const f = fixture()
  try {
    const kinds = ['approval', 'question', 'done', 'error', 'system', 'service']
    const items = kinds.flatMap((kind) => [
      f.notification(`${kind}-normal`, { kind }),
      f.notification(`${kind}-pending`, { kind, level: 'strong', taskId: 'missing-task', ref: `ref:${kind}` }),
      f.notification(`${kind}-handled`, { kind, level: 'strong', read: true, handled: true }),
      f.notification(`${kind}-closed`, { kind, level: 'strong', read: true, handled: true, closed: '先前请求已取消' })
    ])
    f.seed(items)
    for (const [i, n] of items.entries()) {
      assert.equal(remove(f.store, n.id), true, n.id)
      assert.equal(f.store.allNotifications().length, items.length - i - 1)
    }
    f.store.flushStore()
    assert.deepEqual(f.disk(), [])
  } finally { f.cleanup() }
})

test('服务异常待处理 1→0，原任务不存在也能删除，其他普通通知保留', () => {
  const f = fixture()
  try {
    f.seed([f.notification('service-crash', { kind: 'service', level: 'strong', taskId: 'deleted-task', ref: 'service:missing-service', title: '服务异常退出：本地测试' }), f.notification('keep')])
    const pending = () => f.store.allNotifications().filter((n) => n.level === 'strong' && !n.handled).length
    assert.equal(pending(), 1)
    assert.equal(remove(f.store, 'service-crash'), true)
    assert.equal(pending(), 0)
    f.store.flushStore()
    assert.deepEqual(ids(f.disk()), ['keep'])
    assert.equal(f.store.getTaskMeta('deleted-task'), undefined)
  } finally { f.cleanup() }
})

test('删除通知不删除或修改任务元数据、其他关联审批、产出文件', () => {
  const f = fixture()
  try {
    f.store.upsertTaskMeta('task-1', { title: '真实 store 任务元数据', cwd: f.root })
    const original = structuredClone(f.store.getTaskMeta('task-1'))
    const outputs = [{ path: path.join(f.root, 'report.txt'), ts: Date.now(), src: 'write' }]
    f.store.addOutputs('task-1', outputs)
    f.seed([f.notification('approval-1', { kind: 'approval', level: 'strong', taskId: 'task-1', ref: 'req-1' }), f.notification('approval-2', { kind: 'approval', level: 'strong', taskId: 'task-1', ref: 'req-2' })])
    assert.equal(remove(f.store, 'approval-1'), true)
    assert.deepEqual(f.store.getTaskMeta('task-1'), original)
    assert.deepEqual(f.store.getOutputs('task-1'), outputs)
    const remaining = f.store.allNotifications()[0]
    assert.equal(remaining.id, 'approval-2')
    assert.equal(remaining.handled, false)
    assert.equal(remaining.read, false)
  } finally { f.cleanup() }
})

test('删除后等待防抖自然落盘，不依赖 flushStore；重开 store 不复活', async () => {
  const f = fixture()
  try {
    f.seed([f.notification('gone'), f.notification('stay')])
    assert.equal(remove(f.store, 'gone'), true)
    await new Promise((resolve) => setTimeout(resolve, 650))
    assert.deepEqual(ids(f.disk()), ['stay'])
    assert.deepEqual(ids(loadStore(f.root).allNotifications()), ['stay'])
  } finally { f.cleanup() }
})

// Exported only for diagnostics/optional mutation runners; no product code is changed.
module.exports = { loadStore }

for (const operation of ['writeFileSync', 'renameSync']) {
  test(`真实 fs ${operation} 失败：返回 false，内存和原文件都不假删除，恢复后可重试`, () => {
    const f = fixture()
    const original = fs[operation]
    try {
      f.seed([f.notification('disk-fail'), f.notification('disk-keep')])
      const before = structuredClone(f.store.allNotifications())
      fs[operation] = function (...args) {
        if (String(operation === 'renameSync' ? args[1] : args[0]).includes('notifications.json')) throw Object.assign(new Error('INBOX_TEST_IO_FAILURE'), { code: 'EACCES' })
        return original.apply(this, args)
      }
      assert.equal(remove(f.store, 'disk-fail'), false)
      assert.deepEqual(f.store.allNotifications(), before)
      assert.deepEqual(f.disk(), before)
      fs[operation] = original
      assert.equal(remove(f.store, 'disk-fail'), true)
      assert.deepEqual(ids(f.disk()), ['disk-keep'])
    } finally { fs[operation] = original; f.cleanup() }
  })
}

test('删除期间存在待保存的新增通知：不丢新消息、不被旧防抖写回覆盖', async () => {
  const f = fixture()
  try {
    f.seed([f.notification('remove-old'), f.notification('old-keep')])
    f.store.addNotification(f.notification('new-unflushed'))
    assert.equal(remove(f.store, 'remove-old'), true)
    await new Promise((resolve) => setTimeout(resolve, 650))
    assert.deepEqual(ids(f.disk()), ['new-unflushed', 'old-keep'])
    assert.deepEqual(ids(loadStore(f.root).allNotifications()), ['new-unflushed', 'old-keep'])
  } finally { f.cleanup() }
})
