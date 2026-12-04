# DeskCode 0.4.1-preview.1 对话/文件主流程验收

> 历史验收：这里测试 `.1` / `.2` 的原生手动工作流。`.3` 默认首页和本机 Claude 自动对话的验收入口是 [`../auto-preview/`](../auto-preview/README.md)，不要把本目录的通关数算作新版一键对话的证据。

本目录独立维护验收工具，不修改产品源码、不发布、不提交。验收启动**当前新构建的真实 Electron 主进程、真实 preload、真实 React UI、`@lydell/node-pty` 原生 PTY**。不替换 IPC 实现，不注入 `window.desk`，不伪造消息或 React state，不合成界面截图。

## 执行

要求 Linux、项目已安装依赖、`xvfb-run`、`unshare`、`mount`、Python 3，且支持用户/挂载/网络命名空间。

```bash
cd /home/ubuntu/deskcode
# 安全、有限的本地测试程序自检：使用真正 OS PTY，不启动产品。
python3 tests/chat-preview/fixture-test.py

# 和并行修改协调一次成功的产品构建；验收从不使用陈旧 out。
npm run build
node tests/chat-preview/run.mjs --record-build
node tests/chat-preview/run.mjs --run
```

不带参数的 `run.mjs` 仅打印帮助。`--record-build` 仅记录源码、包/锁文件、构建输出 SHA-256，不启动 Electron；要求版本准确、输出时间不早于所有产品输入。`--run` 比对指纹，源码/构建中途改动时拒绝继续，需要重新构建和记录。单个 Electron 阶段最长 140 秒，UI 等待一般 6.5 秒，启动等待 15 秒；不存在无限后台轮询。

## 本机确定性程序

`local-dialogue.py` 是测试夹具，不是供应商模型模拟器，不连接账号，不调用 SDK，不访问网络。程序直接作为 `/usr/bin/python3` 的脚本参数在原生 PTY 中启动。检查 stdin/stdout/stderr 全部为真正 TTY，并在任务目录内隐藏审计日志中记录实际 PID、cwd、argv、收到的文本、请求确认、取消、写入与退出。

聊天文本永远是数据，绝不执行。普通 shell 命令文本只得到程序生成的 SHA-256 转换回复。文档请求进入等待状态，**仅另一条单独的原生 `y` + Enter** 才写入 `验收说明.md`，`n` 取消，`yes` 不批准。应用不能通过自动注入 `y`、批量批准或免确认参数让测试通过。

`fixture-test.py` 先用 OS PTY 对夹具自身验证：shell 文本不执行，等待时没有写入，`yes` 无效、`n` 取消、`y` 写入，原生操作后仍能产生新的转换回复，重开不重放旧输入/确认。

## 隔离与允许的夹具

测试使用独立 `/tmp/deskcode041-chat-qa/runs/run-*/` 下的 HOME/userData/XDG/Chromium/工作目录。环境变量明确筛选，不继承真实 API key、代理、SSH agent、`NODE_OPTIONS`、开发渲染地址或账号。网络命名空间无路由，覆盖 Electron、Node、PTY 子进程；应用只读 bind mount 后真实 `/home/ubuntu` 隐藏。命名空间失败不得退化为未隔离产品执行。

只允许两类原生对话框夹具：主动添加项目的目录选择，以及验收完成后明确许可的退出停止确认。任何工具授权/写入提示**默认取消**；文档批准必须通过真实 xterm 手工输入，不替换 `window.confirm`。旧模型/账号目录用**合成无效哨兵**，检查未读取、字节/mtime/mode 不变，绝不检查真实账户。

IPC、child_process、模块加载、合成敏感文件访问仅被转发式观测包装；产品真实实现照常执行。控件只使用 DOM 定位和 Electron `sendInputEvent` 原生输入；不使用 `.value=`、`dispatchEvent`、React setter、合成 paste 或替代点击。

## 覆盖

