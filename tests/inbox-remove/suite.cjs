const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ids = (items) => items.map((n) => n.id).sort()

async function runSuite({ win, reports, phase, root, bridge, fault, events, event }) {
  const wc = win.webContents
  const store = bridge.productStore
  const engine = bridge.productEngine
  assert.equal(typeof store.removeNotification, 'function', '测试构建必须包含实际 removeNotification')
  const results = []
  const evaluate = async (fn, ...args) => {
    const r = await wc.executeJavaScript(`(async () => { try { return { ok: true, value: await (${fn.toString()})(...${JSON.stringify(args)}) } } catch(error) { return { ok: false, error: error.stack || String(error) } } })()`, true)
    if (!r.ok) throw new Error(r.error)
    return r.value
  }
  async function until(fn, message, timeout = 2500) {
    const end = Date.now() + timeout
    while (Date.now() < end) { const result = await fn(); if (result) return result; await sleep(25) }
    throw new Error(`Timeout: ${message}`)
  }
  async function click(selector) {
    const point = await evaluate((selector) => {
      const el = document.querySelector(selector)
      if (!el) throw new Error('Missing native click target: ' + selector)
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const r = el.getBoundingClientRect()
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
      const hit = document.elementFromPoint(x, y)
      if (!r.width || !r.height || !hit || !el.contains(hit)) throw new Error('Native click target covered: ' + selector + '; hit=' + hit?.outerHTML.slice(0, 200))
      return { x, y }
    }, selector)
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    wc.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
    wc.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  }
  async function key(keyCode) { wc.sendInputEvent({ type: 'keyDown', keyCode }); wc.sendInputEvent({ type: 'keyUp', keyCode }) }
  async function choose(scope, text) {
    const selector = await evaluate((scope, text) => {
      document.querySelectorAll('[data-inbox-native-target]').forEach((e) => e.removeAttribute('data-inbox-native-target'))
      const button = [...document.querySelectorAll(scope)].find((b) => b.textContent.trim() === text)
      if (!button) throw new Error(`Missing button ${scope}: ${text}`)
      button.setAttribute('data-inbox-native-target', 'true')
      return '[data-inbox-native-target="true"]'
    }, scope, text)
    await click(selector)
  }
  async function tab(label) { await choose('.page-col > .seg button', label) }
  async function openInbox() {
    await click('.side-foot button[aria-label="站内信"]')
    await until(() => evaluate(() => document.querySelector('h2.task-h')?.textContent === '站内信'), 'open actual Inbox')
  }
  const list = () => evaluate(() => window.api.notify.list())
  const disk = () => JSON.parse(fs.readFileSync(path.join(process.env.DESKCODE_USERDATA, 'data/notifications.json'), 'utf8'))
  const opLog = () => { const f = path.join(process.env.DESKCODE_USERDATA, 'data/oplog.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.action === 'notify.remove') : [] }
  const notification = (id, extra = {}) => ({ id, ts: Date.now(), kind: 'system', level: 'normal', title: `测试通知 ${id}`, body: '本地临时夹具，不执行模型或命令', read: false, handled: false, ...extra })
  async function seed(items) {
    fault.mode = null; fault.listDelay = 0
    for (const n of [...store.allNotifications()]) assert.equal(store.removeNotification(n.id), true)
    for (const item of items) store.addNotification(item)
    store.flushStore()
    wc.send('notify:changed', null)
    await openInbox()
    await tab('全部')
    await until(() => evaluate((expected) => document.querySelectorAll('.notif').length === expected, items.length), 'render actual seeded store records')
    assert.deepEqual(ids(await list()), ids(items))
  }
  async function rowTitle(id) {
    const n = store.allNotifications().find((n) => n.id === id)
    assert.ok(n, 'store fixture missing: ' + id)
    return n.title
  }
  async function markRow(id) {
    const title = await rowTitle(id)
    return evaluate((title) => {
      document.querySelectorAll('[data-inbox-row]').forEach((el) => el.removeAttribute('data-inbox-row'))
      const row = [...document.querySelectorAll('.notif')].find((el) => el.querySelector('.notif-top b')?.textContent === title)
      if (!row) throw new Error('Missing actual notification row: ' + title)
      row.setAttribute('data-inbox-row', 'target')
      return '[data-inbox-row="target"]'
    }, title)
  }
  async function beginDelete(id) {
    const row = await markRow(id)
    await click(row + ' .notif-remove-trigger')
    await until(() => evaluate((s) => Boolean(document.querySelector(s + ' .notif-remove-confirm')), row), 'actual row confirmation shown')
    return row
  }
  async function confirmDelete(id) {
    const row = await beginDelete(id)
    await choose(row + ' .notif-remove-confirm button', '确认删除')
    return row
  }
  const visibleTitles = () => evaluate(() => [...document.querySelectorAll('.notif-top b')].map((n) => n.textContent))
  async function gone(id, title) {
    await until(async () => !(await visibleTitles()).includes(title), 'removed row disappears only after successful product IPC')
    assert.ok(!(await list()).some((n) => n.id === id))
    await until(() => !disk().some((n) => n.id === id), 'notification deletion persisted')
  }
  async function screenshot(name) { fs.writeFileSync(path.join(reports, `${phase}-${name}.png`), (await wc.capturePage()).toPNG()) }
  async function test(name, fn) {
    const started = Date.now()
    try { await fn(); results.push({ name, status: 'pass', durationMs: Date.now() - started }); console.log('通过 ' + name) }
    catch (error) {
      const entry = { name, status: 'fail', durationMs: Date.now() - started, error: error.stack || String(error) }; results.push(entry)
      console.error('失败 ' + name + '\n' + entry.error)
      try { await screenshot(`failure-${results.length}`); fs.writeFileSync(path.join(reports, `${phase}-failure-${results.length}.html`), await evaluate(() => document.documentElement.outerHTML)) } catch (e) { entry.captureError = String(e) }
    } finally { fault.mode = null; fault.listDelay = 0 }
  }
  if (phase === 'restart') {
    await test('真实 Electron 进程重启：已删消息不回来，保留项及操作记录持久存在', async () => {
      const expected = JSON.parse(fs.readFileSync(path.join(reports, 'restart-expected.json'), 'utf8'))
      assert.deepEqual(ids(await list()), expected.ids)
      assert.deepEqual(ids(disk()), expected.ids)
      await openInbox(); await tab('全部')
      await until(async () => (await visibleTitles()).length === expected.ids.length, 'restart Inbox render')
      assert.deepEqual((await visibleTitles()).sort(), expected.titles.sort())
      assert.ok(opLog().some((e) => e.detail?.includes(expected.deleted)))
      await screenshot('persisted-after-restart')
    })
  } else {
    await test('真实 preload API 返回 Promise<boolean>，缺失/重复 ID 幂等且不影响其他通知', async () => {
      await seed([notification('api-delete'), notification('api-keep')])
      const result = await evaluate(async () => {
        const promise = window.api.notify.remove('api-delete')
        const thenable = Boolean(promise && typeof promise.then === 'function')
        return { thenable, first: await promise, second: await window.api.notify.remove('api-delete'), missing: await window.api.notify.remove('nonexistent'), empty: await window.api.notify.remove('') }
      })
      assert.equal(result.thenable, true); assert.equal(result.first, true)
      assert.equal(typeof result.second, 'boolean'); assert.equal(typeof result.missing, 'boolean'); assert.equal(result.empty, false)
      assert.deepEqual(ids(await list()), ['api-keep']); assert.deepEqual(ids(disk()), ['api-keep'])
      assert.equal(opLog().filter((e) => e.detail?.includes('id=api-delete;')).length, 1)
    })
    for (const label of ['全部', '未读', '待处理']) {
      await test(`真实 ${label} 标签逐条点击删除，其他通知完整保留`, async () => {
        const target = notification('tab-' + label, label === '待处理' ? { kind: 'service', level: 'strong', taskId: 'missing-task', ref: 'service:missing' } : {})
        const keep = notification('keep-' + label)
        await seed([target, keep]); if (label !== '全部') await tab(label === '待处理' ? '待处理 (1)' : label)
        await confirmDelete(target.id); await gone(target.id, target.title)
        assert.deepEqual(await list(), [keep]); assert.deepEqual(disk(), [keep])
      })
    }
    await test('确认前取消和 Escape 均不调用删除 IPC、不改内存/磁盘/操作记录', async () => {
      const target = notification('cancel')
      await seed([target, notification('cancel-keep')])
      const before = structuredClone(await list()), beforeOps = opLog().length
      const calls = events.filter((e) => e.kind === 'remove-ipc').length
      let row = await beginDelete(target.id)
      await choose(row + ' .notif-remove-confirm button', '取消')
      await until(() => evaluate(() => !document.querySelector('.notif-remove-confirm')), 'cancel closed row confirmation')
      row = await beginDelete(target.id); await key('Escape')
      await until(() => evaluate(() => !document.querySelector('.notif-remove-confirm')), 'native Escape cancels')
      assert.deepEqual(await list(), before); assert.deepEqual(disk(), before)
      assert.equal(events.filter((e) => e.kind === 'remove-ipc').length, calls); assert.equal(opLog().length, beforeOps)
    })
    await test('服务异常/原任务不存在：待处理 1→0、侧栏角标更新、普通通知和任务文件保留', async () => {
      const target = notification('service-crashed', { kind: 'service', level: 'strong', taskId: 'deleted-task', ref: 'service:deleted-service', title: '服务异常退出：离线测试' })
      const keep = notification('ordinary-survivor', { read: true })
      await seed([target, keep])
      const tasksFile = path.join(process.env.DESKCODE_USERDATA, 'data/tasks.json')
      const beforeTasks = fs.readFileSync(tasksFile, 'utf8')
      assert.equal(await evaluate(() => document.querySelector('.side-foot [aria-label="站内信"] .badge')?.textContent), '1')
      await tab('待处理 (1)'); await confirmDelete(target.id); await gone(target.id, target.title)
      await until(() => evaluate(() => !document.querySelector('.side-foot [aria-label="站内信"] .badge')), 'pending sidebar badge 1 to 0')
      assert.equal(await evaluate(() => document.querySelector('.page-col > .seg button:nth-child(2)')?.textContent), '待处理')
      assert.ok(await evaluate(() => document.querySelector('.panel-empty')?.textContent.includes('没有需要你处理')))
      assert.deepEqual(await list(), [keep]); assert.equal(fs.readFileSync(tasksFile, 'utf8'), beforeTasks)
      await screenshot('todo-zero-after-service-delete')
    })
    for (const mode of ['false', 'reject']) {
      await test(`真实 IPC 模拟 ${mode}：消息和计数不假消失，错误可见，重试成功`, async () => {
        const target = notification('failure-' + mode, { kind: 'service', level: 'strong' })
        await seed([target, notification('failure-keep-' + mode)])
        const before = structuredClone(await list()), beforeOps = opLog().length
        fault.mode = mode
        const row = await confirmDelete(target.id)
        await until(() => evaluate((s) => Boolean(document.querySelector(s + ' [role="alert"]')), row), 'visible deletion failure feedback')
        assert.deepEqual(await list(), before); assert.deepEqual(disk(), before); assert.equal(opLog().length, beforeOps)
        assert.ok((await visibleTitles()).includes(target.title))
        assert.equal(await evaluate(() => document.querySelector('.page-col > .seg button:nth-child(2)')?.textContent), '待处理 (1)')
        await screenshot(`failure-retained-${mode}`)
        fault.mode = null; await choose(row + ' .notif-remove-confirm button', '确认删除'); await gone(target.id, target.title)
      })
    }
    await test('实际原子写入 rename 失败：真实 store/IPC 返回失败，界面与磁盘均保留', async () => {
      const target = notification('disk-failure')
      await seed([target, notification('disk-failure-keep')])
      const before = structuredClone(await list()), beforeOps = opLog().length
      const rename = fs.renameSync
      try {
        fs.renameSync = function (from, to, ...args) {
          if (String(to).endsWith('notifications.json')) throw Object.assign(new Error('INBOX_TEST_DISK_EACCES'), { code: 'EACCES' })
          return rename.call(this, from, to, ...args)
        }
        const row = await confirmDelete(target.id)
        await until(() => evaluate((s) => Boolean(document.querySelector(s + ' [role="alert"]')), row), 'actual persistence failure is visible')
        assert.deepEqual(await list(), before); assert.deepEqual(disk(), before); assert.equal(opLog().length, beforeOps)
      } finally { fs.renameSync = rename }
    })
    await test('真实引擎审批和提问：删除提醒不批准/拒绝/停止请求，原审批 IPC 仍可处理', async () => {
      await seed([notification('approval-survivor')])
      for (const kind of ['approval', 'question']) {
        assert.equal(typeof engine.__inboxSeedApproval, 'function', '需要测试专用审批播种钩子')
        const taskId = `real-pending-${kind}`
        store.upsertTaskMeta(taskId, { cwd: root, title: `本地${kind}任务`, source: 'app' })
        const fixture = engine.__inboxSeedApproval(taskId, kind)
        const pendingBefore = structuredClone(engine.pendingPermissions())
        const target = store.allNotifications().find((n) => n.ref === fixture.requestId)
        assert.ok(target); assert.equal(target.handled, false)
        wc.send('notify:changed', null)
        await until(async () => (await visibleTitles()).includes(target.title), 'actual engine approval notification rendered')
        const row = await beginDelete(target.id)
        assert.match(await evaluate((s) => document.querySelector(s + ' .notif-remove-note').textContent, row), /不批准、拒绝或停止/)
        await choose(row + ' .notif-remove-confirm button', '确认删除'); await gone(target.id, target.title)
        assert.deepEqual(engine.pendingPermissions(), pendingBefore)
        assert.deepEqual(fixture.state(), { settled: false, outcome: null, pending: 1, state: 'waiting' })
        assert.equal(await evaluate((requestId) => window.api.perm.respond(requestId, { behavior: 'deny', message: '本地回归显式拒绝' }), fixture.requestId), true)
        await until(() => fixture.state().settled, 'actual permission response resolves original pending promise')
        assert.equal(fixture.state().outcome.behavior, 'deny'); assert.equal(fixture.state().pending, 0)
      }
      assert.ok((await list()).some((n) => n.id === 'approval-survivor'))
    })
    await test('慢 IPC 不提前隐藏；连续确认只发一次删除', async () => {
      const target = notification('slow-delete')
      await seed([target, notification('slow-keep')]); fault.mode = 'delay'
      const calls = events.filter((e) => e.kind === 'remove-ipc').length
      const row = await confirmDelete(target.id)
      await sleep(80)
      assert.ok((await visibleTitles()).includes(target.title), 'IPC 未返回时不能乐观假删除')
      assert.ok(store.allNotifications().some((n) => n.id === target.id))
      assert.equal(await evaluate((s) => [...document.querySelectorAll(s + ' .notif-remove-confirm button')].every((b) => b.disabled), row), true)
      await click(row + ' .notif-remove-confirm button:first-child')
      await gone(target.id, target.title)
      assert.equal(events.filter((e) => e.kind === 'remove-ipc').length - calls, 1)
    })
    await test('先发出的旧 notify:list 响应不会把已删消息放回界面', async () => {
      const target = notification('stale-list')
      await seed([target, notification('stale-keep')])
      fault.listDelay = 600; wc.send('notify:changed', null)
      await sleep(80); await confirmDelete(target.id); await gone(target.id, target.title)
      await sleep(850)
      assert.ok(!(await visibleTitles()).includes(target.title)); assert.deepEqual(ids(store.allNotifications()), ['stale-keep'])
    })
    await test('操作记录真实追加、刷新不复活，并为进程重启保留持久化证据', async () => {
      const target = notification('restart-deleted', { kind: 'service', level: 'strong', taskId: 'gone-task', title: '服务异常退出：重启验证' })
      const keep = [notification('restart-keep-unread'), notification('restart-keep-read', { read: true })]
      await seed([target, ...keep]); await confirmDelete(target.id); await gone(target.id, target.title)
      const ops = opLog().filter((e) => e.detail?.includes(`id=${target.id};`))
      assert.equal(ops.length, 1); assert.equal(ops[0].actor, 'user'); assert.equal(ops[0].taskId, 'gone-task')
      const loaded = new Promise((resolve) => wc.once('did-finish-load', resolve)); wc.reload(); await loaded
      await until(() => evaluate(() => Boolean(window.api && document.querySelector('.sidebar'))), 'actual renderer reload')
      await openInbox(); await tab('全部')
      await until(async () => (await visibleTitles()).length === keep.length, 'reloaded list hydrated')
      assert.deepEqual((await visibleTitles()).sort(), keep.map((n) => n.title).sort()); assert.deepEqual(ids(await list()), ids(keep))
      await click('.side-foot button[aria-label="操作记录"]')
      await until(() => evaluate(() => [...document.querySelectorAll('.oplog-row .detail')].some((e) => e.textContent.includes('id=restart-deleted;'))), 'actual operation log UI displays persisted delete')
      await screenshot('operation-log'); await openInbox(); await screenshot('persisted-before-restart')
      fs.writeFileSync(path.join(reports, 'restart-expected.json'), JSON.stringify({ ids: ids(keep), titles: keep.map((n) => n.title), deleted: target.id }, null, 2) + '\n')
      fs.writeFileSync(path.join(reports, 'persisted-notifications.json'), JSON.stringify(disk(), null, 2) + '\n')
      fs.writeFileSync(path.join(reports, 'delete-oplog.json'), JSON.stringify(opLog(), null, 2) + '\n')
    })
  }
  const failed = results.filter((r) => r.status === 'fail').length
  event('suite-complete', { phase, passed: results.length - failed, failed })
  return { electron: process.versions.electron, chromium: process.versions.chrome, phase, failed, passed: results.length - failed, tests: results }
}
module.exports = { runSuite }
