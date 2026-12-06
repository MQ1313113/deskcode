# 查询确认 renderer 桌面回归报告

**结论：通过。9/9 项，0 失败；本轮未发现可信 UI 产品缺陷。未提交 Git。**

在 `/tmp/dc0310/engine-ready` 出现后，于 2026-12-06 23:24:42（UTC+8）从稳定源码隔离构建并执行。实际环境为 Linux x64、Electron 45.5.0、Chromium 156.0.8078.109，真实产品 BrowserWindow，1280 × 800。用例运行时间合计 20.013 秒（不含构建和启动）。

```sh
DC_LAYOUT_NO_SANDBOX=1 node tests/query-confirm-ui/run.mjs --build
```

## 方法与边界

本目录仅新增紧凑适配器、IPC 数据夹具、用例和文档。启动隔离、真实产品构建、原始 Zustand store 暴露、网络/CLI 限制、截图和完整性校验复用 `tests/task-panel-layout`。适配器在本目录 `.harness/` 生成测试专用 JS/config；未修改 `tests/task-panel-layout`、`tests/tooltips`、生产源码或生产 `out`。运行时使用临时 HOME/userData，结束后删除；本 sandbox 显式传入 `--no-sandbox`。

加载真实产品 main、preload、React renderer、CSS 与 store 原动作；使用主进程 **mock IPC** 提供 `tasks:list/history/setMode`、`perm:respond`、`ui:activeTask`、`outputs:list`、`git:info`，以及复用启动器已有 `env:check/models:list`。权限请求通过真实 `perm:request` 事件进入 renderer。任务切换、异步模式回包、刷新任务列表和提交确认均走原 renderer 逻辑，未替换其 action 或点击处理器。`settings:get/set` 保留真实主进程实现。

**51 次用户点击全部使用 Electron 原生输入，51/51 记录 `isTrusted: true` 且命中目标。2 次文本输入也均为可信输入；提问正文通过原生滚轮滚动。**没有 DOM `.click()`、合成 React 事件或 CSS 替换。此报告不替代主引擎 e2e、安全边界测试，也不宣称原生 macOS/Windows 验收。

## 结果

| 用例 | 结果与关键断言 |
|---|---|
| 输入框完整项及紧凑标签 | 下拉精确包含「查询自动允许，修改前确认」；选中后按钮为「查询放行，变更确认」；旧四项仍在并可选择；完全放行须风险弹窗确认，取消不改变模式 |
| settings 不改变全局 | 真实设置默认权限仅旧的三个非危险选项，无严格新模式/完全放行；选模式、浏览设置及关闭前后真实 settings 完全一致，整轮 `settings:set` 记录为 0 |
| 任务隔离 | 原生点击实际侧栏，严格/每次询问/计划/完全放行来回切换，互不污染；延迟模式回包只更新发起任务；切换被主进程拒绝时保留原模式并显示失败提示 |
| 严格卡片 | 特意在当前任务为 default 时注入 `req.queryConfirm: true`，仍为「仅限本次」；无始终允许、无批量；允许只提交当前 requestId，下一项保留；拒绝原因准确传递 |
| 混合批量 | 1 个严格项 + 2 个旧项，批量计数仅 2；首次点击只布防、二次才提交；仅旧项被允许，严格项仍须独立确认 |
| 严格服务卡 | 添加/更新 × `start:false/true` 共四种；`start:false` 明确「不启动」，不误显示「并启动」；严格批准仅 `{behavior:'allow'}`，无 `updatedInput` 改写原动作 |
| 严格计划与失败回包 | 严格 ExitPlanMode 渲染普通单次卡，不显示批准后切换权限模式；`perm:respond=false` 时卡片保留，成功重试才移除 |
| 严格提问 | 未完成时禁用提交；单选、多选及自填可操作；滚动可访问底部自填；提交的 answers 精确为「本地」「代码, 配置」；后续待确认项保留 |
| 旧档原功能 | 非严格普通卡保留「本会话内始终允许」并提交 `always:true`；批量拒绝保留；服务卡「添加并启动」「只添加，不启动」分别提交原 `updatedInput.start`；旧计划保留自动接受编辑/逐项确认批准模式 |

## 完整性及诊断

`integrity.json`：`productionOutUnchanged=true`、`sourceUnchangedDuringRun=true`、`temporaryProfileRemoved=true`。写报告前再次逐文件核对当前源码与本次环境记录一致。源码 manifest 的规范 JSON SHA-256 为 `ecf0694cd06db0c4997f0a8dc0f3592e282aba653a29803d0242f0bdc0438050`；每个源码和产物文件的原始 SHA-256 见 `environment.json`。

首轮为 8/9：测试未滚动提问正文，试图点击已被正文裁剪的底部输入框，被可点击性检查正确拒绝。查看真实截图可见正文滚动条和「还有内容，向下查看」提示。仅补充测试原生滚轮操作后，同一稳定产品源码全部通过；未改产品代码。最终日志中的 `UI fixture: mode switch denied` 为有意注入的失败回包测试，不是实际异常。

## 原始证据

最终运行目录：[`artifacts/2026-12-06T15-24-42-969Z/`](artifacts/2026-12-06T15-24-42-969Z/)。其中包含：

- [`summary.json`](artifacts/2026-12-06T15-24-42-969Z/summary.json)、[`integrity.json`](artifacts/2026-12-06T15-24-42-969Z/integrity.json)、[`environment.json`](artifacts/2026-12-06T15-24-42-969Z/environment.json)。
- [`native-input.json`](artifacts/2026-12-06T15-24-42-969Z/native-input.json)、[`native-text-input.json`](artifacts/2026-12-06T15-24-42-969Z/native-text-input.json)、[`events.jsonl`](artifacts/2026-12-06T15-24-42-969Z/events.jsonl)、[`evidence.json`](artifacts/2026-12-06T15-24-42-969Z/evidence.json)。
- 真实截图：[`模式菜单`](artifacts/2026-12-06T15-24-42-969Z/01-mode-menu.png)、[`settings`](artifacts/2026-12-06T15-24-42-969Z/02-settings.png)、[`严格卡片`](artifacts/2026-12-06T15-24-42-969Z/03-strict-cards.png)、[`服务添加不启动`](artifacts/2026-12-06T15-24-42-969Z/04-service-false-no-start.png)、[`服务更新不启动`](artifacts/2026-12-06T15-24-42-969Z/04-service-true-no-start.png)、[`提问回答`](artifacts/2026-12-06T15-24-42-969Z/05-question.png)。

构建和运行日志另镜像至 `/tmp/dc0310/renderer-qa-run.log`。通过标记为 `/tmp/dc0310/renderer-qa-passed`。
