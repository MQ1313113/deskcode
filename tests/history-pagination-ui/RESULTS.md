# 历史分页真实 Electron UI 验收结果

## 最新 0.3.25：分页17/17通过

2026-12-29 在最终修复源码上重新独立构建，真实分页窗口 **17/17 通过，退出码0**。报告目录为 `artifacts/2026-12-29T06-33-22-165Z/`，完整外层日志为 `/tmp/dc0325-history/history-pagination-ui-final2.log`。完整性报告确认运行期间源码和生产 out 未变，临时配置已清理。

最终其余套件为导航14/14、状态16/16、历史保留6/6、布局29/29，总计 **82/82真实窗口场景通过**。对应各套件报告时间目录分别为 `2026-12-29T06-38-40-055Z`、`2026-12-29T06-38-03-310Z`、`2026-12-29T06-35-39-014Z`、`2026-12-29T06-35-47-423Z`。五套源码摘要完全相同，完整性检查全为true。最终汇总为 `/tmp/dc0325-packaging/regression-results-final.json`，不重复计算旧版80项或连接包装器。

导航回底旧断言曾跨阅读双页和最新单页比较绝对scrollTop；现严格验收距离底部、最新回复尾部真实可见、仅30轮挂载和后续每次增量持续贴底。状态长历史旧断言要求完整读取140条就挂载140节点；现保留140条缓存及70用户原文，并核对最新60个用户/助手节点，原生上翻、发送回底与安全断言均保留。导航另有14项全部通过但保护检查因同期状态测试文件修改而失败的一轮，证据保留在 `2026-12-29T06-37-11-501Z`；最终重新运行，受保护文件不变门禁通过。

本版新增61轮本地发送与历史近页合并的真实场景：发送仅走明确静态IPC回执，不加载SDK或模型；61条用户和完整回复保留，最近30条回复与其后执行统计均实际显示，原生切走切回不减少。120轮工具场景验证手动展开跨两次切换和完整重载保留，完整缓存120轮但仅挂载最近30轮工具及用户；同场景另验证早期会话边界真实可见且仍有界挂载。

此前失败证据均保留：`artifacts/2026-12-29T06-17-02-873Z/`为14通过、3失败；`artifacts/2026-12-29T06-29-32-865Z/`为16通过、1失败。第一轮暴露测试对不同高度窗口直接比较scrollTop、要求窗口外回复仍挂载以及执行统计节点必有data-tid的旧假设；改为距离底部、实际定位和相邻统计节点严格验收，未放宽3像素阈值或原文断言。第二轮新增定位调用漏传真实接口必需的q字符串而触发渲染错误；补齐合法助手消息种类和空q后，安全审计保持零渲染错误并通过。

源码修复前的历史错序及停止空占位失败探针另存 `/tmp/dc0325-history/`。独立审查发现的轮次尾部、非空正文保护、唯一身份关联、跨会话工具结果和旧会话定位边界均新增实际函数回归；冻结源码离线总计489项通过，完整类型检查通过，最终只读复核未发现新增可复现阻断。直接父链歧义不猜接线，模糊别名保留合法消息，工具展开缓存有上限；这些不等于真实SDK、Mac/Windows安装或任意规模性能保证。

## 0.3.24归档：15/15通过

2026-12-28 在前后端源码统一冻结后，重新 `--build` 并运行真实 Electron。分页 **15/15**、导航 **14/14**、状态 **16/16**、历史保留 **6/6**、布局 **29/29**，各运行器退出码均为 0；所有套件的源码未变、生产 out 未变和临时配置清理完整性检查均为 true。该组共 80 个真实窗口场景，不包含后端磁盘和 worker 单测。

本版分页证据：`artifacts/2026-12-28T09-37-33-140Z/`；其余为各目录下 `2026-12-28T09-38-29-970Z`（导航）、`2026-12-28T09-39-05-089Z`（状态）、`2026-12-28T09-39-30-898Z`（历史）、`2026-12-28T09-39-39-218Z`（布局）。外层完整日志分别为 `/tmp/dc0324-postfix-history-pagination-ui.log`、`/tmp/dc0324-postfix-message-navigation-ui.log`、`/tmp/dc0324-postfix-task-state-ui.log`、`/tmp/dc0324-postfix-history-retention-ui.log`、`/tmp/dc0324-postfix-task-panel-layout.log`。

