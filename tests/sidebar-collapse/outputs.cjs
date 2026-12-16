const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

module.exports = async function outputs({ test, evaluate, reload, wc, reports, click, until, settle, root }) {
  const dir = path.join(root, 'alpha')
  const names = ['商城源码.zip', '客户端安装包.dmg', '服务端.jar', '部署说明.md', '验收清单.xlsx', 'app.ts', 'package.json', '编译.log', 'README.md']
  for (const name of [...names, '只读文档.pdf', '未成功.md']) fs.writeFileSync(path.join(dir, name), '# 本地预览示例\n')
  const visible = () => evaluate(() => [...document.querySelectorAll('.ftab .frow-name')].map(e => e.textContent))
  const expectList = async wanted => {
    await until(async () => (await visible()).length === wanted.length, '文件数量 ' + wanted.length)
    assert.deepEqual((await visible()).sort(), [...wanted].sort())
    await until(() => evaluate(n => Number(document.querySelector('#task-tab-files .tab-count')?.textContent || 0) === n, wanted.length), '页签数量')
  }
  const all = '.file-scope button:last-child', only = '.file-scope button:first-child'
  await test('文件默认是输出：去重、过滤、不显示仅读取或失败记录；全选、预览只在当前范围', async () => {
    await reload()
    await evaluate(async () => window.__taskPanelStore.getState().openTask('a1')); await settle()
    await evaluate((dir, names) => {
      const store = window.__taskPanelStore
      const items = [['Write', '部署说明.md', 'done'], ['Read', '只读文档.pdf', 'done'], ['Edit', '未成功.md', 'error']].map(([name, filename, status], i) => ({ kind: 'tool', id: 'file-' + i, input: { file_path: filename }, name, status, ts: i + 1 }))
      const records = [...names, '已删除.zip'].map((name, i) => ({ path: dir + '/' + name, ts: Date.now() - i * 1000, src: 'scan' }))
      store.setState({ outputs: { a1: records }, timelines: { a1: items }, rightTab: 'files', rightOpen: true, preview: null })
    }, dir, names)
    await expectList(names.slice(0, 5)); await settle()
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
  await test('切任务重置筛选；仅源码时显示空状态，仍可手动查看原文件', async () => {
    await click(all); await expectList(names)
    await evaluate(async () => window.__taskPanelStore.getState().openTask('a2')); await settle()
    await evaluate(dir => window.__taskPanelStore.setState({ outputs: { a2: [{ path: dir + '/app.ts', ts: 1, src: 'write' }] }, rightTab: 'files', rightOpen: true }), dir)
    await until(() => evaluate(() => document.querySelector('.ftab .panel-empty')?.textContent.includes('暂未识别到输出文件')), '无产物提示')
    await expectList([]); await click(all); await expectList(['app.ts'])
    assert.equal(fs.readFileSync(path.join(dir, 'app.ts'), 'utf8'), '# 本地预览示例\n')
    await reload()
  })
}
