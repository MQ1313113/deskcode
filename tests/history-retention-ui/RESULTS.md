# 长任务历史保留 UI：实际验收结果

## 2026-12-28 10:41–10:43（UTC+08:00）：0.3.23 稳定源码最终复验

本轮实际执行 `DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-retention-ui/run.mjs --build`，独立重新构建并启动真实 Electron。新 [summary.json](artifacts/2026-12-28T02-41-34-676Z/summary.json) 记录 **6/6 通过、0 失败，实际退出码 0**；不是旧结果复用。根 `package.json`、`package-lock.json` 及测试运行时版本均为 **0.3.23**。环境为 Linux arm64、Node 22.23.4、Electron 45.5.0 / Chromium 156.0.8078.109；本轮显式关闭 Linux Chromium 测试沙箱，不外推原生 Windows/macOS。

已阅读最新 TaskView、MessageNavigator、store、Timeline、preload/API、历史协议及 main 退出 flush 改动，并核对四套 run/suite。四套最多两套同时运行，每套只执行一轮；本套无需新的 fixture 装载适配，`run.mjs`、`suite.cjs` 和 fixture 本轮逐文件 SHA-256 均未改变。原六项原文保留、重试、warning、任务隔离、实时 delta 与完整回包去重、安全断言全部执行，未伪造 ready。8 次原生 click 全部可信且命中，禁止操作 0、renderer 异常 0、生产 main/SDK 已加载模块 0。日志中受控 `tasks:history` 拒绝属于预期输入，不是产品失败。

