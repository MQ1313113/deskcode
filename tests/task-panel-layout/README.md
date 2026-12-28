# 任务面板布局：真实 Electron 回归

## 最新验收：2026-12-28，0.3.23

稳定源码下实际重新 `--build`，**29/29 通过、0 失败、退出码 0**，见 [新 summary.json](artifacts/2026-12-28T02-42-00-138Z/summary.json) 与 [RESULTS.md](RESULTS.md)。132 个真实几何快照，原 29 项 ready、几何/安全区、可信点击、侧栏拖动、本地预览及文件身份断言全部保留；本轮 run/suite/bootstrap/config 均未改。四套最多两套并发，各只执行一轮。日志 `/tmp/dc0323-old-ui-final-task-panel-layout.log`，四套源码 fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`，定义见最新 RESULTS/final-audit。事件中有 1 次预期、执行前已拒绝的临时 NONEXISTENT-CLAUDE 探测，无外网请求或实际模型调用；不将其描述为零 CLI 尝试。旧导航 10/14 原件完整保留，Linux arm64 中的 win32/darwin CSS 不外推原生系统窗口验收。

使用仓库已安装的 Electron/Chromium、真实产品主进程、preload、完整 App、TaskView、RightPanel、PreviewPane 和原始 CSS；不是 jsdom，也不是复刻布局。只有测试构建会把原始 Zustand store 暴露给夹具，用来注入离线任务、长标题/目录/分支和本地文件。测试不替换布局、面板、页签、点击处理、状态切换或预览实现。

2026-12-28 新增 historyPage 后，本套件已加载真实 main，其 tasks:historyPage 路由无需离线 mock 替换；种子确认原始 preload API 存在，清理真实 historyPaging 状态。删除旧种子中的 ready:true，必须由真实产品启动完成 ready，不伪造初始化。29 项原几何、安全区、文件身份和可信输入检查全部保留。本轮执行 `DC_STATE_UI_NO_SANDBOX=1 DC_LAYOUT_NO_SANDBOX=1 xvfb-run -a node tests/task-panel-layout/run.mjs --build`，实际结果见 RESULTS.md。

## 运行

```bash
node tests/task-panel-layout/run.mjs --check  # 只检查脚本语法，不宣称行为通过
node tests/task-panel-layout/run.mjs --build  # 只构建 tests/task-panel-layout/.build，然后运行
node tests/task-panel-layout/run.mjs          # 复用上次测试构建；源码变化后必须重新 --build
```

Linux 无显示环境时使用 `xvfb-run -a`。只有隔离 Linux 环境无法配置 Chromium 沙箱时才显式设置 `DC_LAYOUT_NO_SANDBOX=1`。无需新依赖、包配置改动、生产构建、常驻开发服务器、账号或远端供应商。`DC_LAYOUT_REPORT_DIR` 可以指定本测试目录内的报告路径。

`.build/` 和 `artifacts/` 均被本目录 `.gitignore` 忽略。构建绝不写生产 `out/`；`environment.json` 记录输入源码和已有 `out/` 的 SHA-256，`integrity.json` 记录运行前后是否改变。若其他人同时修改源码，完整性检查会失败，必须等定稿后重跑。

## 覆盖

29 项用例覆盖真实 BrowserWindow 最小尺寸 980×620，1280×800 一般宽度与 1440×900 宽窗口；同时覆盖 90%、100%、125% Chromium 缩放，有效 CSS 宽度约 784–1440。每个窗口/缩放组合都检验 `win32` 和 `darwin` 两套产品 CSS。

每个组合从收起状态用唯一外部开关展开；在真实右侧面板内依次点击「服务、改动、文件、进度、记录」，并重复点击当前项，确认面板保持打开、只更新内容、不卸载面板、不依赖已删除的五个外部图标。随后检验关闭按钮、统一开关、最后页签记忆，以及运行中和等待确认两种标签。

另有 8 项使用原生鼠标按下/移动/松开事件，在两平台 CSS、980/1280px 窗口中将项目侧栏分别拖至 220/460px，经过产品原始设置 IPC 保存宽度，再重测全部五个页签及几何，验证响应式条件依赖实际任务区宽度而不只是窗口宽度。

测量使用实际 `getBoundingClientRect()`、`clientWidth/scrollWidth`、字形 Range 的逐字行位置、`elementFromPoint()`。点击前做中心命中检查，点击通过 Electron `webContents.sendInputEvent` 发送，记录 `isTrusted`，不是 DOM `.click()` 或 `dispatchEvent()`。放大时将 CSS 坐标正确换算为 Electron 输入 DIP。

真实临时 Markdown 文件通过产品文件列表、原始 IPC 和 PreviewPane 打开，检验预览内容、全屏安全区、统一开关收预览和「文件」返回操作。展示截图取自真实 Electron `capturePage()`，没有替换 CSS 或重绘产品 UI。

Windows 安全区模型为窗口右上角 138×44 DIP，macOS 为左上角 78×44 DIP；按当前缩放折算 CSS 坐标，检查可交互控件是否侵入。**本环境是 Linux Electron；这验证两种产品 CSS 分支及预留区几何，不等价于在原生 Windows/macOS 上验证系统标题栏或交通灯命中。** 原生系统验收仍需对应系统运行。

## 隔离与输出

每轮创建并清理临时 HOME、Claude 配置、userData、Chromium profile 和本地文件；移除凭据相关环境变量，关闭自动更新，禁止外网、Node TCP/DNS、外部链接和真实 Claude CLI。不会创建真实任务，不执行模型、服务或工具。

每次有限时运行最多 240 秒；失败/超时只停止本轮拥有的进程树。报告含：

- `summary.json`：逐项通过/失败，不把尚未运行计为通过。
- `geometry.json`：各平台、尺寸、缩放、页签和状态的实际矩形、滚动宽度、命中及标签字形数据。
- `window.json` / `environment.json` / `integrity.json`：真实最小窗口、运行时、源码哈希和完整性。
- `showcase-minimum-100.png` / `showcase-normal-100.png`：最小窗口和一般宽度的真实截图。
- `*-failure.png/json/html`：失败截图、几何和完整 DOM，保留真实证据。
- `build.log` / `events.jsonl` / `electron.log`：构建、网络/CLI 隔离与运行日志。

## 旧 `tests/tooltips` 兼容性

已逐文件检查旧套件 `run.mjs`、`electron-bootstrap.cjs`、`suite.cjs`、`README.md` 与 `.gitignore`：13 项行为用例只依赖真实设置按钮、Modal 和通用 tooltip 夹具，没有引用被删除的服务/改动/文件/进度/记录五个外部按钮，因此没有对应的过时选择器需要修订。旧套件应直接使用本目录的已完成测试构建验证兼容性：

```bash
DC_TOOLTIP_BUILD_DIR="$PWD/tests/task-panel-layout/.build" node tests/tooltips/run.mjs
```

如隔离 Linux 环境需要，旧套件使用自己的 `DC_TOOLTIP_NO_SANDBOX=1`。执行结果与本次测试报告路径将记录在 `RESULTS.md`；在实测前不声称通过。
