# 消息导航验收结果

## 2026-12-28 10:41–10:43（UTC+08:00）：0.3.23 异步回执修复最终复验

本轮实际执行 `DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs --build`；运行前显式导出本运行器读取的 `DC_MESSAGE_NAV_NO_SANDBOX=1`。新 [summary.json](artifacts/2026-12-28T02-41-58-164Z/summary.json) 为 **14/14 通过、0 失败，实际退出码 0**。根 package、lock 和本套运行时版本均为 **0.3.23**；Linux arm64、Node 22.23.4、Electron 45.5.0 / Chromium 156.0.8078.109。此次四套最多两套同时运行，各只执行一轮，没有盲目重跑。

已经核对最新异步 NavigationReceipt pin、单一 flash、fadeUp 6px 布局坐标及工具快照实现。本轮无需 fixture 适配，`run.mjs`、`suite.cjs`、fixture 和其他测试实现逐文件 SHA-256 全部未改。原 14 项严格断言原样执行：正常非钳制定位仍要求视口顶端 24px 对齐误差不超过 3px、唯一 flash、currentIds 精确为点击 ID、单一 active 刻度；61/70/72 条全目录计数及流式位置/高度、任务隔离和离线安全均未削弱。

新 [navigation-snapshots.json](artifacts/2026-12-28T02-41-58-164Z/navigation-snapshots.json) 对旧四项失败给出真实证据：

| 场景 | 本轮 currentIds | scrollTop / 距底 | 目标顶部 | 结果 |
| --- | --- | --- | ---: | --- |
| 特殊 ID `nav:special[42]:"id"` | 同点击 ID | 12405 / 0 | 326.609375px | 唯一 flash 与 active 刻度，非末条 pin 保留 |
| 混合附件 `nav:mixed-only` | 同点击 ID | 12405 / 0 | 162.765625px | 唯一 flash 与 active 刻度，非末条 pin 保留 |
| 钳制阅读 `clamp:reading`，6 次真实增量后 | `clamp:reading` | 11425 / 916 | 484.59375px | 内容高度从 12019 增至 12935px，位置未动，回底按钮保留 |
| 钳制阅读后原生点击回底并继续 5 次增量 | `clamp:last` | 12957 / 0 | — | 内容高度 13551px，持续跟随，回底按钮消失 |

钳制阅读后的可信原生滚轮实际使 scrollTop 从 11425 降至 10975，currentIds 更新为 `history-user-65`，证明仅真实滚动才解除点击 pin；回底后 `followSendSeq` 仍为 0，不依赖伪造发送。两项钳制用例的后续增量、回底与跟随断言此次全部执行，不只通过前置定位。

