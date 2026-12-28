# 任务面板布局验收记录

## 2026-12-28 10:41–10:43（UTC+08:00）：0.3.23 稳定源码最终复验

本轮实际执行 `DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/task-panel-layout/run.mjs --build`；运行前显式导出本运行器读取的 `DC_LAYOUT_NO_SANDBOX=1`。新 [summary.json](artifacts/2026-12-28T02-42-00-138Z/summary.json) 为 **29/29 通过、0 失败，实际退出码 0**。根 package、lock 及本次独立 `.build/package.json` 为 **0.3.23**；本套原 summary/environment 未内置版本字段，不把其他套版本字段冒充本套观测。Linux arm64、Node 22.23.4、Electron 45.5.0 / Chromium 156.0.8078.109。

四套最多两套同时运行，各只执行一轮。无需 fixture 装载适配，本套 run/suite/bootstrap/config 本轮逐文件 SHA-256 均未改。真实 main/preload 的 historyPage API、真实启动 ready 校验保留，不注入 ready:true。原 29 项真实最小 BrowserWindow、两平台 CSS、90%/100%/125% 缩放、长标题/目录/分支、状态标签、安全区、五页签可信点击、侧栏拖动、真实本地文件预览与交付身份检查全部执行，没有减少或放宽。

[geometry.json](artifacts/2026-12-28T02-42-00-138Z/geometry.json) 保存 **132 个实际几何快照**；[window.json](artifacts/2026-12-28T02-42-00-138Z/window.json) 的真实最小尺寸为 980×620。离线 [events.jsonl](artifacts/2026-12-28T02-42-00-138Z/events.jsonl) 无 blocked-network/harness-error，但有 **1 次预期 `blocked-cli-probe`**，目标是临时目录中的 `NONEXISTENT-CLAUDE`，由封套在执行前拒绝；因此不声称本套“零 CLI 探测尝试”，也没有实际模型调用。

