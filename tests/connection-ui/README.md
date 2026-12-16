# 连接设置与主动测试的离线 Electron 回归

在真实 Electron 中测试生产设置 UI、环境检测和主动连接测试。修改范围仅为 `tests/connection-ui/`，不修改 `src/`、生产 `out/` 或其它测试。

## 运行

```bash
node tests/connection-ui/run.mjs --check
xvfb-run -a env DC_LAYOUT_NO_SANDBOX=1 node tests/connection-ui/run.mjs --build
```

已有独立产物时可省略 `--build`；更新生产代码后应重新生成测试产物。使用仓库现有依赖，不安装包。`DC_LAYOUT_NO_SANDBOX=1` 仅显式关闭 Linux CI 的 Chromium 沙箱。

入口复用 `tests/task-panel-layout/` 的构建、Electron 启动、临时 profile、网络拦截结构与 SHA-256 完整性检查。适配后的启动器写入 `.harness/`；所有测试构建输出均位于本目录。报告、原始事件与截图写入 `artifacts/<UTC timestamp>/`。这两处已由本目录 `.gitignore` 忽略。

## 真实受测路径

设置页通过侧栏真实按钮打开。模式选择、输入、Select 下拉、保存、关闭、重新检测、测试连接和取消测试使用 Electron `sendInputEvent` / `insertText`，并核验 Chromium `isTrusted`。模型和推理强度选择通过真实 Zustand store 的 `patchDraft` 操作更新；发送与取消仍使用真实鼠标，不直接调用测试 IPC。

测试没有替换 React 组件、CSS、点击处理器、设置存储、加密方法或 `env:check`、`env:testContext`、`env:test`、`env:testCancel` 的生产实现。生产 `connection-test.ts` 的配置读取、请求准备、异步消息消费、错误脱敏、取消、结果过期和清理逻辑均实际执行。

临时 HOME 中写入假的 `.claude/settings.json`。项目 `settings.local.json` 由测试在临时项目内创建并切换，以验证真实解析优先级、中文来源和旧结果失效。所有 Key、URL 和模型名称均为虚构 fixture。`claudePath` 指向临时 shell 脚本，只有精确单参数 `--version` 会输出 `99.0.1`；它不是官方 CLI。

## 离线 SDK 边界

测试构建保留原有离线模型列表隔离，并且只把 `engine.loadSdk` 替换为 `sdk-fixture.cjs`。不 stub 整个生产连接测试模块，也不改写生产 `listTasks`；夹具提供空的 `listSessions`，供真实任务列表逻辑读取。

**离线 SDK fixture 仅模拟服务结果，不调用真实模型，也不证明真实服务或凭据可用。** 它不导入真实 SDK、不启动 CLI、不访问网络。只有真实 UI 点击测试连接后才允许 `query`。

夹具从 `process.env.DC_LAYOUT_ROOT` 下的 `connection-sdk-control.json` 读取控制指令；事件写入 `process.env.DC_LAYOUT_REPORT_DIR/events.jsonl`。启动时默认 `mode: "forbid"`，被动阶段任何 query 都会记录安全违规并失败。每个主动场景写入 `expected`，校验 prompt 严格为 `hi`，以及工作目录、虚构 CLI 路径、选中模型、强度和完整的预期连接 env。还校验不保存会话、禁用工具/hooks/MCP、单轮和不加载用户配置等选项。

| mode | 离线行为 |
| --- | --- |
| `success` | 异步生成非空 assistant，再生成成功 result |
| `error503` | 异步抛出含 HTTP 503、虚构 requestId 及故意夹带虚构秘密的错误，检查生产脱敏 |
| `slow` | 等待取消信号；记录 abort 与 close，不生成成功结果 |
| `stale` | 延迟生成 assistant/result；测试期间切换真实本地配置，检查旧回复无法成为绿灯 |

