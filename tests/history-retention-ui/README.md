# 长任务历史保留：真实 Electron 离线界面验收

## 最新验收：2026-12-28，0.3.23

稳定源码下实际重新 `--build` 并执行，**6/6 通过、0 失败、退出码 0**，见 [新 summary.json](artifacts/2026-12-28T02-41-34-676Z/summary.json) 与 [RESULTS.md](RESULTS.md)。本轮未改 run/suite/fixture，无需再次装载适配，原全部断言保留；最多两套并发、四套各只运行一轮，完成后才更新说明。四套源码 fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`，定义与完整性见最新 RESULTS 和 final-audit。日志 `/tmp/dc0323-old-ui-final-history-retention-ui.log`。Linux arm64 Electron 实测不外推原生 Mac/Windows；旧导航 10/14 失败产物完整保留。

本目录复用 `tests/task-state-ui` 的独立构建、原生输入和受控 IPC 模式，所有新增文件及产物只在本目录。不修改生产代码或既有测试，不提交、不发布、不安装软件。应用版本从根目录 `package.json` 动态读取，不写死版本；源码变更后必须重新 `--build`。

受测对象为真实 `src/renderer`、CSS、Zustand store 和 `src/preload`。构建仅在 store 模块末尾附加 `window.__taskStateStore = useStore` 测试句柄，没有替换任何 reducer、事件处理器、组件、样式或冻结的 preload API。suite 调用真实 `openTask` / `reloadHistory`，不调用 `setState` 或测试副本。

## 执行

在项目根目录执行：

```bash
# 只做语法、独立路径与fixture controlled promise自检；不验收生产行为
node tests/history-retention-ui/run.mjs --check

# 构建独立产物并执行六项真实Electron验收
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-retention-ui/run.mjs --build

# 源码未变化时，校验指纹后复跑已有产物
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-retention-ui/run.mjs

# 可选新报告目录，不能复用已有目录
DC_STATE_UI_REPORT_DIR="$PWD/tests/history-retention-ui/outputs/manual-001" \
  DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-retention-ui/run.mjs --build
```

`DC_STATE_UI_NO_SANDBOX=1` 是本容器显式关闭 Linux Chromium sandbox 的选择，报告 `environment.json` 会记录；不将其描述为有 Linux Chromium sandbox 的验收。Electron 窗口保留 `contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`；沿用原夹具的 `webPreferences.sandbox: false` 以加载原始 preload。依赖缺失时记录失败，不下载或安装软件。未提供该变量时启动器不会自动添加 `--no-sandbox`。

## 六项验收

| 用例 | 真实界面与状态断言 |
| --- | --- |
| history reject | 先加载旧用户和助手原文；受控历史请求拒绝后，真实 TimelineList 原文仍完整且各一条，中文 `role=alert` 错误和“重试加载历史”按钮可见且可用，不误显示空态。 |
| 原生点击重试 | Chromium `sendInputEvent` 真实点击重试按钮，等待原始 preload 的 `tasks:historyPage('a', { refresh: true })` 进入后释放真实单页回包；恢复更早的两条内容，保留旧原文且清除错误。 |
| 部分恢复 warning | 返回中文 `deskcode_history_warning` 加截断片段；显示 warn 样式与“不完整或消息数量回退”提示，保留旧用户和助手原文及可用重试按钮。 |
| 切任务不串 | A 请求挂起时原生点击 B，B 独立 loading；A 迟到失败不污染 B 的 loading 或提示，A 后台实时回复不串到 B；再点击 A 自动重试恢复，B 内容不变。 |
| loading 实时 delta | 运行中收到“前”，挂起历史并接收“中”和完整事件；真实 Timeline 在 loading 时仍显示“前中”。截断回包后收到“后”，只显示一条“前中后”，后续完整回包与同 UUID 实时事件也不重复。 |
| 安全与输入证据 | 无禁止操作尝试、无生产 main/SDK 模块、无匹配到的 renderer 运行异常；重试和侧栏点击全部 `isTrusted=true` 且命中目标。 |

历史 gate 按任务管理：`holdHistory(id)` 捕获调用时快照，suite 等待真实 IPC 已进入才调用 `releaseHistory` / `rejectHistory`。拒绝通过真实 `ipcMain.handle` → 原始 preload `ipcRenderer.invoke` → 生产 store；事件用真实 `webContents.send('task:event'/'task:state')`。不用计时猜测请求先后顺序。

可信点击复用 `native.cjs`：先检查真实 DOM 命中和可见几何，再使用 Electron `webContents.sendInputEvent` 的 mouseMove/mouseDown/mouseUp，捕获 DOM `isTrusted`、目标匹配和选择器。没有 `element.click()` 或合成事件。重试按钮可用性、loading 提示、旧文保留和 delta 唯一性同时检查真实 DOM 与 store。

## 离线隔离与证据

独立 Electron 封套不导入生产 main、engine、SDK、真实 CLI，不运行模型、工具命令或开发服务器；未知 preload invoke、TCP、DNS、Node fetch、子进程、外部 shell、Chromium 外部请求均拒绝并审计。fixture 模型列表仅是静态标签，项目提前标记 trusted，不点击信任提示。

构建产物仅写入 `.build/`；报告仅写入本目录 `artifacts/` 或 `outputs/`，均已忽略。运行器对生产 `src/` 和 `out/` 运行前后做 SHA-256 指纹比对；旧构建不匹配当前源码时拒绝运行；临时 HOME/userData/profile 在结束后删除。并行修改源码会让本轮 integrity 失败，应等源码稳定后重跑。

每轮新目录包含 `summary.json`、`environment.json`、`integrity.json`、`build.log`（仅构建轮）、`electron.log`、`events.jsonl`、`state-snapshots.json`、`ipc-audit-by-test.json`、`ipc-calls.json`、`native-input.json`、`renderer-errors.json`、`module-audit.json` 和真实截图。失败保存 `failure-*.html` 与截图。`RESULTS.md` 记录本次实际执行结果，机器报告以相应新目录为准。

这是 renderer/store/preload 的离线历史加载与事件顺序验收，不是后端磁盘存档、SDK/供应商、重启恢复、Windows/macOS 窗口或完整端到端验收。所有运行中状态和历史回包均由明确的本地主进程 fixture 重放。

## 2026-12-28：新增 historyPage 后的适配

前端 bridge 始终提供 historyPage，不能依赖 fallback。旧 rows 被封装为单页 `{ messages, warnings, users, before: null, hasMore: false, revision, start: 0, end: n, total: n }`；warning 独立抽出，users 是轻量身份与摘要目录，revision 根据任务及固定 rows 稳定生成。带 target 时依据明确消息身份给出 targetFound；单页夹具拒绝 before。gate 按任务和真实通道控制，必须等待 IPC 进入才释放。

首次加载、按钮重试、侧栏重开走真实 historyPage 和 historyPaging.loading；显式完整 reload 仍走 tasks:history 与 loadingHistory。原六项中的 reject、截断 warning、运行中 delta 与完整回包去重继续明确调用 reloadHistory，不把一页当成全量去做数量回退判断。原文、唯一性、身份、状态和安全断言均保留，未伪造 ready。原首次失败日志 `/tmp/dc0323-ui-history.log` 与 `artifacts/2026-12-28T02-15-18-991Z/` 保留原状。