| 验收项 | 真实证据 |
| --- | --- |
| 新版 API 与实际桌面 | file:// 构建渲染器，准确版本，`window.desk.chat` 和 extras 合同 |
| 空启动与设置不执行 | IPC/child_process/实际 `/proc` 后代进程观测 |
| 普通 shell/启动器禁止配置 | bash/sh/cmd/powershell/npm/npx 实际接口拒绝且不改变配置 |
| 首次配置 UI | 真实程序/参数输入框、保存按钮、持久化分离的 executable/argv |
| 任务选择不启动 | 实际侧栏点击，状态 stopped，夹具没有 start 事件 |
| 首次发送不自动递交草稿 | 点击发送仅启动；真正原生视图可见、草稿仍在、实际 CLI 未收到输入；手动检查按钮后再发送 |
| 聊天输入、发送按钮与 Enter | trusted Chromium input/keypress/click，真实 chat IPC，真实程序转换输出 |
| shell 命令文本不执行 | `touch` 聊天文字、文件不出现、程序生成 SHA-256 证明、无 shell 包装 |
| 无自动批准 | 文档请求后等待，实际夹具无 `y`/写入事件，磁盘无文档 |
| 原生人工取消与确认 | 真 xterm 键盘 → `desk:input` → 同一 PTY；`n` 取消，`y` 后仅一次写入 |
| **原生操作后重新聊天** | 不同新输入，预期转换 marker 不在输入中；新增 output 记录且 marker 必须渲染在真实聊天回复卡片，不能拿用户消息或 xterm 输出代替 |
| 文件卡片与预览 | 实际 tracker 检测 → 实际卡片点击 → `previewArtifact` → 实际磁盘文档文本 |
| 活动普通 shell 误路由防护 | 明确为此探针创建真普通 shell，chat.send 被拒绝，零 desk.input/副作用，然后停止该 shell |
| 切换任务与文件不串 | A 保持同一进程，B 空历史/文件/预览，跨任务路径拒绝，同名文档为不同 cwd/内容 |
| 真实历史搜索 | 搜索框触发 chat.search，正文 token 仅匹配 A，真实结果点击导航 |
| renderer 重载 | 同一真实 PTY、记录保留、不重启/重放写入 |
| 退出不落 shell | 夹具主动退出后 stopped，send 拒绝，无 fallback shell |
| 真实应用重开 | 第二个 Electron 进程同一 userData，任务/每任务 transcript id/kind/text 保留，所有任务停止，无重放 |
| 手动重新开始 | 重开后真实开始按钮才创建新 PTY；旧消息和 `y` 不重放 |
| 应用退出清理 | B 特意保持活动，真实 app.quit 走停止确认；父进程检查夹具记录的实际 PID 不存活 |
| 非 SDK/账号链路 | 无模型 CLI/SDK 加载、无合成账号读、合成文件保持原样 |

## 输出

聚合结果：`/tmp/deskcode041-chat-qa/summary.json`。每次运行目录的 `reports/` 保存日志、构建来源、IPC/进程/文件观测 JSONL、键盘与原生交互证据、原生后聊天证明、保存的重开基线、实际失败截图和 HTML。

交付目录 `/home/ubuntu/deskcode-0.4.1-preview.1/`：

- `chat-preview-summary.json`：通过/失败、阶段退出码、证据根目录和范围说明。
- `chat-preview.png`：Electron `capturePage()` 原始 PNG，取自真实聊天 + 文件预览窗口；未生成、改写或拼接像素。

退出码 `0` 才表示两阶段全部断言通过；缺失阶段、前提错误、产品异常退出或任意等待超时均失败。成功截图本身不代表所有断言通过，必须连同报告查看。

## 边界

本验收不验证真实第三方模型的安装、登录、计费、模型对话质量或供应商特有上下文恢复，不把启动新进程当作恢复模型上下文。真实外部 CLI 的离线兼容性由另一测试层验证。本目录只测 Linux 的真实 Electron/PTY，不等同于 macOS/Windows 打包或系统 UI 兼容性。

DOCX/PDF/表格解析、符号链接/硬链接/路径穿越、敏感目录/文件、扫描资源上限和原子持久化等完整安全矩阵由 extras/后端独立测试层覆盖；此处硬性验收 Markdown 真实产物卡片、预览、跨任务拒绝和按任务持久化，不重复冒充全部文件格式已经在 UI 跑过。