新增验收覆盖普通冷开与 A→B→A 默认到底、延迟图片解码持续跟随、用户仅上翻 30px 后图片和回复不抢位置、长代码及长修改前后原文逐字完整且不自动计算巨大 diff。全局搜索由真实 `Ctrl/Cmd+K` 键盘刺激打开，并按原跨页目标身份断言定位。旧上翻补页锚点、缓存、原文唯一性、IPC 请求数及 ≤3px 几何断言均保留；仅将切回恢复旧位置的产品策略更新为用户要求的默认到底。

前端修改期间的首次旧策略失败、与并行后端编辑冲突而被完整性闸门中止的各轮证据，均保留于 `outputs/renderer-policy-2026-12-28/` 和各自 artifacts，不计作本轮最终通过。策略差异及原断言说明见 `RENDERER_POLICY_2026-12-28.md`。

环境仍为 Linux arm64 的离线 Electron。它验证生产 renderer、CSS、store、preload 及可信原生输入，不证明 Mac/Windows 真机安装、真实 SDK 执行和任意规模磁盘性能。后端的真实磁盘分页、来源失效和 worker 证据另见 `tests/history-pagination/artifacts/backend-fast-path/`。

后端边界修复后，全部离线回归合计 **374/374**（含原连接 47 项，不重复计包装器）；完整类型检查通过。独立最终复核关闭派生缓存删除及 cwd 链接改向两项问题，另有 3 项交叉探针通过。最终汇总为 `/tmp/dc0324-packaging/regression-results-final.json`，复核记录为 `/tmp/dc0324-review-final/REPORT.md`。修复前失败及随后适配日志保留，不计作最终失败。

## 0.3.23 归档：13/13 通过

2026-12-28 对父代理固定后的最新源码完成一轮真实独立构建和 Electron UI 复验，实际 **13 项通过、0 项失败，运行器退出码 0**。构建与测试装载均成功，无需适配或第二轮。suite、native、fixture 未修改，原 13 项断言、原生输入、离线保护保持原样，没有设置伪 ready。

新报告目录：[`artifacts/2026-12-28T02-41-18-483Z/`](artifacts/2026-12-28T02-41-18-483Z/)。[新 summary.json](artifacts/2026-12-28T02-41-18-483Z/summary.json) 逐项记录真实结果；[build.log](artifacts/2026-12-28T02-41-18-483Z/build.log)、[electron.log](artifacts/2026-12-28T02-41-18-483Z/electron.log)、[状态快照](artifacts/2026-12-28T02-41-18-483Z/state-snapshots.json) 与 [逐项 IPC 审计](artifacts/2026-12-28T02-41-18-483Z/ipc-audit-by-test.json) 为原始证据。本轮保存 15 张真实 PNG，没有失败截图或失败 HTML。

实际命令为：

```bash
node tests/history-pagination-ui/run.mjs --check
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-pagination-ui/run.mjs --build
```

两条命令退出码均为 0。自检只校验脚本和 fixture；UI 结论来自上述真实 Electron 运行。完整外层日志为 [v0.3.23-real-run.log](outputs/v0.3.23-real-run.log)，包含 `REAL_UI_EXIT=0`。环境为 Linux arm64、Electron 45.5.0、Chromium 156.0.8078.109，根 package 与 lock 均为 0.3.23。

### 旧四项失败的真实复验

