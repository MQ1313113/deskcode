const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

module.exports = async function activity({ test, evaluate, reload, wc, reports, click, until, settle, expanded, head, row, root }) {
  const dot = ' .sidebar-service-dot'
  const a = head('alpha'), one = row('Alpha task 1'), two = row('Alpha task 2')
  const exists = selector => evaluate(s => !!document.querySelector(s), selector)
  const hint = selector => evaluate(s => document.querySelector(s)?.dataset.tip || '', selector + dot)
  const service = (method, ...args) => evaluate((m, a) => window.api.services[m](...a), method, args)
  const push = async services => { wc.send('services:changed', { services, bg: [] }); await settle() }
  const fake = (name, owner, status = 'running') => ({ id: name, name, taskId: owner, project: path.join(root, 'alpha'), cwd: path.join(root, 'alpha'), ready: { kind: 'none' }, command: 'test', run: { status, urls: [], ports: [] }, runs: [] })
  async function hover(selector, text) {
    const [x, y] = await evaluate(s => {
      const el = document.querySelector(s), r = el.getBoundingClientRect()
      return [r.left + r.width / 2, r.top + r.height / 2]
    }, selector + dot)
    const z = wc.getZoomFactor()
    wc.sendInputEvent({ type: 'mouseMove', x: Math.round(x * z), y: Math.round(y * z) })
    await until(() => evaluate(t => document.querySelector('#dc-control-tip')?.textContent.includes(t), text), '悬停：' + text)
  }
  await test('真实服务：折叠提示、共享目录不串任务、切换、重载、重启归属和停止', async () => {
    await reload()
    const { id } = await service('add', { project: path.join(root, 'alpha'), taskId: 'a1', name: '本地预览', command: 'sleep 45', cwd: '.', ready: { kind: 'none' } })
    try {
      assert.equal(await exists(a + dot), false)
      await service('start', id, 'a2')
      await until(async () => (await hint(a)).includes('本地预览（Alpha task 2）'), '项目汇总')
      await expanded('alpha', false)
      await hover(a, '1 个服务运行中')
      await click(a); await click(one)
      assert.equal(await exists(one + dot), false)
      assert.equal(await exists(head('omega') + dot), false)
      await hover(two, '本地预览')
      await reload(); await expanded('alpha', false)
      assert.ok(await exists(a + dot))
      await click('.filters button:nth-child(2)')
      assert.ok(await exists(two + dot)); assert.equal(await exists(one), false)
      assert.equal(await evaluate(() => document.querySelector('.filters button:nth-child(2) i').textContent), '1')
      await service('restart', id, 'a1')
      await until(() => exists(one + dot), '重启后只跟随新任务', 10000)
      assert.equal(await exists(two), false)
      await service('stop', id, 'a1')
      await until(async () => !await exists(one), '停止后移出进行中')
      await click('.filters button:first-child'); assert.equal(await exists(a + dot), false)
    } finally { await service('remove', id) }
  })
  await test('多服务、待确认、未读与执行同时显示；窄侧栏依旧可悬停；异常退出清除标记', async () => {
    await reload()
    await evaluate(() => window.__taskPanelStore.setState(s => ({ settings: { ...s.settings, sidebarWidth: 220 }, tasks: s.tasks.map(t => t.id === 'a1' ? { ...t, state: 'waiting' } : t.id === 'a2' ? { ...t, state: 'running' } : t.id === 'a3' ? { ...t, unread: true } : t) })))
    const web = fake('页面预览', 'a1'), api = fake('接口服务', 'a1'), local = fake('本地缓存', 'a2'), extra = fake('文件服务', 'a3')
    await push([web, api, local, extra]); await click(a)
    assert.match(await hint(a), /^4 个服务运行中/); assert.ok(await exists(a + ' .sidebar-executing-dot'))
    assert.ok(await exists(one + ' .st.waiting')); assert.ok(await exists(two + ' .st.running')); assert.ok(await exists(row('Alpha task 3') + ' .st.unread'))
    assert.match(await hint(one), /^2 个服务运行中/); await hover(one, '接口服务')
    // 只测可见内容，侧栏外侧另有用于拖动宽度的手柄。
    assert.ok(await evaluate(() => {
      const sidebar = document.querySelector('.sidebar'), list = document.querySelector('.task-scroll')
      const marker = document.querySelector('.task-row.waiting .sidebar-service-dot').getBoundingClientRect()
      const actions = document.querySelector('.task-row.waiting .task-actions').getBoundingClientRect()
      const filters = document.querySelector('.filters')
      return sidebar.getBoundingClientRect().width === 220 && list.scrollWidth <= list.clientWidth && marker.right <= actions.left &&
        filters.scrollWidth <= filters.clientWidth && [...filters.children].every(b => b.scrollHeight <= b.clientHeight)
    }))
    await push([web, fake('接口服务', 'a1', 'exited'), fake('本地缓存', 'a2', 'crashed')])
    assert.match(await hint(one), /^1 个服务运行中/); assert.equal(await exists(two + dot), false)
    await push([fake('页面预览', 'a1', 'stopping'), fake('初始化', 'a1', 'starting')])
    assert.equal(await exists('.sidebar-service-dot'), false); assert.ok(await exists(a + ' .sidebar-executing-dot'))
  })
  await test('旧服务无归属不误标共享任务；独立目录、置顶、归档、折叠及更多任务汇总正确', async () => {
    await reload(); await click(a)
    await push([fake('旧服务')]); assert.ok(await exists(a + dot)); assert.equal(await exists('.task-row' + dot), false)
    await evaluate(() => window.__taskPanelStore.setState(s => ({ tasks: s.tasks.map(t => t.id === 'a1' ? { ...t, pinned: true } : t.id === 'a2' ? { ...t, archived: true } : t.id === 'a3' ? { ...t, cwd: 'D:\\Jobs\\Demo' } : t) })))
    await push([fake('置顶服务', 'a1'), fake('归档服务', 'a2'), { ...fake('本地调试'), project: 'd:/jobs/demo/' }, fake('预览服务', 'a10')])
    assert.match(await hint(a), /^4 个服务运行中/); assert.match(await hint(a), /已归档/)
    assert.ok(await exists(one + dot)); assert.ok(await exists(row('Alpha task 3') + dot)); assert.ok(await exists(row('Alpha task 10') + dot))
    await click(a); await expanded('alpha', false); assert.match(await hint(a), /^4 个服务运行中/)
    await push([]); assert.equal(await exists('.sidebar-service-dot'), false)
  })
  await test('项目展开和收起时服务可见，任务执行与服务运行分别标记', async () => {
    await reload()
    await evaluate(() => {
      const titles = ['启动本地预览', '接入订单查询', '检查登录页文案', '更新接口文档']
      window.__taskPanelStore.setState(s => ({ organize: null, settings: { ...s.settings, sidebarWidth: 284 }, proj: { ...s.proj, names: Object.fromEntries(s.proj.mine.map(p => [p.path, ({alpha: '商城工作台', middle: '数据看板', omega: '运营后台', empty: '设计资料'})[p.path.split('/').at(-1)] || '新项目'])) }, tasks: s.tasks.filter(t => !t.id.startsWith('a') || Number(t.id.slice(1)) <= 4).map(t => ({ ...t, title: t.id === 'b1' ? '启动报表服务' : titles[Number(t.id.slice(1)) - 1], state: t.id === 'a2' ? 'running' : 'idle', updatedAt: Date.now() - 180000 })) }))
    })
    await push([fake('网页预览', 'a1'), { ...fake('报表服务', 'b1'), project: path.join(root, 'middle') }])
    await click(head('商城工作台')); await settle()
    assert.ok(await exists(head('数据看板') + dot)); assert.ok(await exists(row('启动本地预览') + dot))
    await hover(head('数据看板'), '报表服务'); await settle()
    fs.writeFileSync(path.join(reports, 'activity.png'), (await wc.capturePage({ x: 0, y: 0, width: 305, height: 560 })).toPNG())
    await push([]); await reload()
  })
}
