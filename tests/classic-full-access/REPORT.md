# 本轮单任务完全允许测试结果

最终统一运行于 2026-12-05 17:07（UTC+8）结束，命令 `node tests/classic-full-access/all.mjs`，**11/11 可执行 suite 全部通过**。

| Suite | 实际结果 |
| --- | --- |
| 新增实际 engine/transport/store 多进程测试 | guards、seed、restart、revoked-restart 四个独立进程全部通过 |
| 原有引擎 | 10/10 |
| 原有 transport 协议与安全边界 | 52/52 |
| 原有磁盘导入/目录信任 + 新增存档/授权测试 | 33/33（新增 3 项） |
| 原有 Composer | 14/14 |
| 新增 Electron 可信点击组件权限场景 | 6 组全部通过 |
| 原有安全迁移 | 26/26 |
| 原有历史发现 | 31/31 |
| 原有集成 | 4/4 |
| 原有预览 | 13/13 |
| 原有 E2E 驱动/夹具自检 | 3/3 |

[统一机器可读结果](/tmp/deskcode-permission-regression-BYTc4b/summary.json) 和对应目录中的逐组 `.log` 是最终完整日志。新增点击证据保存在 [/tmp/full-access-ui-l8VcAA/result.json](/tmp/full-access-ui-l8VcAA/result.json)，截图为 [草稿风险确认](/tmp/full-access-ui-l8VcAA/logs/01-draft-confirmation.png) 与 [权限切换失败仍保持安全状态](/tmp/full-access-ui-l8VcAA/logs/02-mode-failure-keeps-safe-state.png)。

## 核心结论

未明确确认的 create/setMode 没有升权。A 的确认经实际磁盘与独立进程重启保留，B 不继承。安全模式清除确认；另一次重启后仍不可隐式重新升级。运行中和真实待审批任务的升权尝试被拒，原待审批仍待决定且拒绝不写文件。旧 bypass JSON 缺少有效布尔确认会降到安全模式，全局默认不能设置为 bypass。实际 transport 启动受控 CLI、同任务 `--resume`、安全标记写入和真实 memory hook 拒绝均已执行，而不只是源码字符串断言。

UI 取消/Escape 保留草稿与附件；确认本身不发送；只有随后一次 create 携带显式确认。创建/权限写入失败不乐观显示完全允许、不自动重试、不留下潜伏草稿授权。切换任务后旧确认回调不可再次生效。可见点击与输入均来自原生 Chromium 可信事件。

## 测试设施问题与修正

曾发现 Vite 会递归跟随测试环境 `.cache/classic-wine/dosdevices/z:` 到系统根而耗尽 watcher，本轮仅修正测试启动器扫描入口及符号链接监视。新增风险对话框外层为零尺寸容器，点击测试改为检查内部 `.modal` 的真实可见尺寸。新版创建使用固定草稿 UUID，原 UI 夹具没有 `draft.id` 会创建 undefined 假任务，现已适配。原信任双回调测试提前清除有效请求与新版安全契约相悖，现改为同一有效请求完成两次只创建一次；原取消后的失效回调用例保留且通过。

## 范围与限制

只修改本任务负责的测试目录内容，未修改应用源码、打包脚本、提交或真实远端凭据。指定的发布测试与协调者负责的官方 CLI 两个文件未由本分工修改。

本报告中的新增 UI 是**真实组件 + 受控 IPC**，不是整应用 preload/main 的 E2E。真实 engine/transport/store/history 则由多进程 suite 覆盖。官方 CLI 原生工具和整应用桌面 E2E 由协调者独立报告，不能用本组件报告代替。

验证后记录的源码 SHA256（结论对应该实现版本）：

```text
5620ea19b046f20f60d5251552dc6dda662904becbc25ab30f9fa0f0f5f17c84  src/main/engine.ts
c24d4bf6dc22365cc086feed054aa2d5dc845e752f24409acdf987ac9cc60dce  src/main/store.ts
33bf5c5b0a3875eb1e8d536fc90ac50b4bf2b3e17bbc9b50f56fe8199bad31e2  src/main/classicTransport.ts
b5778447a7f446605043dbe8b521bf38c707f093c534d75696fe21bd929e6a02  src/renderer/src/store.ts
c305403d512031daf22acea23067c1094889dd56f591d4d78116c90f87090932  src/renderer/src/components/FullAccessDialog.tsx
88c57e9e8dda74410585eb8c39b553ec506640a64d84c3be2edaa3721e1b03ad  src/renderer/src/components/NewTask.tsx
a8ffd5d99f38359cd72905b8d0e73e5de874604340a8fbb2ac667b0bee59c648  src/renderer/src/components/TaskView.tsx
fc69ff732dcfed283cbeaeb14a5dd29fc2dbd3e37f2b244ee4930f2c5a7d70ad  src/shared/types.ts
```