| 旧失败项 | 0.3.23 本轮实测 | 原断言与证据 |
| --- | --- | --- |
| native wheel 锚点曾漂移约 119px | 同一 `a-u-091` 的相对 top 为 68→68.3125px，差 **0.3125px**；追加后缓存 60 用户轮。 | 原偏移 ≤3px 断言通过。[锚点截图](artifacts/2026-12-28T02-41-18-483Z/02-native-wheel-older-anchor.png)，快照 `older-pending-anchor` / `older-loaded-anchor`。 |
| B 再 A 曾偏移 6px | 原生切换前后 A 的 scrollTop 均为 4685px，差 **0px**；缓存原文相同，无重复 A 初页请求。 | 原偏移 ≤3px、缓存和请求数断言均通过。[切回 A 截图](artifacts/2026-12-28T02-41-18-483Z/03-cached-a-reading-position.png)。 |
| 旧页失败后自动重发掩盖错误 | reject 后人工重试前仅一次 before 请求；仍为 30 用户轮，中文错误可见，重试按钮可用。原生点击后再次请求相同 before，恢复为 60 用户轮并清错。 | 原“禁止自动重复旧页”及原文完整唯一断言通过。[重试截图](artifacts/2026-12-28T02-41-18-483Z/07-older-retry.png)，快照 `older-rejected-before-manual-retry` / `older-retry-success`。 |
| 兼容 reload + 重复完整 live 曾重复 | 截断回退后 delta 仍为“前中后”；下一次完整回包并注入重复 live 后，“前中后”和“刷新实时完整内容。”在 store 和 DOM 中各一条，任务仍 running。 | 原完整文字与 DOM 唯一断言通过。[兼容刷新去重截图](artifacts/2026-12-28T02-41-18-483Z/12-legacy-refresh-live-dedup.png)，快照 `refresh-live-complete-dedup`。 |

### 13 项原场景结果

| # | 原场景 | 本轮结果 |
| --- | --- | --- |
| 1 | 120 轮首次近 30 轮，全历史轻量摘要；desk/terminal 初页 | 通过 |
| 2 | 原生上滚请求旧页，同一消息身份及偏移保持 | 通过 |
| 3 | 原生 B 再 A，缓存、位置与请求数保持 | 通过 |
| 4 | 原生我的消息 Home 与未加载第 5 轮 target 页定位 | 通过 |
| 5 | 原生全历史搜索第 6 轮，jump 先载目标页再定位 | 通过 |
| 6 | running 旧页挂起期间 delta 和完整 event 内容唯一 | 通过 |
| 7 | 旧页失败不自动重发，原文保留且原生重试恢复 | 通过 |
| 8 | A 分页迟到成功或失败不污染激活 B | 通过 |
| 9 | 长文本近页、长单轮完整性与累计窗口 DOM 上限 | 通过 |
| 10 | 分页 refresh / 兼容 reload 失败保留原文，原生重试 | 通过 |
| 11 | 兼容截断与部分恢复警告保留内存，原生重试清错 | 通过 |
| 12 | 兼容刷新前中后 delta 与重复完整事件去重 | 通过 |
| 13 | 冻结 preload、可信原生输入与离线安全审计 | 通过 |

### 本轮源码 fingerprint 与保护核验

先完整读取最新 `store.ts`、`TaskView.tsx`、`Timeline.tsx`、`MessageNavigator.tsx` 及 run/suite，再校验 shared 协议和受控 fixture。完整 src 文件哈希来自 [environment.json](artifacts/2026-12-28T02-41-18-483Z/environment.json) 的 `sourceSha256`，与 [运行前基线](outputs/v0.3.23-pre-run-baseline.json) 一致。

全 src 汇总 fingerprint：`c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`。计算方法为相对工程路径到 SHA-256 的映射按键排序，以无空格 JSON 编码后再取 SHA-256。

| 最新前端文件 | SHA-256 |
| --- | --- |
| `src/renderer/src/store.ts` | `3b8a925d731dec2fb7848cbb10836c90e70e756aac6fc24f327e26298264fe64` |
| `src/renderer/src/components/TaskView.tsx` | `c3031141055b396cda5a339a475d6dff1b2510c5f6f281ba1132765bd8acd4c2` |
| `src/renderer/src/components/Timeline.tsx` | `6e0afb512b2bb6b5016e444f0374de08c6c18add8e385b2837ae2b95a1f5993d` |
| `src/renderer/src/components/MessageNavigator.tsx` | `554879e70cad63c345d45f68b1343dc968b1726ce26ba4b48f78c9927c417e7b` |

