# 0.4.3 当前任务完全允许：真实桌面验收结果

**结果：通过。** 2026-12-05 17:05:50–17:06:06（UTC+8）在 Linux 上运行 Electron 45.5.0，应用版本 0.4.3；真实 main、真实 sandboxed preload、真实 renderer、真实磁盘 store，未模拟 store 或修改应用功能。

最终命令：

```bash
node tests/task-permission-desktop/run.mjs --build
```

该命令仅构建独立测试输出 `/tmp/dc043-perm-ui/runs/ui-swrCXK/app/out`，不运行生产 build、不改冻结 `out`。最终 `exit.code=0`，`appUnchanged=true`、`frozenOutUnchanged=true`。验收后比对源码 SHA-256，构建以来没有源码变动。没有提交或发布。

## 通过项目

| 项目 | 实际验证 |
|---|---|
| 可见菜单 | 输入框旁显示“每次询问 / 自动接受编辑 / 计划模式 / 完全允许（当前任务）”，危险说明可见。 |
| 一次确认：取消 | 单一确认框明确说明编辑、删除、命令、非 OS 沙箱、仅当前任务、重启保留、其他任务和默认不影响；取消前后没有 `tasks:setMode` IPC，磁盘仍为 default。 |
| 一次确认：启用 | 鼠标确认后仅一次真实 `tasks:setMode(A, bypassPermissions, true)`；A 严格落盘，权限 chip 与持续风险提示同时显示启用。 |
| 不串任务 | 经真实输入框创建同项目 A/B 两任务，ID、独立目录不同；切到 B 仍每次询问，新草稿不继承。 |
| 拒绝写入 | 真实 Write 审批卡上“拒绝→确认拒绝”，真实协议返回 deny，渲染拒绝结果，测试 marker 不存在。 |
| 运行中提示 | HOLD 夹具让 B 真正处于 running；确认开启被真实 main 拒绝，Toast 文本可见，B 不假标全开。 |
| 存储写入拒绝 | 隔离数据目录真实 bind-remount 只读；确认开启收到 EROFS 与“权限未可靠保存”提示，磁盘/default、chip 与持续提示均未假标全开。随后恢复可写。 |
| 真正重启 | 正常退出后第二个独立 Electron 进程（PID 193）显示 A 完全允许与持续风险提示；B 仍每次询问。 |
| 手动切回 | 鼠标菜单切 A 到每次询问，删除 `fullAccessConfirmed`，chip 回安全模式且持续全开风险提示消失。 |
| 撤销再次重启 | 第三个独立 Electron 进程（PID 320）保持 A/B 每次询问，无残留全开提示。 |
| 原生输入审计 | main：264 个可信事件 / 32 次点击；restart：7 / 7；revoked-restart：2 / 2。全部 `isTrusted=true`。 |
| 隔离 | 三进程都检查真实 `/home`、`/root` 已隐藏、无外部路由、外部连接 ENETUNREACH；夹具所有 spawn 的 credentialKeys 均为空。 |

## 证据

证据仅保存在临时目录，不向仓库加入 PNG、DOM、Chromium 数据或 Electron 依赖。

- [聚合结果](/tmp/dc043-perm-ui/runs/ui-swrCXK/result.json)
- [完整控制台日志](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/console.txt)
- [一次确认截图](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/01-visible-confirmation.png)
- [运行中拒绝截图](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/04-busy-rejection.png)
- [只读存储拒绝截图](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/05-storage-rejection.png)
- [重启仍开启截图](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/06-restart-full-access.png)
- [手动撤销截图](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/07-manual-revert.png)
- [第三进程重启截图](/tmp/dc043-perm-ui/runs/ui-swrCXK/logs/08-revoked-restart.png)

`logs/*-ipc.json`、`logs/*-trusted.json`、`logs/fixture.jsonl`、`source-hashes.json` 与 `build-hashes.json` 可复核真实 IPC、协议与来源。重启开启、手动撤销截图另经目视检查，结果与 DOM 断言一致。

## 边界与非阻碍

本轮使用明确指定的纯本地合成 CLI，版本响应带 `task-permission-offline-fixture` 标记；不是官方 CLI、真实模型或真实鉴权测试，也不是已签名安装包验收。依赖通过只读挂载复用，不大量复制。测试 Linux namespace 隔离不代表产品具备 OS 沙箱。

早期调试遇到 Electron 45 不暴露 preload 路径字段、固定定位 dialog 外层尺寸为零及短暂 Toast 遮挡；均在查看真实 DOM/截图后修正驱动，未修改应用功能。只读故障测试前由真实 UI 发送新消息恢复已中断任务，避免先被停止保护拦截。隔离环境中的 D-Bus/libnotify 报错不影响本轮断言。最终没有待报告的产品阻碍。
