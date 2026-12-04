# 自动对话预览隔离验收

本目录独立于旧测试；不修改产品源代码、不主动构建、不读真实账户、不访问真实模型或认证站点。每次运行在 `/tmp/deskcode-auto-qa/runs/` 新建目录，不复用旧证据。

## 分层验证

1. `cli-probe.cjs`：独立官方 CLI 的流式 JSON 协议、完整首条、同进程跟进、`can_use_tool` 允许/拒绝和真实文件副作用。使用适配器同款固定 manual 权限、禁 hooks、严格 MCP、无会话持久化参数。
2. `electron-probe.cjs` + `ui-driver.cjs`：真实产品 Electron、React renderer、preload、Workbench、ClaudeAdapter；首页一键、完整首条/跟进、图形审批与工具副作用。输入为 Electron 原生事件（检查 `isTrusted`），回复既检查状态又等待实际 DOM 全文。
3. `fixture-cli.cjs`：可控离线 stream-json CLI，真实 UI 额外验证文本不能伪造卡片、切任务/折叠项目强提醒、点击提醒回到所属任务、登录显式开始/取消且不重放。fixture 不是官方 CLI，不能作为真实认证证据。

## 运行

```sh
# 独立官方 CLI；路径由外部提供，不固化安装版本。
DC_AUTO_CLI=/absolute/path/to/official/claude \
  node tests/auto-preview/run.cjs cli

# 下列两个模式分别执行；每次独立空 HOME/userData。
DC_AUTO_CLI=/absolute/path/to/official/claude \
DC_AUTO_ELECTRON=/absolute/path/to/node_modules/electron/dist/electron \
DC_AUTO_APP=/absolute/path/to/built/product-root \
  node tests/auto-preview/run.cjs electron-official

DC_AUTO_ELECTRON=/absolute/path/to/node_modules/electron/dist/electron \
DC_AUTO_APP=/absolute/path/to/built/product-root \
  node tests/auto-preview/run.cjs electron-fixture

node --test tests/auto-preview/fixture.test.cjs
```

`DC_AUTO_APP` 必须已有 `out/`、`package.json`，不会运行构建。启动器快照 out/resources/package，记录 SHA256，以隔离副本的测试引导包装实际产品主入口，不替换 renderer/后端；产品依赖只读挂载。Electron 须位于 node_modules/electron/dist 的标准分发结构。

可在协调者已准备构建后执行 `bash tests/auto-preview/after-build.sh`（以上三个变量必填）。它有限等待 `/tmp/deskcode-auto-build-ready`，随后运行两套模式；可用 `DC_AUTO_BUILD_READY` 和 `DC_AUTO_BUILD_WAIT_SECONDS` 调整，不创建构建、不监控长期条件。

## 安全隔离与证据

空 HOME、独立 XDG/userData，mount namespace 遮蔽真实 `/home` 和 `/root`，network namespace 仅启用 loopback；外网探针必须 ENETUNREACH。网关仅监听 `127.0.0.1`，合成认证标记不是用户凭证，无真实认证/付费服务。

输出 summary、build-sha256、原始协议/IPC/状态和截图。`collect.cjs /absolute/verification/output` 复制分层验证材料并生成 REPORT/matrix/SHA256SUMS，不复制 HOME、userData 或执行文件。输出限本任务授权的 QA/交付目录；每次应指定新子目录。

## 明确边界

这不是 Mac/Windows 原生安装包安装验收；Linux 真实 Electron 测试引导运行实际产品 out。登录测试仅离线卡片、CLI 交接和取消；没有在线 OAuth，不证明真实账户登录成功。旧失败目录会保留；驱动同步问题与产品缺陷分开记录。
