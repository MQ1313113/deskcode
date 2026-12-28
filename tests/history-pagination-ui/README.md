# 历史分页：真实 Electron 离线 UI 验收

本目录独立验收 DeskCode 的生产 renderer、CSS、store 与 preload。所有测试适配和产物仅写入 `tests/history-pagination-ui/`；不修改 `src/`、原测试、版本或生产 `out/`，不提交、推送或发布，不启动真实 CLI/main/SDK，不调用模型或官方 API。

2026-12-28 最新 0.3.23 复验实际为 **13/13 通过，运行器退出码 0**。先完整读取最新 store、TaskView、Timeline、MessageNavigator 和测试 run/suite，再核对 shared 协议与离线夹具。本次无需改适配；suite、native 和 fixture 的 SHA-256 均保持不变，沿用原 13 项断言和真实初始化，没有伪造 ready。

## 最新复验与证据保留

最新报告为 [`artifacts/2026-12-28T02-41-18-483Z/summary.json`](artifacts/2026-12-28T02-41-18-483Z/summary.json)。本次只执行一轮独立构建和真实 Electron UI 验收，未复跑。原生 wheel 同一消息锚点偏移为 0.3125px；切 B 再 A 的 scrollTop 差为 0px，原 3px 阈值未放宽。旧页失败后保持中文错误并等待原生重试，兼容 reload 与重复完整 live 最终各仅一条。

[RESULTS.md](RESULTS.md) 记录全部 13 项及源码 fingerprint。[保护核验](artifacts/2026-12-28T02-41-18-483Z/protected-integrity.json) 确认 src、生产 out、package/lock 及测试断言文件未变，既有 130 个 artifact 文件逐一保留且哈希一致。旧版 0.3.22 的 [9/13 失败 summary](artifacts/2026-12-28T02-21-18-364Z/summary.json)、失败截图和 HTML 均保留，旧 RESULTS 原文归档于最新结果之后。

本轮有 15 张真实 Electron capturePage 截图，包括 [原生上翻锚点](artifacts/2026-12-28T02-41-18-483Z/02-native-wheel-older-anchor.png)、[切回 A 阅读位置](artifacts/2026-12-28T02-41-18-483Z/03-cached-a-reading-position.png)、[旧页原生重试](artifacts/2026-12-28T02-41-18-483Z/07-older-retry.png) 和 [兼容刷新完整 live 去重](artifacts/2026-12-28T02-41-18-483Z/12-legacy-refresh-live-dedup.png)。自检日志为 `outputs/v0.3.23-adapter-check.log`，真实执行日志为 `outputs/v0.3.23-real-run.log`。

## 最终协议与生产接口

`contract.cjs` 使用工程已有 Babel TypeScript 解析器检查真实 shared 协议 AST、类型字段和游标过期常量，记录 SHA-256。当前复核协议为：

- 请求：`tasks:historyPage(id, { before?, target?: { id?, kind?, q? }, refresh? })`。
- 响应 `HistoryPage`：`messages`、`before`、`hasMore`、`revision`、`users`、`warnings`、`targetFound?`、`start`、`end`、`total`。
- `users` 是轻量用户摘要，`images`、`files` 为数量，不携带图片 base64、附件正文或原消息结构。
- store 使用 `loadHistoryPage(id, request?)` 与 `retryHistory(id)`，状态来自 `historyPaging[id]`。首次 `openTask` 加载最近 30 个完整用户轮次。
- `reloadHistory(id)` **仍走兼容 `tasks:history` 全快照**。分页刷新用 `loadHistoryPage(id, {refresh:true})`；旧全快照失败、截断和流式回归通过真实 `reloadHistory` 单独测试，不能混淆两种通道。
- TaskView 普通分页最多挂载 60 个用户轮次，已加载原文仍缓存于 store。一个完整轮次可能很长，轮数上限不等于字节或像素上限。兼容 `full` 模式与普通分页窗口不同，报告不把它冒充普通分页上限。
- MessageNavigator 持有全历史摘要，但 DOM 最多 64 行。原生 `Home` 键先让早期条目真实进入目录窗口，再原生点击未加载目标。不能用“目录 DOM 等于 120 行”这种旧骨架假设误报。

默认 A 为 120 轮，每轮一条用户原文和一条助手原文，近页 30 轮，共四页；B 为独立 8 轮。原文带唯一任务前缀 UUID 和正文标记。首次场景另测 terminal 源；其他完整场景主要使用 desk 源。搜索结果来自全历史静态夹具，但 SearchPalette、jumpTo、目标页 IPC 与定位均为生产代码。

固定 revision 快照不随夹具实时追加漂移；refresh 建立新 revision；目标请求只返回目标所在的一页；旧游标过期抛协议常量。受控 gate 在真实 IPC 进入时捕获响应，然后才释放或拒绝。夹具不加载后端分页实现，因此不证明真实磁盘扫描或后端恢复。

## 执行

在工程根目录使用现有依赖，不下载或安装软件：

```bash
# 仅语法、协议及夹具自检；不会启动 Electron
node tests/history-pagination-ui/run.mjs --check

# 实际独立构建 + 13 项真实 Electron UI 场景
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a \
  node tests/history-pagination-ui/run.mjs --build

# 只有产物与当前 src 指纹完全一致时才可复跑
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a \
  node tests/history-pagination-ui/run.mjs
```

也接受 `DC_PAGINATION_UI_NO_SANDBOX=1`。关闭 Linux Chromium sandbox 必须显式指定，并记录在 environment 中。`DC_PAGINATION_UI_REPORT_DIR` 可指定本目录 `artifacts/` 或 `outputs/` 下一个尚未存在的新子目录；禁止复用旧 summary。独立构建只写 `.build/`。运行器读取根 package.json 版本，不修改或写死版本。