新 [integrity.json](artifacts/2026-12-28T02-42-00-138Z/integrity.json) 三项均 true：src、生产 out 不变，临时 profile 已删除。四套 88 个 src 文件指纹相同，`sourceSha256` 对象按路径排序、紧凑 JSON 序列化后取 SHA-256，fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`，逐文件证据见 [environment.json](artifacts/2026-12-28T02-42-00-138Z/environment.json)，补充记录见 [final-audit.json](artifacts/2026-12-28T02-42-00-138Z/final-audit.json)。终端日志 `/tmp/dc0323-old-ui-final-task-panel-layout.log`。

本轮只更新四套 README/RESULTS 和各自新测试产物，未改 src、新分页 UI 套件、package/lock、生产 out，未安装、提交、发布或调用模型 API。旧导航 10/14 失败目录全部保留且哈希未变。显式关闭 Linux Chromium 测试沙箱；win32/darwin 是真实产品 CSS 分支与安全预留区，不是原生 Windows/macOS 窗口验收。main 异步退出 flush 专项及旧 tooltip 未在本轮另行运行，不能由本套结果推算。以下保留此前全部历史结果。

## 2026-12-28：新增 historyPage 源码复验

执行 `DC_STATE_UI_NO_SANDBOX=1 DC_LAYOUT_NO_SANDBOX=1 xvfb-run -a node tests/task-panel-layout/run.mjs --build`。本轮 [summary.json](artifacts/2026-12-28T02-18-57-796Z/summary.json)：**29 项通过、0 失败，退出码 0**。Electron 45.5.0 / Chromium 156.0.8078.109，Linux 宿主；Windows/macOS 仍只验收真实产品 CSS 与安全预留，不声称原生系统窗口验收。

真实 main 已提供 historyPage，未覆盖该生产 handler、未调用历史 loader 或模型。旧布局种子不再写 ready:true；真实启动 ready 校验和新增 preload API 存在校验通过。原 29 项未减少，几何、安全区、可信点击、真实本地预览内容及交付身份检查未放宽。[integrity.json](artifacts/2026-12-28T02-18-57-796Z/integrity.json) 三项均 true：src 与生产 out 未变，临时 profile 删除成功。未提交/发布，未改 src 或新分页套件。下文为旧验收记录，保留不覆盖。

验收时间：2026-12-05。测试专用构建与运行不改产品源码、生产 `out/` 或包配置。旧 `tests/tooltips/` 无需改动。

本记录里的报告路径均指本地复现时生成的文件，不随源码提交。

## 最终结果

- **新布局 29/29 通过，0 失败**：最终 summary.json（`artifacts/acceptance-2/summary.json`）。
- **旧 tooltip 13/13 通过，0 失败，原用例未改**：旧套件报告（`../tooltips/artifacts/task-panel-layout-acceptance/run-1/summary.json`）。
- Electron **45.5.0**，Chromium **156.0.8078.109**，Linux x64 宿主；使用已安装的真实运行时、完整产品 App/TaskView/RightPanel/PreviewPane 和原始 CSS。Linux 隔离环境仅对本次测试进程设置 `DC_LAYOUT_NO_SANDBOX=1`，不影响产品。
- 本轮开始/结束源码哈希一致；生产 `out/` 未改变；临时用户、配置和预览文件清理成功：integrity.json（`artifacts/acceptance-2/integrity.json`）。正式构建不属于本测试运行。
- 保存了 **132 个实际几何快照**：geometry.json（`artifacts/acceptance-2/geometry.json`），包括 DOM 矩形、滚动宽度、控件中心命中及逐字标签行位置。

所有点击与侧栏拖动都经过真实 Electron 输入，且检查 `isTrusted`；没有合成 DOM 点击、复刻布局、CSS 覆盖或远端供应商。夹具仅注入离线状态，并通过原始 IPC 读取系统临时目录中的本地 Markdown 文件。

## 真实尺寸与有效宽度

每套平台 CSS 分别测试：980×620、1280×800、1440×900 窗口；980×620 下 90%/100%/125% 缩放，以及 1280×800 下 125% 缩放。最小值读取真实 `BrowserWindow.getMinimumSize()`，并实际调用 `setSize(980,620)`，未人为提高产品最小窗口要求。

下表来自真实矩形（均为 CSS px，等待确认状态、进度页）：

| 场景 | 视口宽度 | 对话主区宽度 | 面板宽度 | 等待标签 宽×高 | 文档滚动宽度 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Windows CSS，980px，100% | 980 | 692 | 692（下移） | 73.5×22 | 980 |
| Windows CSS，1280px，100% | 1280 | 632 | 360（右侧） | 73.5×22 | 1280 |
| Windows CSS，980px，125% | 784 | 496 | 496（下移） | 约73.45×22 | 784 |
| Windows CSS，980px，侧栏拖至460px | 980 | 520 | 520（下移） | 73.5×22 | 980 |
| macOS CSS，980px，100% | 980 | 692 | 692（下移） | 73.5×22 | 980 |

在全部几何快照中，「等待你确认」宽度约 73.45–73.5px、高度约 22px；「运行中」宽度约 66.46–66.5px、高度约 22px。两者的逐字 Range 均保持同一行，没有竖排或窄条。

另外在 980/1280px 窗口中分别用真实鼠标拖动项目侧栏到 220/460px 两端，通过产品设置 IPC 保存后，再依次点击五个页签并检查几何；不是仅改变窗口宽度。

## 行为覆盖

唯一外部开关可以展开/收起，内部「服务、改动、文件、进度、记录」全部可命中、可真实点击，并能重复点击当前项而不关闭或卸载面板。检验了关闭按钮、最后页签保持以及五个旧外部图标确已不在 DOM 中。

真实本地文件从产品文件列表进入 PreviewPane，成功读取内容；检验全屏/退出、标题安全区、统一面板开关收预览以及返回文件列表。长标题、长目录名、长分支名没有撑破文档、工具栏或面板页签行。

Windows 模拟原生安全区为右上 138×44 DIP，Mac 为左上 78×44 DIP，随缩放折算后检查实际控件矩形。**这验证的是 Linux 真实 Chromium 中的两套产品平台 CSS 与几何预留，不声称在原生 Windows/macOS 上实际命中系统标题按钮或交通灯；原生系统验收仍是限制。**

## 首轮发现与修正过程

acceptance-1（`artifacts/acceptance-1/summary.json`） 完整保留了失败证据，没有覆盖为通过。

首轮发现 Windows CSS、980×620、90% 缩放下，面板开关顶部约 43.993 CSS px，即约 39.59 DIP，侵入 44 DIP 原生标题区。源码方随后将 Windows 顶部预留调整为 50 CSS px；首轮运行中源码发生变化，因此完整性校验也明确失败。修改完成后重建测试专用 `.build`，最终 `acceptance-2` 对该组合及全部矩阵通过，且源码运行期间不再变化。

首轮另有 6 项预览全屏点击误报，原因是测试在 React 替换按钮 SVG 后才检查旧 target 是否仍为按钮子节点。测试记录器改为在真实 capture click 事件当时快照 `matched/isTrusted`，不修改产品处理器；随后所有预览用例通过。

## 展示截图

对照图仅把两张 `capturePage()` 原图并排放置、保持原比例，没有重绘 UI 或添加文字；**左为真实最小 980×620，右为一般 1280×800**。左图面板下移，右图双列，均为运行中状态。

本次合成对照图（本地）：`artifacts/acceptance-2/showcase-width-comparison.png`

原图：最小窗口（`artifacts/acceptance-2/showcase-minimum-100.png`）、一般宽度（`artifacts/acceptance-2/showcase-normal-100.png`）。

## 复现命令

```bash
DC_LAYOUT_NO_SANDBOX=1 \
DC_LAYOUT_REPORT_DIR="$PWD/tests/task-panel-layout/artifacts/acceptance-2" \
node tests/task-panel-layout/run.mjs --build

DC_TOOLTIP_BUILD_DIR="$PWD/tests/task-panel-layout/.build" \
DC_TOOLTIP_REPORT_DIR="$PWD/tests/tooltips/artifacts/task-panel-layout-acceptance" \
DC_TOOLTIP_NO_SANDBOX=1 node tests/tooltips/run.mjs
```

在正常沙箱可用的环境可去掉两个 `NO_SANDBOX` 变量；无显示环境时加 `xvfb-run -a`。报告与测试专用 `.build` 都位于已忽略目录；测试源码和说明保留在本目录。

旧 tooltip 套件逐文件审计后未发现依赖被删除的五个外部按钮的选择器；原 13 项使用真实设置、Modal 与通用夹具，在此次测试构建上直接通过，因此没有为“兼容”而削弱或删改任何旧断言。
