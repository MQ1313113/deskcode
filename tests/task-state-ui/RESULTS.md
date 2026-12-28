# 任务状态 UI：2026-12-28 复验结果

## 2026-12-28 10:41–10:43（UTC+08:00）：0.3.23 稳定源码最终复验

本轮实际执行 `DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/task-state-ui/run.mjs --build`，独立重新构建并运行真实 Electron。新 [summary.json](artifacts/2026-12-28T02-41-32-656Z/summary.json) 为 **16/16 通过、0 失败，实际退出码 0**。根 package、lock 和本套运行时版本均为 **0.3.23**；Linux arm64、Node 22.23.4、Electron 45.5.0 / Chromium 156.0.8078.109，显式关闭 Linux Chromium 测试沙箱。

本轮四套最多两套同时运行，只各执行一轮；`run.mjs`、`suite.cjs`、fixture 和其余测试实现均未修改，无需再次装载适配。初始 historyPage 使用现有单页 fixture；长历史仍明确走生产 reloadHistory，并保留全部 140 个真实 DOM 节点、滚动高度超过视口 1000px、可信上翻、成功回执后距底不超过 3px 等检查，不以单页冒充全量。原 16 项迟到 send/list、状态及 pendingCount、连续草稿、审批与停止、交付身份、空交付清单和离线安全全部执行，未降低计数或伪造 ready。

本轮 70 个原生输入全部可信（36 click、24 keydown、9 input、1 wheel）；禁止操作 0，renderer 异常 0。发送与审批只是明确 mock IPC，不是模型/SDK 执行。新 [integrity.json](artifacts/2026-12-28T02-41-32-656Z/integrity.json) 三项均 true：src 和生产 out 未变、临时 profile 已删除。

四套源码指纹一致，88 个文件的 `sourceSha256` 对象按路径排序并紧凑 JSON 序列化后取 SHA-256，fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`。原始逐文件证据见 [environment.json](artifacts/2026-12-28T02-41-32-656Z/environment.json)，补充审计见 [final-audit.json](artifacts/2026-12-28T02-41-32-656Z/final-audit.json)，日志 `/tmp/dc0323-old-ui-final-task-state-ui.log`。消息导航运行期间本套继承文件也保持不变，完成后才更新说明。

仅更新四套 README/RESULTS 和新测试产物，未改 src、新分页 UI 套件、package/lock、生产 out，未安装、提交、发布或调用模型 API。旧导航 10/14 失败目录完整保留。此结果不覆盖原生 Mac/Windows、后端持久化、SDK 或专门 main 异步 flush 测试。以下为此前版本的历史结果，保留追溯。

针对新增 historyPage 的源码进行独立构建，实际执行：

```bash
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/task-state-ui/run.mjs --build
```

[本轮 summary.json](artifacts/2026-12-28T02-18-57-601Z/summary.json)：**16 项通过、0 项失败，退出码 0**。Linux Electron 45.5.0 / Chromium 156.0.8078.109。版本从根 package.json 动态读取，仍为 0.3.22；没有改版本文件。本任务适配的是新增 historyPage 的 0.3.23 源码工作。

旧夹具增加真实单页协议；首次 openTask 走 tasks:historyPage，等待真实 historyPaging.ready/loading。长历史回底测试在初始分页完成后明确调用生产 reloadHistory，保持原全部 140 个 DOM 节点、至少 1000px 滚动高度、可信原生上翻、发送成功后距底不超过 3px 等断言。不把分页返回误当作完整历史，不减少原 16 项。

迟到 send/list、任务状态与 pendingCount、侧栏/顶部状态、连续草稿与发送、原生停止和审批、明确交付文件身份、空交付清单、可信输入及零禁止操作断言全部执行通过。静态 models:list 仅是离线 UI 标签，无真实模型、SDK、CLI 或外部 API 调用。

[本轮 integrity.json](artifacts/2026-12-28T02-18-57-601Z/integrity.json) 的三项均 true：生产 out 未变、运行期间 src 未变、临时 profile 已删除。node run.mjs --check 和单页协议的独立 warning、稳定 revision、明确 target 身份、快照隔离自检也通过，但自检不替代实际 Electron 结果。

没有修改 src、新 tests/history-pagination-ui、package 或生产 out；没有提交、发布或删除旧报告。真实供应商、后端持久化、SDK 调度和原生 Windows/macOS 窗口仍在本套件范围之外。
