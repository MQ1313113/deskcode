# 长任务连续流输出 UI 基准

此目录只包含测试脚本。它测试当前受测源码的真实 Electron main、preload、Zustand store、`TimelineBuilder`、`TaskView`、`Timeline` 和 `Markdown`；不使用独立的简化 UI，不改生产源码，不写正式 `out`，不安装依赖，不触及真实 Claude 账号。构建、隔离 profile、日志和 JSON 报告全部在 `/tmp/dc315bench/`，无需将产物加入提交。

## 执行

在仓库根目录运行，使用已有 `node_modules` 和 Electron。Linux 需要显示环境，推荐固定使用 `xvfb-run -a`。只有当前隔离环境无法启用 Electron sandbox 时，才显式设置 `DC_ENERGY_UI_NO_SANDBOX=1`；前后两次保持相同设置。

```bash
node tests/energy-ui/run.mjs --check

# 初次建立并测量 HEAD 基线：不使用工作区源代码
DC_ENERGY_UI_NO_SANDBOX=1 xvfb-run -a node tests/energy-ui/run.mjs --baseline

# 新版源码准备好后，不会再次复制/覆盖 base
DC_ENERGY_UI_NO_SANDBOX=1 xvfb-run -a node tests/energy-ui/run.mjs --current
```

第一次 `--baseline` 用 `git archive HEAD` 解包到 `/tmp/dc315bench/base`，只软链仓库 `node_modules`，不复制 `.git` 或历史依赖。`baseline-source.json` 保存基线 HEAD 和逐文件源码哈希；后续 `--baseline` 复用该快照并校验它未改变。`--current` 使用当前工作区（包括未提交的新前端），同样临时构建，不读取正式 `out`。不要把新版源码复制到 `base`，也不要为了新版复测重新初始化基线。

默认两轮 × 可见/隐藏两个场景，单场景连续发送约 12 秒，另有历史初始化和排空等待；总耗时通常约 1–3 分钟，取决于机器负载。测试总超时 240 秒。快速排错可用 `--rounds 1 --modes visible`；正式比较请保留默认选项，并让机器尽量空闲。

Windows/macOS 可直接执行 `node tests/energy-ui/run.mjs --current`，无需 `xvfb-run`，但 `/proc` 渲染进程 CPU 指标只在 Linux 记录；本实验固定的 `/tmp` 路径主要面向此 Linux 环境。不要跨平台比较数值。

## 相同负载与真实逻辑

每场景使用 80 对用户/助手历史（最后再附加本次请求，共 161 条），历史助手文本含标题、列表、引用、GFM 表格和高亮代码块。每轮通过原始 `reloadHistory` 建立新 builder，避免 `openTask` 的已加载缓存污染后续样本。初始化不计入流输出测量。

随后主进程按绝对时间间隔 25ms 发送 480 个 `task:event` 文本分块，构成约 17k 字符、32 节 Markdown 报告。事件通过产品 preload 和 store 的真实事件接线进入真实 `TimelineBuilder`；不直接写入流输出 timeline，不替换前端刷新节奏。每轮轮换场景顺序以减小热状态偏差。负载文本及历史哈希见 `workload.json`。

封套和 IPC 复用受测源码的 `tests/context-ui/electron-bootstrap.cjs`、`ipc-fixture.cjs`，仅重定向测试环境变量与套件路径。构建插件与已有 context-ui 一样只将原始 store 暴露为 `window.__contextStore`，用于打开任务、加载历史、订阅和核对，不修改渲染逻辑。外部网络和 Claude CLI 由已有封套阻断；HOME、userData 与 Chromium profile 均隔离。

