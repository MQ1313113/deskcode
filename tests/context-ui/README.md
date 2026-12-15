# 上下文与会话界面回归

本目录使用真实生产 `main`、`preload`、React renderer 和 CSS。仅在测试构建中暴露原始 Zustand store，以初始化夹具和制造异步竞态；不替换组件、点击处理器、权限守卫、时间线解析或布局。上下文、任务历史、压缩和会话恢复通过离线 IPC 夹具模拟，不调用供应商或真实 Claude CLI。

## 运行

在仓库根目录执行：

```bash
# 所有测试脚本的语法检查，不执行 UI 行为测试
node tests/context-ui/run.mjs --check

# 有图形显示环境时：重新编译真实生产源码到测试临时目录并执行
node tests/context-ui/run.mjs --build

# Linux 无头环境（当前沙箱的实际运行命令）
DC_CONTEXT_UI_NO_SANDBOX=1 xvfb-run -a node tests/context-ui/run.mjs --build
```

`--build` 仅写 `/tmp/dc0314/uitest/context-ui/build/{main,preload,renderer}`，不会写生产 `out/`、打包、提交或修改任何产品文件。测试构建目录中的 `node_modules` 符号链接只引用仓库既有依赖。HOME、Claude 配置、Electron userData/sessionData/logs 使用 `/tmp/dc0314/uitest/context-ui/profile-*` 临时目录，退出后删除。所有外部网络和 Claude CLI 探测被阻断，启动环境中的凭据、代理和账号变量被剥离。

Linux 沙箱只有显式设置 `DC_CONTEXT_UI_NO_SANDBOX=1` 才会给 Electron 传 `--no-sandbox`；其他正常环境不需要设置。需要仓库既有依赖、Electron 以及 Linux 无头运行时的 `xvfb-run`。

省略 `--build` 会使用上一次临时构建，不保证与新修改的源码一致；产品源码更新后应始终带 `--build`。`prepare.mjs` 用于从 `tests/effort-ui` 的已有框架重新生成本目录的 launcher/config/bootstrap；生成结果已包含在本目录，正常运行不需要先调用它。

## 覆盖

当前套件包含 40 项检查：

- 模型/推理强度旁的环形百分比、真实可点击性、完整分类主动查询、用量/上限/压缩次数、估算标记、只读自动压缩状态与阈值预警。
- `null`、缺失阈值、空分类与查询失败不虚构用量、模型上限、阈值或分类；任务切换、迟到请求、迟到推送及旧 `activeSessionId` 不串数据。
- 立即压缩和自定义压缩均需要确认；取消无 IPC，确认只调用 `tasks:compact(id, focus)`，失败保留会话，不将“已受理”伪装为“已完成”；原生状态/压缩边界决定完成及前后用量。
- 运行中、等待确认、待审批计数、真实权限请求及 `sessionPending` 阻止压缩和会话恢复。
- 给定供应商反滥用 403 的实际错误与历史错误显示专用卡片及完整原文，可复制两种请求编号；普通 403、用户真实粘贴并主动发送、历史用户文本和助手引用不误判。同次错误多通道不重复卡片。
- 侧栏真实右键会话管理：复制继续和全新会话必须确认，取消无效果；确认携带 `expectedSessionId`，不自动发送或创建任务；失败和并发会话变化保留真实状态。
- 合并 history 保留原始记录并按 `desk_session` 分隔；恢复期间切任务不串历史、上下文与会话；新会话不继承旧会话未发送草稿；终端续接/复制命令使用 `activeSessionId`。
- 980×620 窗口、100%/125% 缩放、右面板打开时的 win32/darwin 产品 CSS 分支布局与真实点击；无 renderer/React 异常。

常规点击、右键、键盘和粘贴使用 Electron `sendInputEvent`/`insertText`，并核验 `isTrusted`。恢复进行中的导航竞态使用原始 store 的 `openTask` 制造，因为运行中的确认模态框会阻止用户点击背后的侧栏；没有绕过或替换实际恢复方法。

## 报告

每次运行写 `tests/context-ui/artifacts/<UTC时间>/`；可用 `DC_CONTEXT_UI_REPORT_DIR` 指定本测试目录内的新路径。`artifacts/` 已忽略，不提交生成报告。

- `summary.json`：逐项结果、耗时、Electron/Chromium 版本、可信输入数量。
- `ipc-calls.json`：各用例 IPC 参数审计，用于核查目标任务、focus、expectedSessionId 和未自动发消息。
- `native-input.json` / `renderer-errors.json`：输入证据与异常记录。
- `environment.json` / `integrity.json`：源码和生产 out 哈希、临时 profile 清理证据。
- `build.log` / `electron.log`：构建与执行日志。
- PNG：详情、错误卡片、压缩、会话历史及最小窗口截图；失败另存对应 HTML 和 PNG。

`integrity.json` 中 `productionOutUnchanged` 与 `temporaryProfileRemoved` 必须为 true。共享工作区中其他代理可能并行修改源码，导致 `sourceUnchangedDuringRun: false`；这不表示本测试修改产品源码，但应重新用 `--build` 针对最终落地代码运行并保留新报告。

当前宿主为 Linux Electron。win32/darwin 用例验证真实产品 CSS 分支，不声称验证 Windows/macOS 原生窗口边框或系统行为。供应商、SDK 执行与实际会话磁盘操作由 IPC 夹具模拟，属于 UI 回归而非后端集成测试。
