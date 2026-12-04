# 经典界面端到端冒烟

只在本目录提供测试架构，不修改生产源码、依赖清单或共享 `out`，不提交 Git。被测窗口、preload、IPC、任务引擎与工具处理均来自父任务冻结的真实构建。最终测试对象为从 v0.3.7 经典界面迁移的 **DeskCodeClassicPreview 0.4.2-preview.1**，Electron 45.5.0 / Linux。

## 可复现命令

在仓库根目录执行：

```bash
# 不依赖 typecheck 或产品构建：
node --test tests/classic-e2e/harness.test.cjs
node tests/classic-e2e/run.cjs cli

# 父任务确认冻结构建后；测试不会自行构建：
test -f /tmp/dc-classic/build.ready
sha256sum -c /tmp/dc-classic/build.ready
node tests/classic-e2e/run.cjs official

# 可选补充：明确标注为非官方的自写合成 CLI 夹具：
node tests/classic-e2e/run.cjs fixture
```

环境可覆盖 `DC_CLASSIC_CLI`、`DC_CLASSIC_DEPS`、`DC_CLASSIC_APP`。默认官方 CLI 为 `/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude`；默认 Electron 依赖为 `/home/ubuntu/deskcode/node_modules`。`DC_CLASSIC_APP` 指向包含冻结 `out/` 的产品根目录。`wait-ready.sh` 可有限等待标记，最多 15 分钟，不触发 build。

运行目录记录在 `/tmp/dc-classic/latest-{cli,official,fixture}.txt`，每轮生成新路径，保留失败证据。实际结果以对应目录 `summary.json`、UI 的 `restart-summary.json` 和 `exit.json` 为准。最终中文报告见本目录 `REPORT.md`；任务协调状态见 `/tmp/dc-classic/e2e-status.md`。

## 三条链路不能混淆

**`cli`：独立手写驱动＋官方 CLI。** 不启动产品 UI。直接验证完整首回复、同一 CLI 会话跟进、真实 `can_use_tool` 协议允许/拒绝及合成文件落盘边界。该独立审批小测试显式使用 manual 权限与关闭用户 hooks 的固定参数，不代表产品参数；另有不发 user 消息的原生 initialize，实测确认 hooks 应用支持。无令牌时原生 `auth status` 单独保存为未登录，绝不与回环合成令牌混称登录成功。

**`official`：真实产品 Electron＋preload＋自写引擎/传输＋官方 CLI＋回环固定 SSE。** 窗口加载真实 `file://.../out/renderer/index.html`。驱动不替换 renderer、不操作 React/Zustand 内部状态、不注入回复。首发、跟进、项目、审批、任务切换、设置和复制命令均经 `sendInputEvent` 原生可信事件；检查事件 `isTrusted`。只读 preload 查询用于取任务 ID、保存历史及核对状态。

覆盖无目录首页直接发送（自动在隔离 HOME 创建工作区和独立任务子目录）、手选项目首发、同任务跟进、经典允许一次及两步拒绝、安全合成文件副作用、同项目两任务与两个项目历史隔离、真正退出后第二个 Electron 进程恢复四任务的结构化历史。原生 `show_file` 和 `service_add` 经真实本地工具桥调用；服务只点“只添加，不启动”，断言 idle 且无命令副作用。

真实点击“复制终端续聊命令”，观察 `tasks:copyResume`，验证返回 cwd 及隔离 Xvfb 剪贴板中的 `claude --resume UUID`；不打开终端。真实打开来源设置、环境检测、服务面板，断言没有默认登录、安装、服务启动或模型请求。截图等待两帧绘制＋100ms，避免捕获旧帧。

**`fixture`：真实产品＋显式选择的合成脚本。** 不能用来证明官方 CLI、真实鉴权或原生 MCP。生产安全规则不自动发现匿名 Node 脚本，因此本轮通过真实设置页显式填写夹具路径；版本保留 `-classic-fixture` 后缀，manifest/summary 始终标明非官方。夹具提供合成 init/hooks/工具连接元数据，仅在收到允许响应后写本轮合成标记，不运行 shell。原生文件/服务工具只在 official 轮验证，本轮跳过。

## 隔离与有限执行

`unshare -Urnmpf --mount-proc` 建立独立用户、网络、PID、挂载命名空间，仅启用 `lo`，无外部路由；实际连接 `1.1.1.1:443` 必须得到 `ENETUNREACH`。真实 `/home`、`/root`、全局 Claude 配置目录和用户运行目录用空 tmpfs 隐藏；HOME、Claude 配置、XDG、userData、Chromium、临时目录均在本轮目录内。环境白名单不继承真实 Key、代理或凭据。

official 的合成 `ANTHROPIC_AUTH_TOKEN` 只是回环输入，**不是官方账号登录**；固定响应无供应商请求、无付费。CLI 仍可能按固定 usage 显示估算费用，该数字不是实际计费。路径隔离与消息隔离检查不是对任意恶意代码的操作系统沙箱认证。

原生目录选择对话框边界固定返回本轮 project-a / project-b 目录；添加项目与 trust、发送仍走可见 UI。测试禁止真实登录、安装、服务 start/restart；系统外部打开均拦截，正常复制命令走真实剪贴板。任务许可测试仅允许一次安全的 `printf` 写本轮文件，拒绝不能落盘。

每轮复制冻结 out、原始 package 和资源到快照，保存 SHA-256，产品文件保持不变；另建测试启动包只负责设置隔离路径和观察 IPC。结束后校验快照未改变。CLI 外层 110 秒，UI 两个进程分别 140 秒，总外层 300 秒；Xvfb 和 namespace 进程均有限退出。

## 证据和失败分类

`manifest.json` 说明来源；`build-sha256.json` / `snapshot-integrity.json` 标识冻结完整性；`logs/*.png` 是可见截图；`ipc-audit.json`、`logs/*events.jsonl`、`logs/gateway.jsonl` 与 `logs/trusted-*.json` 说明完整链路。`expected-history.json` 和 `restart-history-*.json` 保存真正重启前后记录。

失败保留 `logs/FAIL-dom.html`、`FAIL-main.png` / `FAIL-restart.png`、当前任务与审批。选择器超时、剪贴板 API 误用或合成夹具握手缺字段不能自动归为产品缺陷；必须对照真实 DOM、IPC、CLI、网关和产品严格拒绝行为判断。未测真实供应商 OAuth、真实模型质量、重启后实际继续发送、macOS/Windows 安装运行，不宣称这些通过。
