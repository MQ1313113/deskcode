# 当前任务完全允许：真实 Linux Electron 界面测试

本目录只验证可见 UI 行为，不修改应用功能。使用生产 main、生产 preload、生产 renderer、真实磁盘 store 和真实受控子进程协议；复用 `tests/classic-e2e/ui-driver.cjs` 的 `webContents.sendInputEvent` 原生鼠标/键盘驱动。点击位置由实际 DOM 布局计算并检查遮挡，事件通过 `isTrusted` 审计。没有调用 DOM `.click()`、React handler、Zustand 或模拟 store。

## 运行

Linux 需要已有 Node、Electron 依赖、Xvfb、mount、unshare（允许 user/mount/network namespace）和 ip。默认复用本仓库 `node_modules`，依赖通过只读 bind mount 复用，不复制 Electron 安装。

```bash
# 独立构建测试快照：只写 /tmp/dc043-perm-ui/runs/ui-*/app/out。
# 不调用 npm build、不写冻结 out、不产生安装包。
node tests/task-permission-desktop/run.mjs --build

# 或由父代理给出已构建的 app 根目录（应含 out/main、out/preload、out/renderer）。
DC_PERMISSION_APP=/absolute/path/to/ready/app node tests/task-permission-desktop/run.mjs

# 可选依赖来源（只读挂载）
DC_PERMISSION_DEPS=/absolute/path/to/node_modules node tests/task-permission-desktop/run.mjs --build
```

也支持 `/tmp/dc043-perm-ui/build.ready`，文件内容是一行已就绪 app 根路径。每次运行创建独立目录，不沿用上一轮的 store。最新证据目录在 `/tmp/dc043-perm-ui/latest.txt`，聚合结果在 `/tmp/dc043-perm-ui/latest-result.json`。所有 PNG、DOM、IPC、CLI 协议和 Chromium 数据均留在 `/tmp`，不向仓库加入大证据。运行结束比对应用快照及冻结 `out` 的 SHA-256。

## 场景

三个真正独立 Electron 进程依次执行：

1. 经输入框真实创建同项目 A、B 两项任务；检查权限菜单、一次确认的安全说明、取消不写授权、确认后仅 A 启用并落盘，切 B / 新草稿不继承。
2. B 的真实 Write 审批卡上拒绝写入；HOLD 夹具让任务真实处于运行中，确认切完全允许后检查可见拒绝提示；临时将隔离数据目录 bind-remount 为只读，确认切换后检查错误提示、磁盘与可见权限保持安全模式。
3. 正常退出后的第二进程恢复 A 的完全允许显示与 B 的每次询问；手动切 A 回每次询问并检查授权字段删除。第三进程检查撤销仍保持。

读 DOM 文本、读取 preload 的查询 API 和 IPC 包装仅用于观察与断言。权限更改、创建、发送、审批、切任务均由原生输入触发；没有通过查询 API 绕过权限 UI。设置文件预置明确的本地夹具路径与安全默认值，属于可丢弃的本地夹具；没有预置授权或任务。只读故障注入发生在真实文件系统，不替换 store。

夹具通过显式 `claudePath` 选中，不参与系统自动发现。其 `--version` 响应为 `2.1.335-task-permission-offline-fixture (Claude Code)`，仅满足应用版本协议的语法校验，字符串中明确标记了 offline fixture；不代表本轮使用或验证了官方 CLI。

## 隔离与非目标

`unshare -Urnmpf` 隔离网络与挂载，隐藏真实 `/home` 和 `/root`；启动环境只包含测试 allowlist，无实际凭据。脚本检查无外部路由及外部连接 `ENETUNREACH`。本地合成 CLI 不包含 HTTP 客户端、模型调用或 shell 工具执行，只在指定可丢弃 work 目录落盘测试标记。副作用不相关的登录、安装、系统终端和服务启动入口拒绝调用。

这不是官方 CLI、真实模型、真实鉴权测试，也不是 macOS/Windows 安装包验收；这些由其他测试负责。菜单安全说明中的 OS 沙箱限制由可见文本断言验证，本测试的 Linux namespace 隔离不代表产品本身具备 OS 沙箱。
