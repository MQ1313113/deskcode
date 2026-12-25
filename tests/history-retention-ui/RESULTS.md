# 长任务历史保留 UI：实际验收结果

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
