const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

module.exports = async function outputs({ test, evaluate, reload, wc, reports, click, until, settle, root }) {
  const dir = path.join(root, 'alpha')
  const names = ['商城源码.zip', '客户端安装包.dmg', '服务端.jar', '部署说明.md', '验收清单.xlsx', 'app.ts', 'package.json', '编译.log', 'README.md']
  const stubs = [...names, '只读文档.pdf', '未成功.md']
  for (const name of stubs) fs.writeFileSync(path.join(dir, name), '# 本地预览示例\n')
  assert.equal(fs.existsSync(path.join(dir, '已删除.zip')), false)
  const visible = () => evaluate(() => [...document.querySelectorAll('.ftab .frow-name')].map(e => e.textContent))
  const expectList = async wanted => {
    await until(async () => (await visible()).length === wanted.length, '文件数量 ' + wanted.length)
    assert.deepEqual((await visible()).sort(), [...wanted].sort())
    await until(() => evaluate(n => Number(document.querySelector('#task-tab-files .tab-count')?.textContent || 0) === n, wanted.length), '页签数量')
  }
  const all = '.file-scope button:last-child', only = '.file-scope button:first-child'
  await test('文件默认是交付：明确发布五个成品、去重，不混入仅读取或失败记录；全选、预览只在当前范围', async () => {
    await reload()
    await evaluate(async () => window.__taskPanelStore.getState().openTask('a1')); await settle()
    await evaluate((dir, names) => {
      const store = window.__taskPanelStore
      const turnId = 'outputs-a1-user', toolUseId = 'outputs-a1-publish'
      const items = [
        { kind: 'user', id: turnId, text: '请交付商城源码、客户端安装包、服务端、部署说明和验收清单。', images: [], ts: 1 },
        ...[['Write', '部署说明.md', 'done'], ['Read', '只读文档.pdf', 'done'], ['Edit', '未成功.md', 'error']].map(([name, filename, status], i) => ({ kind: 'tool', id: 'file-' + i, input: { file_path: filename }, name, status, ts: i + 2 })),
        // 真实成功工具的历史条目形状；相对/绝对重复路径必须仍只得到五个成品。
        { kind: 'tool', id: toolUseId, name: 'mcp__deskcode__publish_files', input: { paths: [...names.slice(0, 5), dir + '/部署说明.md'] }, status: 'done', result: '已登记本轮交付文件：\n' + names.slice(0, 5).map(name => dir + '/' + name).join('\n'), resultData: { isError: false }, ts: 5, endTs: 6 },
        // 迟到的失败发布不能覆盖成功交付，也不能把失败文件混入任一范围。
        { kind: 'tool', id: 'outputs-a1-failed-publish', name: 'mcp__deskcode__publish_files', input: { paths: ['未成功.md'] }, status: 'error', result: '测试失败发布', resultData: { isError: true }, ts: 7, endTs: 8 }
      ]
      const ts = Date.now()
      const records = [...names, '已删除.zip'].map((name, i) => ({ path: dir + '/' + name, ts: ts - i * 1000, src: 'scan' }))
      // 保留全部扫描证据；明确交付按当前历史 user.id / 顶层成功工具 id 关联，不靠时间猜身份。
      records.push(...names.slice(0, 5).map(name => ({ path: dir + '/' + name, ts, src: 'deliver', turnId, toolUseId })))
      store.setState({ outputs: { a1: records }, timelines: { a1: items }, rightTab: 'files', rightOpen: true, preview: null })
    }, dir, names)
    await expectList(names.slice(0, 5)); await settle()
    assert.equal(await evaluate(s => document.querySelector(s)?.textContent, only), '交付文件')
    assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-pressed'), only), 'true')
    assert.equal(await evaluate(() => {
      const { timelines, outputs } = window.__taskPanelStore.getState()
      const user = timelines.a1.find(it => it.kind === 'user')
      const publish = timelines.a1.find(it => it.kind === 'tool' && it.name === 'mcp__deskcode__publish_files' && it.status === 'done')
      const records = outputs.a1.filter(it => it.src === 'deliver')
      return records.length === 5 && records.every(it => it.turnId === user.id && it.toolUseId === publish.id)
    }), true, '五个交付记录必须关联当前历史用户和成功工具身份')
    const rect = await evaluate(() => {
      const el = document.querySelector('.right-panel'), r = el.getBoundingClientRect()
      return { x: Math.ceil(r.left), y: Math.ceil(r.top), width: Math.floor(r.width) - 1, height: Math.min(470, Math.floor(r.height)) }
    })
    fs.writeFileSync(path.join(reports, 'output-files.png'), (await wc.capturePage(rect)).toPNG())
    await click('.ftab-bar button:first-child')
    assert.equal(await evaluate(() => document.querySelectorAll('.frow.sel').length), 5)
    await click(all); await expectList(names)
    assert.equal(await evaluate(() => document.querySelectorAll('.frow.sel').length), 0)
    await click('.frow-main[aria-label="预览文件：app.ts"]')
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().preview.list.length), 9)
    await click('.pv-head > button:first-child'); await expectList(names)
    await click(only); await expectList(names.slice(0, 5))
    await click('.frow-main[aria-label="预览文件：部署说明.md"]')
    await until(() => evaluate(() => document.querySelector('.pv-body')?.textContent.includes('本地预览示例')), '读本地文档')
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().preview.list.length), 5)
    await click('.pv-head > button:first-child'); await expectList(names.slice(0, 5))
  })
  await test('切任务重置交付筛选；仅源码且未发布时显示明确交付空态，仍可手动查看原文件', async () => {
    await click(all); await expectList(names)
    await evaluate(async () => window.__taskPanelStore.getState().openTask('a2')); await settle()
    await evaluate(dir => window.__taskPanelStore.setState({ outputs: { a2: [{ path: dir + '/app.ts', ts: 1, src: 'write' }] }, rightTab: 'files', rightOpen: true }), dir)
    await until(() => evaluate(() => document.querySelector('.ftab .panel-empty')?.textContent.includes('本任务还没有明确发布的交付文件。')), '无明确交付提示')
    assert.equal(await evaluate(s => document.querySelector(s)?.textContent, only), '交付文件')
    assert.equal(await evaluate(s => document.querySelector(s)?.getAttribute('aria-pressed'), only), 'true')
    assert.equal(await evaluate(() => window.__taskPanelStore.getState().allFilesTask), null)
    assert.equal(await evaluate(() => document.querySelector('.ftab .panel-empty')?.textContent), '本任务还没有明确发布的交付文件。过程预览、扫描结果和源码不会自动列为交付。要查看这些文件，请切换到「全部文件」。')
    await expectList([]); await click(all); await expectList(['app.ts'])
    assert.equal(fs.readFileSync(path.join(dir, 'app.ts'), 'utf8'), '# 本地预览示例\n')
    for (const name of stubs) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), '# 本地预览示例\n', '原 stub 文件必须保留：' + name)
    await reload()
  })
}