构建前后、运行前后对 `src/` 和生产 `out/` 做 SHA-256 比较；运行中每秒检查源码，发现变动立即停止本测试 Electron。源码变动属于环境阻断，必须等父固定源码后重新 `--build`，不能归为生产功能失败。每轮新报告保留成功/失败与原始证据，不覆盖旧失败。

## 13 项真实场景

| 场景 | 核心证据及不可放宽的断言 |
| --- | --- |
| 首次近页 | A 120 轮，首次只有一次 historyPage IPC、store 30 个 user、无早期 DOM、摘要 120 个、目录 DOM ≤64、不走兼容全快照；补 terminal 初页。 |
| 原生上翻锚点 | Electron 原生 wheel 从底部上翻，受控旧页释放前后，同一可见 message id 的相对像素偏移差 ≤3px；旧页后 store 60 轮。 |
| B 再 A | 原生侧栏切换，A 页缓存无重复请求，原文相同，阅读 scrollTop 差 ≤3px。 |
| 我的消息未载目标 | 原生目录 Home、原生点击第 5 轮，捕获目标 id 请求，仅加载目标所在页并按身份定位顶部。 |
| 全历史搜索 | 原生输入第 6 轮唯一关键词，原生选择真实 SearchPalette 结果，jumpTo 请求未载目标页并显示目标。 |
| 页加载期间实时事件 | 旧页挂起前中后 delta 连续，完整 event 与页消息按身份去重；旧原文保留、状态仍 running。 |
| 旧页失败重试 | reject 后原文完整且唯一、不出现空态，中文错误与可用按钮；原生重试请求相同旧页，恢复并清除错误。 |
| A/B 迟到隔离 | A 迟到成功和失败分别执行，不污染 B timeline、DOM、错误或 loading；A 后台 event 不串 B。 |
| DOM 与长单轮 | 120 轮长原文近页完整；通过真实生产 `store.loadHistoryPage`、preload 和 IPC 累积加载 120 轮，每步挂载用户轮 ≤60、目录 ≤64；长单轮用户/助手原文逐条精确比较。这是 API 驱动规模测量，不冒充原生滚动证据。 |
| 刷新失败保留 | 分页 refresh 及兼容 reloadHistory 的 loading/reject 都保留旧原文，原生重试转真实分页 refresh、恢复早期内容并清错。 |
| 部分恢复警告 | 兼容全快照截断和中文 warning 保留内存原文、warn、可用重试；原生重试恢复为分页。 |
| 兼容刷新流式回归 | 旧全快照刷新前中后 delta 连续、截断回退保留 builder、下一次完整回包与重复完整 event 原文唯一。 |
| 离线安全 | API 冻结，实际原生输入 isTrusted、点击/滚轮命中，renderer errors 为空，生产 main/SDK 模块及未知 IPC/网络/子进程尝试为零。 |

保留所有失败断言，不删除或放宽阈值。可以修正测试夹具的协议、选择器、动画完成和布局命中时序，但生产代码的问题只报告父代理。

## 原生输入与安全边界

累计规模场景早期曾尝试原生点击页按钮和跨窗口 wheel：按钮准备滚动会触发生产自动分页，原按钮随锚点恢复移出视口；跨窗口时 scrollTop 会因生产前插/窗口切换改变，不能用单一 scrollTop 差判断滚轮方向。这两种刺激造成的夹具失败报告均保留。最终改为真实生产分页 action 驱动累计规模，所有 DOM 和原文断言不变；独立原生滚轮锚点场景的失败断言仍完整保留。

`native.cjs` 使用 `webContents.sendInputEvent` 发送原生点击、按键、wheel，并用 Electron 原生 `insertText` 输入。DOM 记录 `isTrusted` 与命中目标；wheel 验证实际 scrollTop 方向，等待实际位置稳定 200ms 后才记录，不赋 scrollTop、不调用 scrollIntoView，也不把“刚开始移动”当成动画完成。边界零位移必须显式 `allowBoundary` 并留证。

点击 helper 为准备可命中按钮会调用 scrollIntoView，随后等待生产布局/滚动副作用完成，再计算坐标并原生激活。这一步**不冒充原生滚轮证据**。目录 Home 是真实原生键盘，不直接修改目录窗口。测试只附加原 store 句柄，不替换 reducer、组件、CSS 或冻结 API，也不用 setState 伪造任务数据。

独立 Electron 封套设置 `contextIsolation=true`、`nodeIntegration=false`、`webSecurity=true`；生产 preload 沿用现有 `sandbox=false`。只对白名单 IPC 提供静态或受控夹具；生产 preload 中所有其他已知 invoke 通道显式拒绝，未知通道无 handler 也会被 Electron 拒绝。外部 Chromium 请求、Node TCP/DNS/fetch、shell 与子进程 fail-closed，并审计禁止尝试。运行结束删除本测试临时 HOME/profile。

报告包含 summary、environment、integrity、protocol、IPC 审计、状态快照、原生输入、renderer errors、module audit、DOM metrics、成功截图和失败 HTML/截图。人为注入的 IPC reject 日志是预期夹具故障，不自动等于 renderer 异常。耗时与内存只是在本 Linux 离线主机含测试开销的观测，不能外推用户 Mac 性能。

此套件不等同于运行旧 history UI 六项套件；即使对应保护断言通过，也不能把旧六项伪称通过。它也不证明真实 SDK/网络供应商、真实磁盘历史、重启恢复、macOS/Windows 或生产 main 端到端行为。