shared 历史协议 SHA-256 为 `d95b7116989d9aa712c06087437574d018a2dba1013c02f5008a4b2a0add58f4`，字段与旧版一致。此次没有修改生产期望、fixture 协议或 `ADAPTER_STATUS`。

[integrity.json](artifacts/2026-12-28T02-41-18-483Z/integrity.json) 的生产 out 未变、运行期间 src 未变、临时 HOME/profile 已清理三项均为 true。[额外保护核验](artifacts/2026-12-28T02-41-18-483Z/protected-integrity.json) 确认 package/lock、suite/native/fixture 均未变。旧 artifact 共 130 个文件逐一保留且哈希一致；核验时其他 tests 的受保护文件也无变化。本代理所有写入均在独占测试目录，无 src、其他 tests、版本、生产 out、提交、发布或模型 API 操作。

### 原生输入、离线审计与 DOM

[native-input.json](artifacts/2026-12-28T02-41-18-483Z/native-input.json) 记录 88 项可信输入：原生 wheel 55 次、click 29 次、keydown 3 次、input 1 次。全部 `isTrusted=true`，点击和滚轮全部命中目标。preload API 冻结断言通过；[renderer-errors.json](artifacts/2026-12-28T02-41-18-483Z/renderer-errors.json) 为空，[module-audit.json](artifacts/2026-12-28T02-41-18-483Z/module-audit.json) 的生产 main/SDK 模块为空，[events.jsonl](artifacts/2026-12-28T02-41-18-483Z/events.jsonl) 中禁止操作尝试为零。日志中的受控 history reject 是原场景故障注入。

[DOM 指标](artifacts/2026-12-28T02-41-18-483Z/dom-metrics.json)：长文本近页已加载/挂载 30 用户轮，顶层节点 60、后代元素 515。真实分页 action/IPC 累计到 120 轮时只挂载 60 用户轮，顶层节点 120、后代元素 1025，目录 DOM 为 64 行。长单轮用户 30008 字符、助手 108008 字符均逐字完整，scrollHeight 为 90818px；进程内存数据为 null。

验收范围为本 Linux 离线 Electron 的生产 renderer/CSS/store/preload。真实磁盘后端、SDK/CLI、模型供应商、重启恢复及用户 Mac 性能不在本次运行范围；也没有运行旧 history UI 六项套件。

## 旧版 0.3.22 归档：以下保留原始失败记录

以下“最后一轮”“未修复”均指旧版四轮中的最后一轮，报告为 `artifacts/2026-12-28T02-21-18-364Z/`，实际 9/13 通过。原失败证据和原结论保留，最新 0.3.23 结论见上文。

## 结论

2026-12-28 已完成最终源码复核、测试适配和 **四轮真实独立构建 + Electron UI 运行**。最后一轮实际为 **9/13 通过、4/13 失败，运行器退出码 1**。不能宣称分页 UI 全部通过；四项未修复症状已经保留断言、截图、HTML、状态快照和 IPC 证据，交父代理处理。本代理不修改生产源码。

最后一轮报告目录：[`artifacts/2026-12-28T02-21-18-364Z/`](artifacts/2026-12-28T02-21-18-364Z/)。核心证据为 [summary.json](artifacts/2026-12-28T02-21-18-364Z/summary.json)、[state-snapshots.json](artifacts/2026-12-28T02-21-18-364Z/state-snapshots.json)、[ipc-audit-by-test.json](artifacts/2026-12-28T02-21-18-364Z/ipc-audit-by-test.json)、[native-input.json](artifacts/2026-12-28T02-21-18-364Z/native-input.json) 与 [electron.log](artifacts/2026-12-28T02-21-18-364Z/electron.log)。本轮有 15 张真实 PNG 和 4 份失败 HTML。

## 实际执行与保护范围

在 `/home/ubuntu/deskcode-history-audit` 实际执行：

```bash
node tests/history-pagination-ui/run.mjs --check
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a \
  node tests/history-pagination-ui/run.mjs --build
```

