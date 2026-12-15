const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { performance } = require('node:perf_hooks')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const hash = s => createHash('sha256').update(s).digest('hex')
const median = a => { const x = [...a].sort((a,b) => a-b), m = Math.floor(x.length / 2); return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2 }
function section(i) {
  return `## 阶段 ${i}：连续输出与 Markdown\n\nENERGY_SECTION_${i}。这一段用于测试真实客户端在较长历史下持续追加文本的开销，而不是模拟一个简化的渲染器。保留 **粗体**、*强调*、\`inline_code_${i}\` 和 [离线链接](#section-${i})；中文、English、数字 0123456789 都应正确保留。\n\n` +
    `- 读取已有历史，确认消息顺序和滚动状态。\n- 连续接收细小分块，并验证不能丢失末尾字符。\n- 在可见窗口与隐藏窗口下使用完全相同的输入。\n\n` +
    `| 指标 | 数据 | 说明 |\n| --- | ---: | --- |\n| CPU | ${i} | 累计时间不是电功耗 |\n| 更新 | ${i + 1} | 区分发布和 DOM 变更 |\n\n` +
    `\`\`\`typescript\nconst stage${i} = { index: ${i}, label: "energy-${i}" }\nfunction check${i}(value: string): boolean {\n  return value.endsWith("ENERGY_SECTION_${i}")\n}\n\`\`\`\n\n> 引用：不修改生产代码，不使用正式 out，不替换 Markdown 渲染逻辑。\n\n`
}
async function runSuite(win, reports, { fixture: f }) {
  const wc = win.webContents
  const evaluate = async (fn, ...args) => {
    const r = await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`, true)
    if (!r.ok) throw Error(r.error)
    return r.value
  }
  const until = async (fn, label, timeout = 20000) => { const end = performance.now() + timeout; while (performance.now() < end) { const r = await fn(); if (r) return r; await sleep(100) } throw Error('超时：' + label) }
  const streamText = '# 长任务流式报告\n\nENERGY_BEGIN。\n\n' + Array.from({ length: 32 }, (_, i) => section(i)).join('') + '\nENERGY_END_315：所有分块均已完整到达。\n'
  const chunks = Array.from({ length: 480 }, (_, i) => streamText.slice(Math.floor(i * streamText.length / 480), Math.floor((i + 1) * streamText.length / 480)))
  const histories = Array.from({ length: 80 }, (_, i) => [f.user(`历史用户 ${i}：请分析阶段 ${i}，保留全部上下文。`, `energy-user-${i}`), f.assistant(section(i), `energy-history-${i}`)]).flat()
  histories.push(f.user('请持续输出完整长报告，直到 ENERGY_END_315。', 'energy-current-user'))
  const workload = { version: 1, historyMessages: histories.length, historyChars: histories.reduce((s,m) => s + JSON.stringify(m).length, 0), historySha256: hash(JSON.stringify(histories)), streamChars: streamText.length, streamBytes: Buffer.byteLength(streamText), streamSha256: hash(streamText), chunks: chunks.length, intervalMs: 25, markdownSections: 32, window: [1280,800], zoom: 1 }
  fs.writeFileSync(path.join(reports, 'workload.json'), JSON.stringify(workload, null, 2) + '\n')
  const errors = [], cases = []
  wc.on('console-message', (_event, ...args) => { if (args.some(x => /Uncaught|Maximum update depth|Invalid hook|not a function|Cannot read properties/.test(String(x)))) errors.push(args.map(String)) })
  let ticks = null
  if (process.platform === 'linux') ticks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())
  const pid = wc.getOSProcessId()
  function cpu() {
    if (ticks == null) return null
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = s.slice(s.lastIndexOf(')') + 2).trim().split(/\s+/)
    return { userSeconds: Number(fields[11]) / ticks, systemSeconds: Number(fields[12]) / ticks }
  }
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Performance.enable')
  const cdp = async () => Object.fromEntries((await wc.debugger.sendCommand('Performance.getMetrics')).metrics.map(m => [m.name, m.value]))
  async function seed(mode) {
    win.show(); win.focus(); wc.focus(); wc.setZoomFactor(1); win.setSize(1280,800)
    f.reset(); f.tasks = [f.task('energy', { title: '长任务界面能耗基准', state: 'running' })]; f.contexts = { energy: f.info('energy') }; f.histories = { energy: histories }
    await evaluate(async () => {
      const s = window.__contextStore.getState()
      await s.refreshTasks()
      await s.openTask('energy')
      // openTask 缓存已加载的 builder；复测每一轮必须使用真实历史入口重建。
      await window.__contextStore.getState().reloadHistory('energy')
      window.__contextStore.setState({ rightOpen: false, preview: null, findOpen: false, settingsOpen: false, envOpen: false })
    })
    await until(() => evaluate(() => !window.__contextStore.getState().loadingHistory.energy && document.querySelectorAll('.msg-ai').length === 80), '真实历史加载/Markdown 渲染')
    await sleep(700)
    if (mode === 'hidden') win.hide()
    await sleep(mode === 'hidden' ? 1100 : 300)
    return evaluate(() => ({ visibilityState: document.visibilityState, hidden: document.hidden, backgroundThrottling: null, historyItems: window.__contextStore.getState().timelines.energy.length, historyDomMessages: document.querySelectorAll('.msg-ai').length, width: innerWidth, height: innerHeight }))
  }
  async function instrument() {
    await evaluate(() => {
      window.__energyCleanup?.()
      const metrics = { storeUpdates: 0, timelinePublications: 0, domMutationBatches: 0, domMutationRecords: 0, childListRecords: 0, characterDataRecords: 0, deltaReceived: 0, longTasks: 0, longTaskTotalMs: 0, longTaskMaxMs: 0 }
      window.__energyMetrics = metrics
      const unsubscribe = window.__contextStore.subscribe((s,p) => { metrics.storeUpdates++; if (s.timelines.energy !== p.timelines.energy) metrics.timelinePublications++ })
      const off = window.api.on('task:event', p => { if (p.taskId === 'energy' && p.msg?.type === 'stream_event' && p.msg.event?.type === 'content_block_delta' && p.msg.event.delta?.type === 'text_delta') metrics.deltaReceived++ })
      const root = document.querySelector('.task-view .timeline')
      if (!root) throw Error('找不到实际 Timeline 组件')
      const observer = new MutationObserver(records => { metrics.domMutationBatches++; metrics.domMutationRecords += records.length; for (const r of records) { if (r.type === 'childList') metrics.childListRecords++; else if (r.type === 'characterData') metrics.characterDataRecords++ } })
      observer.observe(root, { subtree: true, childList: true, characterData: true })
      let longObserver
      if (PerformanceObserver.supportedEntryTypes.includes('longtask')) { longObserver = new PerformanceObserver(list => { for (const e of list.getEntries()) { metrics.longTasks++; metrics.longTaskTotalMs += e.duration; metrics.longTaskMaxMs = Math.max(metrics.longTaskMaxMs, e.duration) } }); longObserver.observe({ type: 'longtask' }) }
      window.__energyCleanup = () => { unsubscribe(); if (typeof off === 'function') off(); observer.disconnect(); longObserver?.disconnect() }
    })
  }
  const stream = ev => wc.send('task:event', { taskId: 'energy', msg: { type: 'stream_event', event: ev } })
  const metricsKeys = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'RecalcStyleCount']
  try {
    const rounds = Number(process.env.DC_ENERGY_UI_ROUNDS || 2), modes = (process.env.DC_ENERGY_UI_MODES || 'visible,hidden').split(',')
    // 同轮轮换顺序，减少系统热状态/执行顺序的偏差；每次从相同 history 重新建立 builder。
    for (let round = 1; round <= rounds; round++) for (const mode of round % 2 ? modes : [...modes].reverse()) {
      const result = { round, mode, status: 'fail' }
      const errorStart = errors.length
      try {
        console.log(`开始 ${mode} 第 ${round} 轮：${chunks.length} 块 / ${streamText.length} 字符`)
        result.initial = await seed(mode)
        result.initial.backgroundThrottling = wc.getLastWebPreferences().backgroundThrottling ?? true
        assert.equal(win.isVisible(), mode === 'visible')
        assert.equal(result.initial.hidden, mode === 'hidden', '隐藏测试必须触发 Chromium visibility 状态')
        assert.equal(result.initial.historyItems, histories.length)
        await instrument()
        const c0 = cpu(), p0 = await cdp(), start = performance.now(), lags = []
        stream({ type: 'message_start', message: { id: 'energy-stream-response', role: 'assistant' } })
        stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        // 在主进程按绝对时间发送；不使用 renderer 定时器，也不等待每块执行 JS。
        for (let i = 0; i < chunks.length; i++) {
          const due = start + i * workload.intervalMs
          if (performance.now() < due) await sleep(due - performance.now())
          lags.push(Math.max(0, performance.now() - due))
          stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunks[i] } })
        }
        const lastSent = performance.now()
        stream({ type: 'content_block_stop', index: 0 })
        stream({ type: 'message_stop' })
        wc.send('task:state', { taskId: 'energy', state: 'idle', pendingCount: 0 })
        const complete = () => evaluate((length) => { const s = window.__contextStore.getState(), item = s.timelines.energy?.find(x => x.kind === 'text' && x.msgId === 'energy-stream-response'), node = document.querySelector('[data-tid="s:energy-stream-response:0"] .md'); return window.__energyMetrics.deltaReceived === 480 && item?.text.length === length && !item.streaming && node?.textContent.includes('ENERGY_END_315：所有分块均已完整到达。') }, streamText.length)
        if (mode === 'visible') await until(complete, '末尾完整输出/最终 DOM', 20000)
        // 隐藏时 Chromium/React 可以暂停提交，不能强迫它完成 DOM 再当成后台样本。
        // 固定 1.2s 静置后立即结束后台测量；恢复可见仅用于之后的正确性检查。
        await sleep(1200)
        const end = performance.now(), p1 = await cdp(), c1 = cpu()
        const measured = await evaluate(() => { const item = window.__contextStore.getState().timelines.energy?.find(x => x.kind === 'text' && x.msgId === 'energy-stream-response'); return { metrics: { ...window.__energyMetrics }, hidden: document.hidden, visibilityState: document.visibilityState, publishedChars: item?.text.length || 0, domEndMarker: !!document.querySelector('[data-tid="s:energy-stream-response:0"] .md')?.textContent.includes('ENERGY_END_315：所有分块均已完整到达。') } })
        assert.equal(measured.hidden, mode === 'hidden', '测量结束时必须仍然处于指定场景')
        result.measurementEnd = { hidden: measured.hidden, visibilityState: measured.visibilityState, publishedChars: measured.publishedChars, deltaReceived: measured.metrics.deltaReceived, domEndMarker: measured.domEndMarker }
        let resumeDrainMs = null
        if (mode === 'hidden') { const resumed = performance.now(); win.show(); win.focus(); wc.focus(); await until(complete, '恢复可见后末尾完整输出/最终 DOM', 20000); await sleep(300); resumeDrainMs = performance.now() - resumed }
        const final = await evaluate(() => {
          const items = window.__contextStore.getState().timelines.energy, matches = items.filter(x => x.kind === 'text' && x.msgId === 'energy-stream-response'), root = document.querySelector('[data-tid="s:energy-stream-response:0"]'), md = root?.querySelector('.md')
          return { metrics: { ...window.__energyMetrics }, text: matches[0]?.text, streaming: matches[0]?.streaming, matchCount: matches.length, domMatchCount: document.querySelectorAll('[data-tid="s:energy-stream-response:0"]').length, domText: md?.textContent || '', headings: [...(md?.querySelectorAll('h2') || [])].map(e => e.textContent), tables: md?.querySelectorAll('table').length, codes: [...(md?.querySelectorAll('pre code') || [])].map(e => e.textContent), visibilityState: document.visibilityState, hidden: document.hidden }
        })
        assert.equal(final.metrics.deltaReceived, chunks.length)
        assert.equal(final.text, streamText, '必须精确匹配所有流式文字，不允许最终 assistant 快照掩盖丢块')
        assert.equal(final.streaming, false); assert.equal(final.matchCount, 1); assert.equal(final.domMatchCount, 1)
        assert.equal(final.headings.length, 32); assert.equal(final.tables, 32); assert.equal(final.codes.length, 32)
        for (let i = 0; i < 32; i++) { assert.ok(final.domText.includes(`ENERGY_SECTION_${i}`)); assert.ok(final.headings[i].startsWith(`阶段 ${i}：`)); assert.equal(final.codes[i], `const stage${i} = { index: ${i}, label: "energy-${i}" }\nfunction check${i}(value: string): boolean {\n  return value.endsWith("ENERGY_SECTION_${i}")\n}\n`) }
        assert.ok(final.domText.includes('ENERGY_BEGIN。')); assert.ok(final.domText.endsWith('ENERGY_END_315：所有分块均已完整到达。'))
        assert.equal(final.hidden, false)
        assert.deepEqual(errors.slice(errorStart), [], 'renderer 不能有异常')
        assert.ok(final.metrics.timelinePublications > 0, '必须观察到真实 store 刷新')
        assert.ok(final.metrics.domMutationBatches > 0, '必须观察到真实 DOM 更新')
        const cpuSeconds = c1 && c0 ? (c1.userSeconds - c0.userSeconds) + (c1.systemSeconds - c0.systemSeconds) : null
        result.metrics = { ...measured.metrics, rendererCpuSeconds: cpuSeconds, rendererUserCpuSeconds: c1 && c0 ? c1.userSeconds - c0.userSeconds : null, rendererSystemCpuSeconds: c1 && c0 ? c1.systemSeconds - c0.systemSeconds : null, elapsedMs: end - start, sendDurationMs: lastSent - start, finalDrainMs: end - lastSent, sendLagP50Ms: median(lags), sendLagP95Ms: [...lags].sort((a,b) => a-b)[Math.floor(lags.length * .95)], sendLagMaxMs: Math.max(...lags), JSHeapUsedSize: p1.JSHeapUsedSize }
        for (const key of metricsKeys) result.metrics[key] = p1[key] != null && p0[key] != null ? p1[key] - p0[key] : null
        result.correctness = { exactStreamSha256: hash(final.text), fullTextMatches: true, deltaCount: final.metrics.deltaReceived, duplicateMessages: false, streamingEnded: true, markdownHeadings: final.headings.length, markdownTables: final.tables, exactCodeBlocks: final.codes.length, allSectionMarkers: true, endMarker: true, validatedAfterResume: mode === 'hidden', resumeDrainMs, finalHidden: final.hidden, finalVisibility: final.visibilityState }
        result.status = 'pass'
        console.log(`通过 ${mode} 第 ${round} 轮：renderer CPU=${cpuSeconds?.toFixed(3) ?? 'n/a'}s；timeline 发布=${measured.metrics.timelinePublications}；DOM 批次=${measured.metrics.domMutationBatches}；发送 ${result.metrics.sendDurationMs.toFixed(0)}ms`)
      } catch (error) { result.error = error.stack || String(error); console.error(result.error) }
      finally { await evaluate(() => window.__energyCleanup?.()).catch(() => {}); cases.push(result); fs.writeFileSync(path.join(reports, 'cases.json'), JSON.stringify(cases, null, 2) + '\n') }
    }
  } finally { wc.debugger.detach() }
  const aggregates = {}
  for (const mode of ['visible', 'hidden']) {
    const good = cases.filter(c => c.mode === mode && c.status === 'pass')
    if (!good.length) continue
    aggregates[mode] = { samples: good.length }
    for (const k of Object.keys(good[0].metrics)) { const values = good.map(c => c.metrics[k]); if (values.every(v => typeof v === 'number')) aggregates[mode][k] = median(values) }
  }
  return { failed: cases.filter(c => c.status !== 'pass').length, passed: cases.filter(c => c.status === 'pass').length, cases, aggregates, workload, electron: process.versions.electron, chromium: process.versions.chrome, rendererPid: pid, cpuClockTicksPerSecond: ticks, errors, scope: '真实 main/preload/store/TimelineBuilder/TaskView/Markdown；context-ui 离线 IPC；主进程定时发送 task:event。只暴露原始 store，不改 UI 逻辑。', caveats: ['CPU 时间与 CDP 指标不是电池能耗或功率。', 'timelinePublications 是 Zustand 时间线引用变化，domMutationBatches 是 MutationObserver 回调次数；都不是 React commit 次数。', '使用 context-ui 相同的软件渲染（disableHardwareAcceleration）；隐藏窗口保留产品默认 backgroundThrottling，无 setBackgroundThrottling(false)。', '测量包含 1.2s 收尾和少量固定仪器开销；不含构建与历史初始加载。CPU /proc 仅 Linux 可用。', '隐藏场景只测真正隐藏的固定流输出时段，结束后恢复可见核验全部输出；恢复耗时单独记录、不计入后台 CPU/更新次数。measurementEnd 明确报告后台是否已完成 DOM。', '短基准用于同机相对比较，不设通用性能阈值；查看发送延迟和各轮离散情况。'] }
}
module.exports = { runSuite }