84 个原生输入全部可信（63 click、19 keydown、2 wheel）；禁止操作 0、renderer 异常 0，审计无发送/中断/审批 IPC。新 [integrity.json](artifacts/2026-12-28T02-41-58-164Z/integrity.json) 四项均 true：src、生产 out、运行期间继承的 task-state-ui 文件不变，临时 profile 删除成功。四套 88 个源码文件指纹一致；`sourceSha256` 按路径排序并紧凑 JSON 序列化后 SHA-256 fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`，见 [environment.json](artifacts/2026-12-28T02-41-58-164Z/environment.json) 与 [final-audit.json](artifacts/2026-12-28T02-41-58-164Z/final-audit.json)。日志 `/tmp/dc0323-old-ui-final-message-navigation-ui.log`。

**旧最终 10/14 失败目录 `artifacts/2026-12-28T02-22-42-021Z/` 全部文件保持原 SHA-256，没有覆盖或删除**；其 summary SHA-256 仍为 `12260027e3b44c756c4769e05a63bb1d6691d4e72870fa9e371edc943565943d`，旧 [summary.json](artifacts/2026-12-28T02-22-42-021Z/summary.json) 继续记录 10 过、4 失败、原 14 项。这里只增加当前稳定源码的新证据，旧失败不改写为通过。

本轮只修改四套 README/RESULTS 和新测试产物；未改 src、新分页 UI 套件、版本或生产 out，未安装、提交、发布或调用模型 API。测试显式关闭 Linux Chromium 沙箱；不外推原生 Mac/Windows、供应商、SDK、磁盘重启或 main 异步退出 flush 专项。以下为修复前与更早的历史记录。

## 2026-12-28：historyPage 适配，最终仍有真实失败

三轮均实际执行全部原 14 项，独立 --build，未复用旧 summary。命令为 `DC_STATE_UI_NO_SANDBOX=1 DC_MESSAGE_NAV_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs --build`。Electron 45.5.0 / Chromium 156.0.8078.109，Linux 宿主；根 package.json 仍为 0.3.22，未修改版本文件。

| 轮次 | 本目录 artifacts | 通过 | 失败 | 原因 |
| --- | --- | ---: | ---: | --- |
| 首轮 | 2026-12-28T02-18-59-564Z | 8 | 6 | 旧 flash 未即时清除；70/72 条目录已窗口化为 64 个 DOM 条目；末尾 spacer 使旧 last-child 探针失效 |
| 第二轮 | 2026-12-28T02-21-21-103Z | 10 | 4 | 修正全目录计数和 spacer，严格异步身份仍失败；两项钳制目标尚未在目录窗口挂载 |
| 最终轮 | 2026-12-28T02-22-42-021Z | 10 | 4 | 真实键盘挂载目标后，特殊 ID、混合附件及两项钳制目标仍被错误标为最后用户消息 |

最终 [summary.json](artifacts/2026-12-28T02-22-42-021Z/summary.json) 为 **10 过 4 失败，退出码 1**。失败原件、HTML、截图和三轮日志全部保留；没有将失败改写为通过。四项均在严格等待精确点击 ID、唯一 flash/active 刻度和真实可见位置的条件时超时，其后续流式增量/回底断言未执行，不计通过。

最终 [navigation-snapshots.json](artifacts/2026-12-28T02-22-42-021Z/navigation-snapshots.json) 的首个真实 flash 记录：

| 点击 ID | 实际 currentIds | scrollTop / 距底 | 目标顶部 |
| --- | --- | --- | ---: |
| nav:special[42]:"id" | nav:multiline | 12405 / 0 | 326.609375 |
| nav:mixed-only | nav:multiline | 12405 / 0 | 162.765625 |
| clamp:reading（两项独立用例） | clamp:last | 11425 / 0 | 484.59375 |

目标真实可见且 flash 命中正确节点，但 aria-current 错误。只读定位：TaskView 新 navigateMessage 经异步 jumpTo 才滚动，MessageNavigator 点击回调却记录跳转前 scrollTop；跳转产生的真实 scroll 使 selected pin 被解除，底部逻辑选中末条。TaskView 的各节点 flash 也只由独立 2 秒定时器清理，连续跳转可同时残留旧 flash。这些已报告主代理，未自行修 src。原严格消息身份、原文唯一性、安全断言和 14 项计数未放宽。

普通长历史回溯流式用例、61 条混合目录、重复正文前两条的 ID 定位、键盘、悬停、任务隔离、实时用户索引、响应布局及离线安全通过。零禁止操作、零发送/中断/审批 IPC、renderer 异常为空。[integrity.json](artifacts/2026-12-28T02-22-42-021Z/integrity.json) 四项均 true，三轮 src 与生产 out 均未变化；未运行模型/CLI/外部 API，未提交或发布。以下为 2026-12-22 旧记录，完整保留，不代表本轮通过。

2026-12-22 在 Linux Electron 45.5.0 / Chromium 156.0.8078.109 上执行。主线程固定产品源码后，仅在 `tests/message-navigation-ui` 内补测并独立构建，使用真实 renderer、CSS、preload 和 Zustand store。

**最终结果：应用 0.3.21，14 项通过、0 项失败，进程退出码 0。** 原来两项底部钳制失败的严格断言未放宽；特殊字符 ID 和混合附件目标的 `aria-current` 现在都与点击目标一致。新增底部钳制后的真实流式阅读、真实滚动解除 pin、原生回底后继续跟随均通过。

最终报告：[summary.json](artifacts/2026-12-22T04-05-51-633Z/summary.json)。运行器和 suite 的 `node --check` 均通过，随后实际执行：

```bash
cd /home/ubuntu/deskcode-classic
DC_MESSAGE_NAV_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs --build
```

## 执行记录：旧失败完整保留

| 轮次 | 报告目录（本目录 artifacts 下） | 应用版本 | 通过 | 失败 | 真实结果 |
| --- | --- | --- | --- | --- | --- |
| 首轮 | `2026-12-22T03-57-54-286Z` | 0.3.20 | 9 | 3 | 两项底部当前项不一致；键盘测试遍历上限不足 |
| 第二轮 | `2026-12-22T03-59-26-419Z` | 0.3.21 | 8 | 4 | 修正 Tab 起点；Electron 原生方向键名需使用 Down/Up；原生输入数量检查随键盘中断连带失败 |
| 第三轮，修复前 | `2026-12-22T04-00-19-258Z` | 0.3.21 | 10 | 2 | 仅修正本目录键名映射；保留特殊 ID、混合附件的底部当前项失败 |
| 第四轮，修复后首次补测 | `2026-12-22T04-04-13-980Z` | 0.3.21 | 13 | 1 | 原两项严格断言通过；钳制阅读增量通过；回底新增测试因前置增量高度不足而停在夹具前提断言 |
| 第五轮，最终 | `2026-12-22T04-05-51-633Z` | 0.3.21 | 14 | 0 | 独立重新构建；前置流量增为 5 次，保持原几何及行为断言，全部通过 |

版本取自各轮启动时的 `package.json`；本次两轮都实际运行 0.3.21，未修改版本文件。前三轮 `summary.json` 的 SHA-256 与本次补测前一致，未覆盖、删除或改写旧报告。第四、第五轮报告也分别保留。

第四轮的唯一失败是新增测试要求回底前距底部大于 500px，但 3 次实际增量只产生 455px 距离。该轮的 3 次阅读位置、当前项及回底按钮断言都已通过，但尚未执行回底及后续跟随断言，故不计该用例通过。随后只把回底前增量从 3 次增加到 5 次，未降低 500px、后续增长 600px 或位置误差上限等断言。失败原件：[summary.json](artifacts/2026-12-22T04-04-13-980Z/summary.json)、[failure-11.png](artifacts/2026-12-22T04-04-13-980Z/failure-11.png)、[failure-11.html](artifacts/2026-12-22T04-04-13-980Z/failure-11.html)。

## 原两项失败：同一底部几何下严格断言已通过

1280×800、61 条顶层 user 的混合历史，最终与修复前一样被浏览器钳制在 `scrollTop = 12575`，距底部为 0px。对话视口顶部为 76px。

| 点击目标 | 修复前当前项 | 最终当前项 | 最终目标顶部 |
| --- | --- | --- | --- |
| `nav:special[42]:"id"` | `nav:multiline` | `nav:special[42]:"id"` | 326.640625px |
| `nav:mixed-only` | `nav:multiline` | `nav:mixed-only` | 162.796875px |

原有 `jumped(id)` 仍要求唯一 flash、`currentIds` 精确等于 `[id]`、仅一个 active 刻度、目标真实可见；未改成接受最后一条。重复正文的独立 ID、特殊字符安全定位、旧 flash 定时清理以及纯图片/纯文件/混合附件定位均完整执行通过。

修复前 10 过 2 失败的原始证据：[summary.json](artifacts/2026-12-22T04-00-19-258Z/summary.json)、[特殊 ID 失败截图](artifacts/2026-12-22T04-00-19-258Z/failure-4.png)、[混合附件失败截图](artifacts/2026-12-22T04-00-19-258Z/failure-5.png)。最终同类几何与当前项见 [navigation-snapshots.json](artifacts/2026-12-22T04-05-51-633Z/navigation-snapshots.json)。

## 新增回归：底部钳制后真实流式增量不抢滚动

夹具包含 70 对真实 IPC 历史，以及末尾两条 `clamp:reading`、`clamp:last` user，全部经产品历史重放进入真实 TimelineBuilder。测试先原生点击 `history-user-8` 离开底部，再原生点击倒数第二条 `clamp:reading`，确保发生了真正的 scrollTop 变化和 near-bottom scroll 事件，而非仅在原底部点一下。

导航后 `scrollTop = 11425`、内容高度 12019px、视口高度 594px、距底部 0px；选中消息顶部 484.59375px，无法对齐视口顶部加 24px，确认是实际钳制场景。此时当前项为 `clamp:reading`，不是最后 user，且回底按钮仍显示。

随后从受控 Electron main 连续发送 6 次真实 `task:event` / `stream_event` / `content_block_delta` / `text_delta`，经产品 preload → builder → store → renderer。每次都核对 store 的累计标记和真实 `.msg-ai[data-tid]` 的文本，并检查：

- `scrollTop` 保持 11425；选中消息顶部保持 484.59375px。
- `currentIds` 始终为 `clamp:reading`，仅一个 active 刻度，72 条 user 导航不变。
- 内容高度最终增至 12935px，距底部增长到 916px；回底按钮持续显示。
- `followSendSeq` 保持 0，没有依赖伪造发送触发。

最后发送可信原生滚轮，实际将 scrollTop 从 11425 移到 10975；当前项随真实视口变为 `history-user-65`，证明点击 pin 不会阻止后续真实滚动更新。

截图：[增量不抢阅读位置](artifacts/2026-12-22T04-05-51-633Z/bottom-clamp-stream-preserves-selection.png)、[原生滚动解除 pin](artifacts/2026-12-22T04-05-51-633Z/bottom-clamp-native-scroll-clears-pin.png)。

## 新增回归：点击回底后继续流式增长，持续恢复跟随

独立重置相同钳制夹具。前 5 次真实 text_delta 后，scrollTop 仍为 11425、当前项仍为 `clamp:reading`、距底部为 762px。然后用原 native helper 点击真实 `.task-view .jump`：

| 阶段 | scrollTop | 内容高度 | 距底部 | 当前项 | 回底按钮 |
| --- | --- | --- | --- | --- | --- |
| 显式回底前 | 11425 | 12781 | 762 | `clamp:reading` | 显示 |
| 点击回底后 | 12187 | 12781 | 0 | `clamp:last` | 隐藏 |
| 回底后第 1 次增量 | 12341 | 12935 | 0 | `clamp:last` | 隐藏 |
| 回底后第 2 次增量 | 12495 | 13089 | 0 | `clamp:last` | 隐藏 |
| 回底后第 3 次增量 | 12649 | 13243 | 0 | `clamp:last` | 隐藏 |
| 回底后第 4 次增量 | 12803 | 13397 | 0 | `clamp:last` | 隐藏 |
| 回底后第 5 次增量 | 12957 | 13551 | 0 | `clamp:last` | 隐藏 |

恢复跟随的证据不只是“点击瞬间到底”：同一个流式消息继续收到 5 次真实增量，每次 renderer 内容增长后都保持贴底，scrollTop 自动增加；先前点击 pin 不再保留，`followSendSeq` 全程仍为 0。

截图：[钳制阅读后的回底按钮](artifacts/2026-12-22T04-05-51-633Z/bottom-clamp-before-follow-button.png)、[回底后继续流式跟随](artifacts/2026-12-22T04-05-51-633Z/bottom-clamp-follow-restored-streaming.png)。

## 其余通过范围与隔离

空任务和仅助手消息无导航；混合内容只索引顶层 user；真实悬停、点击、移出及外部关闭；长目录原生滚轮独立滚动；键盘反向 Tab、方向键、Home、End、Enter、Escape 及折叠焦点；切换任务隔离；当前任务 user 增量与同 ID 摘要更新；原有 70 对历史上的真实流式回溯不抢滚动；宽窄窗及文件面板布局全部通过。

最终记录 82 个可信原生输入。禁止操作记录为 0，renderer 错误列表为空，审计中没有 `tasks:send`、`tasks:interrupt` 或 `perm:respond` 调用。新增导航、滚轮及回底交互未直接调用组件内部方法，也未直接赋值对话 scrollTop；普通混合历史只使用授权的 store 数据注入，新增流式历史及增量均走真实产品数据路径。

第四、第五轮 [integrity.json](artifacts/2026-12-22T04-05-51-633Z/integrity.json) 的四项都为 true：生产 `out/` 不变、运行期间 `src/` 不变、原 `tests/task-state-ui` 文件不变、运行器原有临时 profile 生命周期正常结束。`git diff --stat -- tests/task-state-ui` 为空。本次仅编辑本目录的 `suite.cjs`、`README.md`、`RESULTS.md`，构建和报告也仅写本目录；未修改产品源码、生产 out、其他测试、package 文件，未提交、发布或清理既有报告。

最终原件：[environment.json](artifacts/2026-12-22T04-05-51-633Z/environment.json)、[build.log](artifacts/2026-12-22T04-05-51-633Z/build.log)、[ipc-audit-by-test.json](artifacts/2026-12-22T04-05-51-633Z/ipc-audit-by-test.json)、[native-input.json](artifacts/2026-12-22T04-05-51-633Z/native-input.json)、[renderer-errors.json](artifacts/2026-12-22T04-05-51-633Z/renderer-errors.json)。

其他真实截图：[宽窗展开](artifacts/2026-12-22T04-05-51-633Z/users-only-expanded.png)、[默认窄条](artifacts/2026-12-22T04-05-51-633Z/wide-collapsed.png)、[特殊 ID 精确定位](artifacts/2026-12-22T04-05-51-633Z/duplicate-id-exact-target.png)、[附件摘要](artifacts/2026-12-22T04-05-51-633Z/attachments-only-summaries.png)、[980px 窄窗](artifacts/2026-12-22T04-05-51-633Z/layout-980-chat.png)、[980px 文件面板](artifacts/2026-12-22T04-05-51-633Z/layout-980-files.png)、[键盘跳转](artifacts/2026-12-22T04-05-51-633Z/keyboard-target-highlight.png)、[原有历史流式阅读](artifacts/2026-12-22T04-05-51-633Z/stream-preserves-reading-position.png)。所有截图均由真实 renderer 捕获，未经生成或标注。

## 验收边界

未访问网络、真实模型、生产 main、engine、SDK 或 CLI。模型列表是静态 IPC 夹具；Electron 自定义 main 对外部进程、网络、shell、未知 IPC 采用 fail-closed。真实供应商调用、后端持久化、重启恢复以及原生 Windows/macOS 窗口不在本次验收范围。