最终自检退出码 0；[自检日志](outputs/final-adapter-check.log) 校验真实 shared 协议、分页夹具及脚本语法，不把自检当作 UI 通过。最终独立构建成功，生产 renderer/CSS/preload 被真实编译到本目录 `.build/`；[build.log](artifacts/2026-12-28T02-21-18-364Z/build.log) 保留完整构建证据。

复核和最后一次重新读取的 `src/shared/history.ts` SHA-256 均为：

`d95b7116989d9aa712c06087437574d018a2dba1013c02f5008a4b2a0add58f4`

[protocol.json](artifacts/2026-12-28T02-21-18-364Z/protocol.json) 保存 AST 字段。生产 `HistoryPage` 含 messages/before/hasMore/revision/users/warnings/start/end/total/targetFound，导航 images/files 是数量式摘要。普通分页使用真实 `loadHistoryPage`、`retryHistory`；`reloadHistory` 仍使用兼容 `tasks:history`，测试已分开处理。

版本读取为 **0.3.22**，未改版本。环境为 **Linux arm64、Electron 45.5.0、Chromium 156.0.8078.109**，显式关闭 Linux Chromium sandbox。[environment.json](artifacts/2026-12-28T02-21-18-364Z/environment.json) 记录源指纹和隔离设置；[integrity.json](artifacts/2026-12-28T02-21-18-364Z/integrity.json) 的 `productionOutUnchanged`、`sourceUnchangedDuringRun`、`temporaryProfileRemoved` 全为 true。

从最终源码复核基线到本轮结束，src、生产 out、package 和锁文件也均未变，见 [final-protected-integrity.json](outputs/final-protected-integrity.json)。共享工程中其他执行者同时适配原测试/独立测试产物，文件差异列在该 JSON；本代理没有编辑、运行、删除或恢复那些原测试。全部本代理写入均在 `tests/history-pagination-ui/`，无提交、推送、发布、软件安装、官方模型 API、真实生产 main/SDK/CLI 或外网调用。

## 13 项最后一轮结果

