# DeskCode v0.4 renderer 测试

不提交、不发布。所有生产修改仅在 `src/renderer`，独立 `ExtrasPanel.tsx` 及其样式由附加功能代理维护。终端只通过固定的 `window.desk` preload 能力交互，没有 Node、shell、通用 IPC 或外部服务权限。

## 快速回归

在项目根目录执行：

```sh
node_modules/.bin/tsc --noEmit -p tsconfig.web.json
node --experimental-transform-types src/renderer/tests/output-gate.mjs
xvfb-run -a node src/renderer/tests/run-smoke.mjs
```

第三条仅适用于带 Xvfb 的 Linux 测试机；有真实图形桌面时省略 `xvfb-run -a`。测试会在临时目录构建 renderer，使用真实 Electron、真实 xterm 与本机 `/bin/bash` PTY。测试 preload 采用隔离 IPC，项目/任务数据都在内存中；不使用应用真实项目索引、不访问用户凭据、不运行更新、不提交或发布。若另一个代理尚未提供 ExtrasPanel，构建器使用只存在于测试 bundle 的虚拟占位，不写入或修改该文件。

测试包含由测试代码明确输入的一条 `printf` 命令，只在隔离测试 PTY 运行；产品 renderer 不包含或自动发送此命令。测试产物位于 `/home/ubuntu/renderer-smoke-{home,terminal,failure}.png`（failure 仅失败时）和 `/home/ubuntu/renderer-smoke-results.json`。每次运行覆盖相应测试结果。

自动验证：首页无 open/input；open 快照与已经到达的输出按 seq 衔接、相同 seq 不重复；真实 PTY 的中文文本输入/输出；任务及首页切换不 stop/open；后台输出保留；ResizeObserver 调整 PTY；备用全屏缓冲不因任务切换消失；拒绝 clipboard-read 权限时原生 Ctrl+Shift+V 仍可粘贴；多行/控制字符粘贴取消后无 input；重启前清屏并等待旧退出事件屏障；专注终端收起但不卸载侧栏/附加面板；新任务默认独立目录。

## 5 分钟真实桌面人工检查

1. 打开应用只显示首页。检查既没有恢复上次任务，也没有自动执行命令。添加临时项目并新建任务，默认选中“独立任务目录”；第二个任务改选“项目根目录”，分别检查底部 cwd。
2. 在终端主动输入本机无害命令（例如 macOS/Linux `pwd`，Windows PowerShell `Get-Location`）。输入中文并用系统输入法选词，确认选词 Enter 不提前提交、中文字不重、不漏；方向键、Tab、Backspace 工作正常。自动测试的 `insertText` 验证中文文本通路，**不代替 Windows/macOS 的真实 IME 候选窗口检查**。
3. 拖动选择输出，点击复制或使用 ⌘C / Ctrl+Shift+C；复制内容应能粘贴到外部文本编辑器。无选择时 Ctrl+C 应中断前台程序。原生粘贴或显式粘贴面板不增加回车；包含多行或 ESC 等控制字符时取消确认，不应执行或发送文本。
4. 如本机已安装，可主动运行 `top`、`vim` 或其他全屏终端应用。切换第二个任务/首页后再返回，原程序、备用屏和光标仍在；调整窗口和专注模式后界面自适应。自动测试覆盖 ANSI 备用屏协议，**不代替实际程序的全部快捷键与平台兼容性检查**。
5. 停止任务后切走再返回，只出现“已停止/不会自动恢复”提示，不重启。点击“重新打开”后旧输出清空。关闭应用有活动任务时应明确确认停止；重开只在主动点击任务后显示状态或提供重新打开入口，不自动恢复终端。输入 `exit` 是跨平台 shell 退出提示，Ctrl+D 是否有效由所用程序决定。
6. 搜索项目名、任务名和目录。用任务菜单改名/移除；活动任务需明确同意先停止。项目非空时先逐个移除任务，移除列表不删目录和文件。工具栏“用系统应用打开文件”与右侧“选择文件预览”语义分开。检查更新只由右侧按钮触发。

## UI 测试 selector

统一使用 `data-testid`，项目/任务 id 使用 `data-project-id` / `data-task-id`；不要依赖终端文本节点结构、中文 label 或随机 class。