四套 [environment.json](artifacts/2026-12-28T02-41-34-676Z/environment.json) 的 88 个 `src/` 文件指纹一致；按路径排序、紧凑 JSON 序列化该 `sourceSha256` 对象再取 SHA-256，fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`。[integrity.json](artifacts/2026-12-28T02-41-34-676Z/integrity.json) 三项均为 true，源码、生产 out 未变，临时 profile 已删除；[final-audit.json](artifacts/2026-12-28T02-41-34-676Z/final-audit.json) 补记实际退出码、受保护文件和测试实现指纹。完整终端日志为 `/tmp/dc0323-old-ui-final-history-retention-ui.log`。

本轮只更新四套 README/RESULTS 和其新测试产物，未修改 src、新分页 UI 套件、版本或生产 out，未安装、调用模型 API、提交或发布。导航旧 `artifacts/2026-12-28T02-22-42-021Z/` 的 10/14 失败证据全部保留且文件 SHA-256 未变。main 异步退出 flush 的专门六项测试不在本套执行范围，不能由本轮 UI 结果替代。以下均为历史记录，不代表本轮版本或 IPC 路径。

## 2026-12-28：historyPage 适配复验

执行 `DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-retention-ui/run.mjs --build`，新报告 [summary.json](artifacts/2026-12-28T02-18-57-322Z/summary.json)：**6 项通过、0 失败，退出码 0**。真实 Electron 45.5.0 / Chromium 156.0.8078.109；当前根 package.json 仍报告 0.3.22，本任务针对新增 historyPage 的 0.3.23 源码工作，不修改版本文件。

首次主代理报告 [summary.json](artifacts/2026-12-28T02-15-18-991Z/summary.json) 为 0 过 6 失败，原因是旧离线 fixture 未注册 tasks:historyPage，触发未知 IPC 的安全拦截；该目录和 `/tmp/dc0323-ui-history.log` 均完整保留，SHA-256 未变。新增夹具提供真实单页协议后，首次加载和 retry 走分页，明确 reloadHistory 的完整回包保护仍执行。8 次原生点击全部可信且命中；禁止操作和 renderer 异常均为零。

本轮 [integrity.json](artifacts/2026-12-28T02-18-57-322Z/integrity.json) 三项均 true：运行期间 src 未变、生产 out 未变、临时 profile 已删除。未修改 src、新分页测试、package 或生产 out；未运行模型/CLI/外部 API，未提交或发布。下文为 2026-12-25 的旧结果，保留供追溯。

## 最终结论

**应用 0.3.22，真实 Electron 离线验收 6/6 通过，0 失败。** 本轮按最新源码重新 `--build`，生成新的 source manifest，不复用前一轮成功或旧产物。仅新增 `tests/history-retention-ui/`；未修改生产代码或既有测试，未安装软件、提交或发布。

执行时间：2026-12-25 17:19（UTC+08:00）。最终证据目录：

`tests/history-retention-ui/artifacts/2026-12-25T09-19-11-881Z/`

执行命令：

```bash
node tests/history-retention-ui/run.mjs --check
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/history-retention-ui/run.mjs --build
```

`--check` 通过；随后实际构建、启动真实 Electron 并执行六项验收，退出码 0。环境为 Linux arm64 / aarch64，Electron 45.5.0，Chromium 156.0.8078.109。使用已安装的 Electron 和 xvfb-run，没有缺失环境项；显式设置 `DC_STATE_UI_NO_SANDBOX=1`，**本轮没有 Linux Chromium sandbox**，该选择记录于 `environment.json`。

## 用例结果

| 用例 | 结果与关键证据 |
| --- | --- |
| history reject | 通过。旧用户/助手原文均保留且唯一；中文错误、`role=alert` 和可用的“重试加载历史”按钮可见，没有误报空态。截图 `01-history-reject.png`。 |
| 原生点击重试 | 通过。可信 Chromium click 经真实 preload 触发 `tasks:history('a')`；成功恢复更早两条历史、保留旧原文、移除错误和按钮。截图 `02-native-retry-restored.png`。 |
| 部分恢复 warning | 通过。后端 warning 与截断回包显示中文 warn 和保留提示；旧用户/助手原文完整，重试仍可用，任务没有被误标为 error。截图 `03-warning-preserves-original.png`。 |
| 切任务不串 | 通过。真实侧栏点击 B 后，A 迟到错误和后台回复不污染 B 的 loading、提示及正文；切回 A 自动重试恢复，B 内容不变。截图 `04-switch-b-isolated.png`。 |
| loading 实时 delta | 通过。运行中 loading 保持真实 Timeline，delta “前中”实时可见；截断回包后继续收到“后”，仅一条“前中后”；后续完整回包和同 UUID 实时完整事件也各一条。截图 `05-running-loading-live-delta.png`、`05-running-deduped.png`。 |
| 离线安全与输入 | 通过。8 次原生 click 全部 `trusted=true`、`matched=true`；禁止操作 0，生产 main/SDK 已加载模块 0，匹配到的 renderer 运行异常 0。 |

## 完整性与审计

最终 `integrity.json` 三项均为 `true`：

```json
{
  "productionOutUnchanged": true,
  "sourceUnchangedDuringRun": true,
  "temporaryProfileRemoved": true
}
```

执行后再次核对当前 `src/` 与最终报告 source SHA-256，差异为空。版本来自运行时根目录 `package.json`，没有在测试中写死 0.3.21 或 0.3.22。

机器证据包括 `summary.json`、`environment.json`、`integrity.json`、`native-input.json`、`state-snapshots.json`、`ipc-audit-by-test.json`、`module-audit.json`、`renderer-errors.json`、`events.jsonl`、`electron.log` 与六张真实截图。拒绝用例在 `electron.log` 出现的 `Error occurred in handler for 'tasks:history'` 是明确注入的预期拒绝，不是未处理 renderer 异常。

首轮报告 `artifacts/2026-12-25T09-18-42-909Z/` 保留原状，结果 5/6。该轮的唯一失败发生于测试探针：恢复成功后按钮不存在被返回为 `undefined`，断言却预期 `null`。仅将新增 suite 的缺失按钮观测值规范化为 `null` 后，按 0.3.22 最新源码重新完整构建，得到上述 6/6 结果。没有为通过测试修改生产代码或规避行为断言。

## 范围

本结果证明真实 renderer/store/preload 对受控历史回包和实时事件的保留、重试、任务隔离及去重行为。离线主进程未导入生产 main、engine、SDK 或真实 CLI，未知 IPC、外部请求和子进程均 fail-closed；没有调用供应商或网络模型。它不替代磁盘存档、后端完整恢复、SDK、重启恢复、Windows/macOS 或完整端到端验收。