`fixture-query` 只记录脱敏元数据：序号、模式、`hi`、网关 origin、模型、强度和参数匹配布尔值，不记录 Key、原始 env、URL 路径或回复正文。`fixture-abort` 与 `fixture-close` 按查询序号记录计数。控制 JSON 含虚构 Key，仅存在临时 root，随测试 profile 删除，不复制到报告。

## 安全拒绝规则

主进程默认拒绝 HTTP/HTTPS、TCP、TLS、DNS、UDP、fetch、WebSocket、Electron net 和外部 shell 打开。Chromium 只允许本地协议。子进程只允许临时虚构 CLI 的 `--version`、`/usr/bin/git --version` 和精确匹配的本地环境读取。后者改为 `/bin/bash --noprofile --norc -c 'echo __DESKCODE_ENV_BEGIN__; /usr/bin/env'`，不读取机器真实 shell profile。spawn/execFile 的同步和异步入口、exec/fork 及 utilityProcess 均受控。

保留原有 7 条拒绝保护自测和登录、安装、任务创建、任务发送 IPC 拒绝。新增审计仅记录真实主动测试 IPC 的状态与取消结果，不替换 listener。应用阶段任何被拒绝的网络、子进程、登录、安装或任务发送操作都会使最终审计失败。夹具参数不匹配、未授权 query、查询数超过真实点击数也会失败。

## 断言范围

原有 10 项保留：默认跟随模式及字段隐藏；custom 字段与草稿；真实保存和凭据 IPC 脱敏；切回 follow 后旧存储字节保留；再切 custom 恢复已有值；用户/CC Switch 来源；项目覆盖和 origin 脱敏；缺少凭据仍可关闭、不强制登录；renderer 重载保留配置；离线安全审计。提示文案适配为“自动检测仅做本地检查，不访问接口、不验证凭据或服务可用性”，网关和认证仍断言中性图标，不以本地检测显示可用性绿灯。

0.3.18 新增 10 项，合计 20 项：

1. 原有被动场景、打开页面、等待本地轮询、重新检测全部零 query。
2. 真实鼠标测试成功；单次 `hi`，目录/env/模型/强度/CLI 路径准确。
3. 503 错误保留 HTTP 状态与 requestId，不绿、不泄露秘密。
4. 真实鼠标取消，检查 abort/close 且不延迟变绿。
5. 成功后修改项目配置，旧绿灯在 3 秒内失效，无自动重测。
6. 切换模型废弃旧绿灯，下一次真实点击传递新模型。
7. 测试期间改配置，旧异步结果不能成为当前成功。
8. 未知 gateway 禁用按钮，不回退官方地址、不调用 query。
9. 真实保存 custom 后，Token、额外 env、模型和来源准确。
10. 所有主动测试均不新增或改写任务历史；关闭重开页面不自动测试。

成功完成整套用例时应有 8 次 fixture query，与 8 次受信任“测试连接”点击一一对应。每个 query 都必须有 abort 和 close 事件。`offline-audit.json` 分别记录真实 SDK 加载为 0、夹具查询次数、真实主动测试 IPC 次数、取消/关闭次数以及测试前后任务数。

Linux 沙箱没有系统密钥服务时，产品使用自身 `b64:` 回退。测试不伪造加密能力；同时断言存储不是明文、可由真实存储方法读回、follow 保存不改变原字节。原生 Windows/macOS 密钥服务未在本 Linux 测试中覆盖。重载指 renderer 重载，不是操作系统重启。

## 验收状态

0.3.18 新增用例当前仅做脚本语法检查，不在并行开发期间构建或运行 Electron。完整行为验收由父任务统一执行；本次不声称 20 项已经通过。

此前 0.3.17 基线在 2026-12-16 通过 10 项：Electron 45.5.0 / Chromium 156.0.8078.109，Linux x64，54 次受信任输入、6 次真实 `env:check`、9 张截图。历史报告为 `artifacts/2026-12-16T05-32-34-162Z/summary.json`，不是本次 0.3.18 验收结果。