| 用途 | selector |
| --- | --- |
| 首页 / 无自动启动说明 | `[data-testid="home-view"]` / `[data-testid="home-no-autostart"]` |
| 首页按钮、侧栏 | `[data-testid="home"]` / `[data-testid="sidebar"]` |
| 添加项目、新建任务、搜索 | `[data-testid="add-project"]` / `[data-testid="new-task"]` / `[data-testid="task-search"]` |
| 指定项目 | `[data-project-id="ID"] [data-testid="project-select"]` |
| 指定任务 | `[data-task-id="ID"] [data-testid="task-select"]` |
| 任务菜单与改名/移除 | `[data-task-id="ID"] [data-testid="task-menu"]`，`[data-testid="task-rename"]`，`[data-testid="task-remove"]` |
| 项目菜单/移除 | `[data-project-id="ID"] [data-testid="project-menu"]`，`[data-testid="project-remove"]` |
| 新建/改名表单 | `[data-testid="dialog-new"]` / `[data-testid="dialog-rename"]`，`[data-testid="task-title-input"]` |
| 目录选择 | `[data-testid="new-task-isolated"]` / `[data-testid="new-task-root"]` / `[data-testid="new-task-project"]` |
| 移除确认 | `[data-testid="remove-stop-confirm"]` / `[data-testid="dialog-submit"]` / `[data-testid="dialog-error"]` |
| 当前终端面板 | `[data-testid="terminal-pane"]:not([hidden])`；`data-phase` 为 opening/running/stopped/error |
| 终端输入（实现细节，只供桌面注入） | 当前面板内 `.xterm-helper-textarea` |
| 状态、尺寸、目录 | 当前面板内 `[data-testid="terminal-status"]` / `[data-testid="terminal-size"]`；`[data-testid="task-cwd"]` |
| 复制、显式粘贴 | 当前面板内 `[data-testid="terminal-copy"]` / `[data-testid="terminal-paste"]` |
| 显式粘贴表单 | `[data-testid="paste-dialog"]` / `[data-testid="paste-input"]` / `[data-testid="paste-confirm"]` |
| 停止、重启、专注 | 当前面板内 `[data-testid="terminal-stop"]` / `[data-testid="terminal-restart"]` / `[data-testid="terminal-expand"]` |
| 停止/失败提示 | 当前面板内 `[data-testid="terminal-stopped-notice"]` / `[data-testid="terminal-retry"]` |
| 打开目录、系统打开文件 | 当前面板内 `[data-testid="task-reveal"]` / `[data-testid="task-open-file"]` |
| 常驻工具面板、版本/帮助 | `[data-testid="extras-panel"]` / `[data-testid="app-version"]` / `[data-testid="keyboard-help"]` |
| 附加预览、更新 | `[data-testid="extras-pick-file"]` / `[data-testid="extras-check-update"]` / `[data-testid="extras-update-status"]`（由附加面板维护） |
| 异常与 toast | `[data-testid="load-error"]` / `[data-testid="toast"]` |

## 输出竞态约定

订阅先于 open。快照 `{buffer, seq}` 包含到 seq 为止的全部保留输出；加载期间输出暂存，先写快照，再按 seq 排序补写大于快照 seq 的事件。稳定阶段依赖 Electron 同一输出通道的有序投递，忽略已处理序号。每任务 seq 必须跨重启单调递增。每任务保留自己的 xterm 实例，隐藏期间继续接收输出；无卸载重建回放。

重启先排空 xterm 写队列并 reset，再通过显式 `await stop(id)` 等待旧 PTY 退出/IPC 回复屏障，随后请求 restart 新快照。因为 onExit 只有 id/code 而无 generation，此屏障避免把旧退出事件应用到新终端。清理订阅、组件或 registry 都不调用 stop；仅用户停止、确认重启或确认移除时调用。

### 终端键盘优先级

终端聚焦时，普通 Ctrl 组合（包括 Ctrl+N、Ctrl+K、Ctrl+F）交给 shell/编辑器，不被应用新建/搜索劫持。侧栏或非终端区域聚焦时，Ctrl+N、Ctrl+K 是应用快捷键；macOS 的 ⌘N/⌘K 保持应用级含义。Ctrl+C 无选区时交给前台程序，有选区时可复制。最新桌面回归还验证了真实鼠标终端选择与无额外权限的复制，以及形似 HTML 的输出只作为终端文本显示。
