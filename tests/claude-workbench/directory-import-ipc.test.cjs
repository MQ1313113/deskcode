'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, CORE } = require('./fixture.cjs')

// 目录选择、真实落盘和交互见 directory-import-e2e；这里单独检查隔离桥的参数边界。
test('目录导入：非本地主页面不能选择、确认或取消；前端不能指定扫描路径', async () => {
  const f = fixture()
  try {
    for (const channel of [CORE.pickDirectoryImport, CORE.confirmDirectoryImport, CORE.cancelDirectoryImport]) {
      for (const event of [{ sender: {}, senderFrame: f.event.senderFrame }, { sender: f.event.sender, senderFrame: { url: f.event.senderFrame.url } }]) {
        await assert.rejects(f.invokeWith(event, channel, '任意'), /拒绝.*IPC/)
      }
    }
    await assert.rejects(f.invoke(CORE.pickDirectoryImport, f.directory), /目录选择窗口/)
    assert.equal(f.calls.length, 0)
  } finally { await f.close() }
})

test('目录导入：空选择、原始路径字段和非法角色不能到达持久化方法', async () => {
  const f = fixture()
  const seen = []
  f.wb.store.commitDirectoryImport = (token, picks) => { seen.push([token, picks]); return { projectsAdded: 1, tasksAdded: 0, skipped: 0 } }
  f.wb.store.cancelDirectoryImport = token => { seen.push(['取消', token]) }
  try {
    const valid = { id: 'candidate', kind: 'project' }
    for (const [token, picks] of [[null, [valid]], ['', [valid]], ['t', []], ['t', {}], ['t', [{ ...valid, path: f.directory }]], ['t', [{ id: '候选', kind: '任意' }]], ['t', [{ kind: 'task' }]], ['t', Array(1201).fill(valid)]]) {
      await assert.rejects(f.invoke(CORE.confirmDirectoryImport, token, picks), /导入选择无效/)
    }
    await assert.rejects(f.invoke(CORE.cancelDirectoryImport, null), /预览编号无效/)
    assert.equal(seen.length, 0)
    assert.equal((await f.invoke(CORE.confirmDirectoryImport, '一次预览', [valid])).projectsAdded, 1)
    await f.invoke(CORE.cancelDirectoryImport, '一次预览')
    assert.equal(seen.length, 2)
    assert.equal(f.calls.length, 0)
  } finally { await f.close() }
})