| # | 场景 | 实际结果与证据 |
| --- | --- | --- |
| 1 | 首次近页与全历史轻量目录 | **通过**。desk/terminal 初页均只有一次 historyPage、30 用户轮、不走全快照；A 全历史摘要 120 个、目录 DOM ≤64、早期消息未挂载。[初页截图](artifacts/2026-12-28T02-21-18-364Z/01-initial-near-page.png)。 |
| 2 | 原生上翻并追加旧页保持锚点 | **失败**。同一 a-u-091 的相对 top 由 68px 变为 -51.6875px，偏移 -119.6875px，超出未放宽的 3px 阈值。[失败截图](artifacts/2026-12-28T02-21-18-364Z/failure-2.png)。 |
| 3 | 原生 B 再 A 缓存与位置 | **失败**。A 已加载原文缓存及请求数断言通过，但 scrollTop 4787→4793，偏移 6px，超出 3px 阈值。[失败截图](artifacts/2026-12-28T02-21-18-364Z/failure-3.png)。 |
| 4 | 我的消息未载目标精准加载 | **通过**。原生目录 Home 后点击 a-u-005，真实 target 页请求命中该身份，并进入可见区、按身份对齐顶部。[目标截图](artifacts/2026-12-28T02-21-18-364Z/04-native-navigator-target-page.png)。 |
| 5 | 全历史搜索未载目标 | **通过**。原生输入 a-needle-006，原生选择真实 SearchPalette，jumpTo 先请求 a-u-006 所在页，再显示目标。[搜索截图](artifacts/2026-12-28T02-21-18-364Z/05-search-jump-old-page.png)。 |
| 6 | 旧页加载中 delta 与完整事件去重 | **通过**。分页前中后增量连续，完整 task:event 与旧页合并后内容唯一，旧原文保留且运行态不变。[实时分页截图](artifacts/2026-12-28T02-21-18-364Z/06-older-live-delta.png)。 |
| 7 | 旧页失败保留与人工重试 | **失败**。首次 reject 后，尚未人工点击就再次请求同一 before；旧页 IPC 计数 2≠1，随后自动成功清除错误。旧页人工重试后续断言未执行，不能宣称通过。[失败截图](artifacts/2026-12-28T02-21-18-364Z/failure-7.png)。 |
| 8 | A/B 迟到隔离 | **通过**。A 迟到成功/失败分别执行，不污染 B timeline、DOM、错误或 loading，A 后台 event 不串 B。[隔离截图](artifacts/2026-12-28T02-21-18-364Z/08-late-a-isolated-b.png)。 |
| 9 | 长文本近页、累计 DOM 与长单轮 | **通过**。近页原文完整；真实生产 API/IPC 累计四页到 120 轮，挂载 60 轮、目录 64 行；长单轮逐字比较通过。详见下表及 [DOM 指标](artifacts/2026-12-28T02-21-18-364Z/dom-metrics.json)。 |
| 10 | 分页及兼容刷新 reject 与原生重试 | **通过**。loading/reject 保留旧原文、不出现空态；原生重试使用真实分页 refresh，恢复早期内容并清错。[分页刷新重试](artifacts/2026-12-28T02-21-18-364Z/10-page-refresh-retry.png)、[兼容失败后重试](artifacts/2026-12-28T02-21-18-364Z/10-legacy-failure-page-retry.png)。 |
| 11 | 兼容截断与部分恢复警告 | **通过**。截断兼容回包和中文 warning 不吞原文，warn 与可用重试显示；原生重试转分页 refresh 并清错。[警告重试截图](artifacts/2026-12-28T02-21-18-364Z/11-legacy-warning-page-retry.png)。 |
| 12 | 兼容刷新流式回归与完整事件去重 | **失败**。前中后 delta 连续且流式文字唯一，但“刷新实时完整内容。”有两个 final 条目，id 都为 refresh-live:0、msgId 都为 msg-refresh-live，DOM 也真实重复。[失败截图](artifacts/2026-12-28T02-21-18-364Z/failure-12.png)。 |
| 13 | 离线安全与可信输入 | **通过**。87 项记录输入，包括 55 次原生 wheel，isTrusted 全 true，点击/滚轮命中目标；renderer errors、禁止操作尝试及生产 main/SDK 模块均为零。 |

## 四项未修复症状与父代理复核点

**上翻锚点漂移。** 原生 wheel 在旧页 gate 挂起时已经稳定到 scrollTop=0，释放前读取 a-u-091 的真实几何位置，释放后同一消息仍在 DOM，但相对 top 偏移 119.6875px。四轮都未通过原 3px 断言。可复核 TaskView 的 `loadOlder`/pendingAnchor（当前约 152–169 行）、阈值 onScroll（约 374–380 行）和 restoreAnchor 布局效应（约 218–226 行）：请求在滚轮动画跨过阈值时建立的锚点，可能早于动画最终阅读位置。这是根因候选，不是未经验证的定论。

**B 再 A 位置偏移。** 最后两轮均观察到 6px 差，缓存内容和请求数先通过，失败只在位置阈值。复核 TaskView readingPositions、readingAnchor/restoreAnchor 的坐标基准及切换后的布局恢复。没有把阈值从 3px 放宽到 6px，也没有只比较“仍在附近”。

**旧页失败后自动再请求覆盖错误。** 在稳定滚轮到顶后 reject，IPC 审计记录第二次相同 before，没有 native retry 点击。`older-rejected-before-manual-retry` 快照中 alert 已为 null、store 已是 60 用户轮。TaskView 顶部自动加载逻辑没有明显 historyIssue 阻止条件，恢复锚点引发的 scroll 可能触发重读；请父代理检查并修复。最后一轮新增“不自动重复旧页”的更严格断言，原文保留、中文错误、原生重试及清错断言没有删除；它们因前置失败而未完成。

