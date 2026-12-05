# 任务面板布局验收记录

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
