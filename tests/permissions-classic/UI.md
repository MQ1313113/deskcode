# 经典四档权限：真实 Electron UI 回归

```sh
DC_LAYOUT_NO_SANDBOX=1 xvfb-run -a node tests/permissions-classic/ui-run.mjs --build
node tests/permissions-classic/ui-run.mjs --check
```

Linux 沙箱使用显式 `--no-sandbox`。测试复用 `tests/task-panel-layout` 的隔离启动器与真实产品构建，生成封套只写本目录忽略的 `.ui-harness/`。构建在 `/tmp/dc0313/qa/ui-build/`，报告在 `/tmp/dc0313/qa/ui/<时间>/`。不使用 `/tmp/dc0310` 的历史就绪标记，不写生产 `out`，不调用模型，不访问个人账号。

## 覆盖合同

新建与已有任务只提供每次询问、自动接受编辑、计划模式和完全放行。完全放行需要确认风险，取消不会写任务或全局设置。设置只提供安全三档，真实 `settings:get/set` IPC 与延迟写盘结果都做断言。

侧栏项目通过真实原生点击展开，再选择任务。覆盖四档切换、延迟回包归属和失败回包。遗留任务在全局 `bypassPermissions` 下仍显示 `default`，历史内容保留，不主动提交审批。旧 IPC 数据中的 `queryConfirm` 字段和值不能恢复旧卡片或旧模式。

经典卡片覆盖允许一次、会话内始终允许、带原因拒绝、双击确认批量允许、批量拒绝。服务双选项、计划两种批准档位、计划修改意见和提问作答/跳过均保留。权限提交处测试慢回包、`false`、抛错及重复点击；失败卡片保持可重试。

消息提交测试包括旧任务文字和文件附件、新任务创建、慢回包、失败、抛错、重试和信任目录取消。成功才清空已提交内容。等待期间继续编辑的草稿不被成功回包清掉。旧任务附件随真实 `tasks:send` IPC 发送，失败不插入伪用户消息，新建失败不创建 UI 幽灵任务。

## 真实与模拟边界

产品 main、preload、renderer、Zustand actions 和 CSS 原样构建。仅在测试构建暴露原始 store，以装入离线数据并检查结果。用户点击走 Electron `sendInputEvent`，文本走 Chromium `insertText`。`native-input.json` 逐次记录 `isTrusted` 和实际命中目标。

`ui-ipc-fixture.cjs` 在主进程注册 IPC 边界提供可控任务、历史、权限回包及附件选择夹具。权限请求经真实 `perm:request` 事件送入产品。设置保留真实 IPC 和真实磁盘文件。环境检测和模型菜单使用已有静态启动夹具。该套件验证 renderer 和真实 IPC 传输，不运行权限引擎或 SDK 工具；SDK、磁盘迁移及独立进程恢复由经典权限后端回归覆盖。

## 实际执行证据

2026-12-11 UTC 03:37:33 从当前源码重新构建并运行，14 项通过，0 项失败。Linux x64，Electron 45.5.0，Chromium 156.0.8078.109。记录了 96 次真实可信点击。

报告：`/tmp/dc0313/qa/ui/2026-12-11T03-37-33-625Z/`。`summary.json` 是逐项结果，`evidence.json` 记录关键 IPC 参数，`events.jsonl` 是主进程记录，`native-text-input.json` 是真实输入记录。截图包括四档菜单、完全放行风险弹窗、设置及失败后保留的审批卡片和消息。

`integrity.json` 的 `productionOutUnchanged`、`sourceUnchangedDuringRun` 和 `temporaryProfileRemoved` 均为 `true`。前面的并行开发运行即使行为通过，也因源码完整性门禁失败，不计入最终通过结果。

旧 `query-confirm-ui` 验证第五档和专属卡片限制，与新合同相反，已由本套件替代。旧 `query-confirm` 和 `query-policy` 的严格查询策略合同一并退役。只删除这些目录中受 Git 跟踪的旧测试文件，保留 `.gitignore` 以及忽略目录中的历史构建、安装包和报告。旧测试中的未提交展开侧栏差异保存于 `/tmp/dc0313/qa/retired-query-tests/sidebar-uncommitted-adaptation.patch`，新套件继续复用同一个展开辅助函数。