**兼容刷新中完整消息重复。** 本场景从真实分页初页开始，再经真实 reloadHistory 的截断回退，保留正在流式 builder；下一次完整兼容回包包含完整流消息及 live 消息，同时注入重复完整 live event。最终两个 final 条目具有相同 id、msgId、正文。可复核 store 的 task:event 入口（约 507 行）、reloadHistory 清除 pageEventKeys（约 824–829 行）、回退时保留 current builder（约 874–883 行）与已有 final 消息去重。此结论只说明新增混合路径可复现，不能据此声称旧六项套件已经执行或全部失败，也不能不经基线验证就认定一定是本次新增回归。

所有生产问题只报告，本代理未改 src。父修复后必须重新读取源码并 `--build`，不能复用现有产物；运行器会检查源指纹，并在运行中每秒发现源码变化时停止。

## 真实 DOM 与长单轮观测

| 夹具/刺激 | 已加载用户轮 | 挂载用户轮 | Timeline 顶层消息节点 | scroller 后代元素 | 其他实际观测 |
| --- | ---: | ---: | ---: | ---: | --- |
| 120 轮长原文首次近页 | 30 | 30 | 60 | 515 | 包含测试开销的首次准备观测 1223ms；非性能基准。 |
| 120 轮全部缓存（真实 store 分页 API + preload/IPC） | 120 | 60 | 120 | 1025 | 四次 historyPage IPC；目录 DOM 64 行。 |
| 一轮长原文 | 1 | 1 | 2 | 20 | 用户 30008 字符、助手 108008 字符；逐字比较完整且唯一，scrollHeight 90818px。 |

累计 DOM 是真实生产 action 驱动的规模测量，不是模拟 setState，也不冒充原生滚轮验收。长单轮说明“最多 60 轮”不限制单轮字节数或高度。[累计窗口截图](artifacts/2026-12-28T02-21-18-364Z/09-cumulative-60-turn-window.png) 与 [长单轮截图](artifacts/2026-12-28T02-21-18-364Z/09-single-long-turn.png) 均来自 Electron 实际 capturePage。

没有取得进程内存数据（null），不编造内存结论。这些数据只适用于当前 Linux 离线夹具，不代表用户 Mac 性能、真实磁盘扫描性能、真实 SDK、重启恢复、网络供应商或 macOS/Windows 端到端验收。

## 迭代记录与证据保留

| 轮次 | 新报告目录 | 实际通过/失败 | 说明 |
| --- | --- | --- | --- |
| 1 | `artifacts/2026-12-28T02-15-40-521Z/` | 9/4 | 原生滚轮 helper 尚只等首次移动；累计页按钮受布局变化影响；xvfb 清理额外报错，外层退出 5，但 UI summary 为 9/4。 |
| 2 | `artifacts/2026-12-28T02-17-39-626Z/` | 8/5 | wheel 等待真实位置稳定 200ms，点击先等布局稳定；旧页失败后自动重读暴露，累计按钮移出视口。 |
| 3 | `artifacts/2026-12-28T02-19-30-972Z/` | 8/5 | 長单轮实际通过并留证；累计跨窗口 scrollTop 改变导致 wheel 方向 helper 超时。 |
| 4（最终） | `artifacts/2026-12-28T02-21-18-364Z/` | **9/4** | 累计 DOM 改用真实分页 action/IPC，所有 DOM 和原文断言保留并通过；四项生产失败未改动。 |

前代理纯骨架自检日志仍为 `outputs/skeleton-check-20261228/check.log`，不把它作为 UI 成功证据。最终 suite 的协议/选择器/状态/刷新通道/原生时序是真实适配，不是只改 pending 字符串。

离线故障是显式注入，因此 Electron 的“handler 抛错”日志是预期 fixture reject；安全通过不代表业务场景通过。最后一轮 [renderer-errors.json](artifacts/2026-12-28T02-21-18-364Z/renderer-errors.json) 为空，[module-audit.json](artifacts/2026-12-28T02-21-18-364Z/module-audit.json) 无生产 main/SDK，[events.jsonl](artifacts/2026-12-28T02-21-18-364Z/events.jsonl) 无 forbidden-operation。没有删除早期失败报告，没有以最终部分通过掩盖四项未修复失败。