隐藏场景通过 `BrowserWindow.hide()`，并断言 `document.hidden === true`、`visibilityState === 'hidden'`。不调用 `setBackgroundThrottling(false)`，保留产品默认后台节流。基线实测发现 Chromium/React 隐藏时可能不提交完整 DOM，因此隐藏场景固定测到发送结束后 1.2s，窗口仍隐藏时先截取 CPU/更新数，再恢复可见核验完整输出。恢复过程不计入后台指标；`measurementEnd` 明确记录后台已经发布的字符数、收到的 delta 数和 DOM 是否包含结束标记，`correctness.resumeDrainMs` 单独记录恢复后的等待。不能把后台暂停提交误报为丢数据，也不能把恢复后的 CPU 混入后台样本。软件渲染与 context-ui 一致（`disableHardwareAcceleration`），因此结果不代表真实 GPU/电池功耗。

## 指标与正确性

`summary.json` 的 `cases` 包含每轮结果，`aggregates` 为同场景中位数，主要指标如下：

- `rendererCpuSeconds`：Linux `/proc/<renderer pid>/stat` 的 user + system CPU 累计秒数之差。它是渲染进程全部线程的 CPU 时间，可能超过墙钟时间，不是电耗。
- `timelinePublications`：原始 Zustand 中本任务时间线数组引用发生变化的次数；`storeUpdates` 是所有 store 发布次数。**不是 React commit 次数**。
- `domMutationBatches/Records`：真实任务 Timeline 子树的 MutationObserver 批次/记录数，区分 `childList` 和 `characterData`；不是帧数或 React 渲染次数。
- CDP `TaskDuration`、`ScriptDuration`、`LayoutDuration`、`RecalcStyleDuration`（秒），以及 `LayoutCount`、`RecalcStyleCount`；`JSHeapUsedSize` 是最终堆大小，不是累计分配量。
- `longTasks`、`longTaskTotalMs`、`longTaskMaxMs`：受测流阶段由 PerformanceObserver 观察到的主线程长任务。仪器自身有少量固定开销。
- `sendDurationMs`、发送延迟 P50/P95/最大值、`elapsedMs` 和 `finalDrainMs`：检查两版输入节奏、过载及收尾等待是否可比。测量包括固定 1.2s 收尾，不包含构建与初始历史加载。

正确性必须同时满足：收到 480 个 delta、原始时间线文本与所有分块拼接结果逐字符一致、没有重复流消息、`streaming` 已结束、最终真实 DOM 有 32 个正确顺序的标题/表格/代码块、每个代码块内容精确匹配，包含所有节标记与最后结束标记，无 renderer 异常。隐藏样本的完整 DOM 正确性在恢复可见后验收（`validatedAfterResume: true`），不是声称窗口隐藏期间已完成渲染。**不会发送包含完整文本的最终 assistant 快照**，避免用快照掩盖丢块。

## 找报告和对照

```bash
cat /tmp/dc315bench/baseline-latest.json
cat /tmp/dc315bench/current-latest.json
```

上面的 JSON 给出本次成功报告目录。每个目录包含：

- `summary.json`：样本、聚合指标、正确性和限制说明。
- `workload.json`、`environment.json`：精确负载、源码/夹具/脚本哈希、Electron/Chromium/Node 版本与构建位置。
- `build.log`、`electron.log`、`events.jsonl`、`cases.json`：原始日志与逐轮结果。
- `integrity.json`：生产 `out`、受测源码和快照 `out` 未被测试改变，临时 profile 已删除。
- 新版成功后，若已有成功基线且负载/Electron 一致，自动生成 `comparison.json`，记录中位数和百分比变化。

比较时先确认所有样本通过、负载一致、依赖/Electron/显示环境一致，发送延迟没有明显差异；再看 CPU 与布局耗时、更新数，不仅看单个百分比。两轮结果只是短时相对证据，不设通用性能阈值。隐藏场景可能因后台节流减少 UI 更新，这是实验的一部分，不能据此声称真实功耗减少相同比例。

新版用上述 `--current` 命令执行。临时构建保留供审计，profile 自动删除；确认不再需要后可手动删除 `/tmp/dc315bench`，这也会删除固定基线与报告。
