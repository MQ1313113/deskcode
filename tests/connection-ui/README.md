# 连接设置离线 Electron 回归

在真实 Electron 中测试生产设置 UI 与环境检测。只新增本目录；不修改 `src/`、生产 `out/` 或其它测试。

## 运行

```bash
node tests/connection-ui/run.mjs --check
xvfb-run -a env DC_LAYOUT_NO_SANDBOX=1 node tests/connection-ui/run.mjs --build
```

已有独立产物时可省略 `--build`。需使用仓库现有依赖，不会安装包。`DC_LAYOUT_NO_SANDBOX=1` 仅显式关闭 Linux CI 的 Chromium 沙箱。

入口复用 `tests/task-panel-layout/` 的构建、Electron 启动、临时 profile、网络拦截结构与 SHA-256 完整性检查。和 `tests/sidebar-collapse/run.mjs` 一样，生成适配后的 `.harness/`；所有构建输出均位于本目录。报告、原始事件与截图写入 `artifacts/<UTC timestamp>/`。这两处已由本目录 `.gitignore` 忽略。

## 真实受测路径

设置页通过侧栏真实按钮打开。模式选择、输入、Select 下拉、保存、关闭、重新检测均使用 Electron `sendInputEvent` / `insertText`，并核验 Chromium `isTrusted`。测试没有替换 React 组件、CSS、点击处理器、`settings:get/set`、加密方法或 `env:check`。

临时 HOME 中写入假的 `.claude/settings.json`。项目 `settings.local.json` 由测试步骤在临时项目内创建，验证真实解析优先级与中文来源。所有 Key、URL 和模型名称均为虚构 fixture。`claudePath` 指向新建的 shell 脚本，只有精确单参数 `--version` 会输出 `99.0.1`；它不是官方 CLI 的拷贝或修改版。

## 离线边界

测试构建仅隔离三条非受测路径：暴露原始 Zustand store 供只读断言；模型列表直接返回产品离线默认值；任务列表的 SDK 会话元数据枚举为空列表。产品任务列表其它逻辑仍执行。真实 SDK 的加载入口另有硬拒绝与审计，因此不会加载或启动模型 SDK。

主进程默认拒绝 HTTP/HTTPS、TCP、TLS、DNS、UDP、fetch、WebSocket、Electron net 和外部 shell 打开。Chromium 只允许本地协议。子进程只允许：临时虚构 CLI 的 `--version`、`/usr/bin/git --version`，以及精确匹配的本地环境读取。后者改为 `/bin/bash --noprofile --norc -c 'echo __DESKCODE_ENV_BEGIN__; /usr/bin/env'`，不读取机器真实 shell profile。spawn/execFile 的同步和异步入口、exec/fork 及 utilityProcess 均受控。

封套先执行 7 条拒绝保护自测，再记录应用阶段事件。应用阶段任何被拒绝的网络、子进程、SDK、登录、安装、任务发送尝试都会使最终审计失败。允许的子进程和真实环境 IPC 结果写入事件报告。

## 断言范围

10 项用例覆盖：默认跟随模式与字段隐藏；custom 字段显示；Key 类型和草稿保存前不落库；真实保存与凭据 IPC 脱敏；切回 follow 后旧存储字节保留；再切 custom 恢复已有值；用户与项目网关来源；仅本地检查提示及 warning 图标；缺少凭据仍可关闭、不强制登录；renderer 重载后保留配置；离线安全审计。

Linux 沙箱没有系统密钥服务时，产品会使用自身 `b64:` 回退。测试不伪造加密能力；同时断言存储不是明文、可由真实存储方法读回、follow 保存不改变原存储字节。`offline-audit.json` 记录实际 `enc:` / `b64:` 前缀。原生 Windows/macOS 密钥服务未在本 Linux 测试中覆盖。重载验证指 renderer 重载，不是操作系统重启。

## 最近验收

2026-12-16：DeskCode **0.3.17**，Electron 45.5.0 / Chromium 156.0.8078.109，Linux x64，**10 通过 / 0 失败**。有 54 次受信任输入事件、6 次真实 `env:check`、9 张截图。应用阶段网络/不允许的进程/SDK/登录尝试均为 0。

报告：`artifacts/2026-12-16T05-32-34-162Z/summary.json`。完整性结果显示 `src/` 与生产 `out/` 均未变化，临时 profile 已删除。截图已人工核对默认 follow、自定义保存、项目来源和缺少凭据向导四个关键画面。
