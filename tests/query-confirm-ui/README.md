# 查询确认：renderer Electron 回归

复用 `tests/task-panel-layout` 已有隔离启动器、Electron 主进程封套及 Vite store 暴露夹具。`run.mjs` 只在本目录 `.harness/` 生成少量适配，不复制维护另一套框架，不修改既有 tests 或生产 `out`。上游夹具契约变化会显式失败。

```sh
node tests/query-confirm-ui/run.mjs --check
# 等 /tmp/dc0310/engine-ready 后，使用稳定源码隔离构建并执行：
DC_LAYOUT_NO_SANDBOX=1 node tests/query-confirm-ui/run.mjs --build
# 新环境没有协调标记时，仅在确认源码稳定后显式使用：
DC_QUERY_UI_SOURCE_READY=1 DC_LAYOUT_NO_SANDBOX=1 node tests/query-confirm-ui/run.mjs --build
```

Linux 需要 DISPLAY/Wayland，可用 `xvfb-run -a`。本次 sandbox 明确以 `--no-sandbox` 运行，独立临时 HOME/userData、禁止外网与 Claude CLI，不连接供应商，不执行真实服务或命令。产物与报告均在本目录被忽略的 `.harness/` 和 `artifacts/`；报告保留源码与生产 out 的 SHA-256、运行前后完整性记录、真实截图、原生点击的 `isTrusted` 证据、IPC 参数和测试摘要。生产 out 不应被并行构建修改，否则完整性检查失败，应重新执行。

## 测试边界

加载真实产品 main、preload、renderer 和 CSS；只在测试构建暴露原始 Zustand store 以装入离线数据。用户动作走 Electron `webContents.sendInputEvent`，输入走 Chromium `insertText`，不是 DOM `.click()` 或合成 React 事件。实际 task 切换、setMode、respondPerm、设置等 renderer 原动作未替换。

除复用夹具已有 `env:check` / `models:list` 启动响应外，`ipc-fixture.cjs` 在真实主进程 IPC 注册边界 mock `tasks:list/history/setMode`、`perm:respond`、`ui:activeTask`、`outputs:list`、`git:info`。权限请求经真实 `perm:request` 事件传入，模式更新后经真实 store `refreshTasks` 读回；模式失败/延迟也经 IPC 回包测试。`settings:get/set` 保留真实实现并记录设置写入。不是主引擎 e2e、不验证安全策略或真实 SDK/CLI，也不宣称原生 macOS/Windows 验收。

覆盖完整/紧凑模式文案、五个选项与完全放行风险弹窗、设置无新全局默认项、设置不变、侧栏任务切换与异步隔离、基于 `req.queryConfirm` 而非当前任务模式的单项卡片、严格/旧项混合批量排除、服务添加/更新 `start:false/true`、严格计划无切换模式、提问可回答、失败提交保留卡片，以及旧档始终允许/批量/服务双选/计划功能。
