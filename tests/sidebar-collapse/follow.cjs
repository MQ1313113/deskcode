const assert = require('node:assert/strict')
const assistant = (id, content) => ({ type: 'assistant', uuid: id, message: { id, role: 'assistant', content } })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// 测试专用的提交回执，保留真实的 Composer、信任检查、store、时间线、IPC 和滚动容器。
async function reply(e, id, text) {
  if (text === '模拟拒绝') return { ok: false, error: '测试发送未成功' }
  if (text === '延迟确认') await sleep(900)
  if (text === '先到回复') {
    e.sender.send('task:event', { taskId: id, msg: assistant('before', '先到的输出') })
    await sleep(100)
  }
  return { ok: true }
}

async function run({ test, evaluate, reload, wc, click, until, settle, key }) {
  const input = '.task-view .composer textarea'
  const state = () => evaluate(() => {
    const el = document.querySelector('.task-view .scroller')
    return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, top: el.scrollTop, jump: !!document.querySelector('.task-view .jump'),
      draft: document.querySelector('.task-view textarea')?.value, count: el.querySelectorAll('.msg-user').length,
      last: [...el.querySelectorAll('.msg-user')].at(-1)?.textContent, task: window.__taskPanelStore.getState().activeId }
  })
  async function history(id) {
    await evaluate(id => window.__taskPanelStore.getState().openTask(id), id)
    for (let i = 0; i < 65; i++) wc.send('task:event', { taskId: id, msg: assistant(`history-${i}`, `历史记录 ${i}`) })
    await settle()
    await until(() => evaluate(() => document.querySelector('.task-view .scroller')?.scrollHeight > 1600), '长对话')
  }
  async function up() {
    await evaluate(() => { document.querySelector('.task-view .scroller').scrollTop = 145 })
    await until(async () => (await state()).jump, '手动上翻')
    return (await state()).top
  }
  async function type(text) {
    await click(input); await key('a', ['control']); await wc.insertText(text); await settle()
  }
  async function bottom() {
    await settle()
    const s = await state()
    assert.ok(Math.abs(s.gap) <= 2, `距离底部仍有 ${s.gap} 像素`)
    assert.equal(s.jump, false)
  }
  await test('长对话上翻后按回车，发送成功即回底部，无需等模型回复', async () => {
    await reload(); await history('a5'); await up(); await type('请继续处理最新请求')
    await evaluate(() => {
      const el = document.querySelector('.task-view .scroller')
      const observer = new MutationObserver(() => {
        if (!el.querySelector('.msg-user')) return
        window.__firstGap = el.scrollHeight - el.scrollTop - el.clientHeight
        observer.disconnect()
      })
      observer.observe(el, { childList: true, subtree: true })
    })
    await key('Enter'); await until(async () => (await state()).count === 1, '消息写入')
    assert.ok(Math.abs(await evaluate(() => window.__firstGap)) <= 2, '用户消息插入后的首帧应在底部')
    assert.equal((await state()).draft, ''); assert.match((await state()).last, /最新请求/); await bottom()
  })
  await test('多行消息用按钮排队发送；输入框收缩和延后排版后仍在底部', async () => {
    await up(); await type('多行补充\n'.repeat(12) + '最后一行'); await click('.task-view .composer .send'); await bottom()
    assert.equal((await state()).count, 2)
    await evaluate(() => { document.querySelector('.scroller .column').style.paddingBottom = '190px' })
    await bottom()
    await evaluate(() => { document.querySelector('.scroller .column').style.paddingBottom = '' }); await settle()
  })
  await test('上翻后新输出不抢位置；下一次发送恢复跟随，即使回复比回执更早', async () => {
    const top = await up()
    wc.send('task:event', { taskId: 'a5', msg: assistant('above', '新输出'.repeat(80)) }); await settle()
    assert.equal((await state()).top, top)
    assert.ok(await evaluate(() => document.querySelector('.scroller').textContent.includes('新输出')))
    await type('先到回复'); await key('Enter'); await until(async () => (await state()).draft === '', '发送回执'); await bottom()
    assert.ok(await evaluate(() => [...document.querySelectorAll('.scroller [data-tid]')].at(-1)?.textContent.includes('先到的输出')))
    wc.send('task:event', { taskId: 'a5', msg: assistant('after', '继续输出'.repeat(80)) }); await bottom()
  })
  await test('空回车、换行、输入法选字和提交失败均不滚动，不清除失败草稿', async () => {
    const top = await up(); const before = (await state()).count
    await click(input); await key('Enter'); await type('未发送的内容'); await key('Enter', ['shift'])
    await evaluate(() => document.querySelector('.task-view textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })))
    await settle(); assert.equal((await state()).count, before); assert.equal((await state()).top, top)
    await type('模拟拒绝'); await key('Enter'); await settle()
    const s = await state(); assert.equal(s.draft, '模拟拒绝'); assert.equal(s.count, before); assert.equal(s.top, top)
  })
  await test('迟到的发送回执不改变另一任务的位置；手动回到底部按钮仍能恢复跟随', async () => {
    await type('延迟确认'); await key('Enter'); await history('a6'); const top = await up()
    await until(() => evaluate(() => window.__taskPanelStore.getState().timelines.a5.some(t => t.kind === 'user' && t.text === '延迟确认')), '前一任务回执')
    await settle(); const s = await state(); assert.equal(s.task, 'a6'); assert.equal(s.top, top); assert.equal(s.count, 0)
    await click('.task-view .jump'); await until(async () => Math.abs((await state()).gap) <= 2, '手动回底部')
    await bottom()
  })
  await reload()
}
module.exports = { run, reply }
