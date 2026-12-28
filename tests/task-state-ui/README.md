# Task state：真实 Electron 离线界面回归

## 最新验收：2026-12-28，0.3.23

稳定源码下实际重新 `--build` 并执行，**16/16 通过、0 失败、退出码 0**，见 [新 summary.json](artifacts/2026-12-28T02-41-32-656Z/summary.json) 与 [RESULTS.md](RESULTS.md)。本轮 run/suite/fixture 均未修改；原 140 个真实节点、1000px 高度、回底 3px、状态/pendingCount、身份与离线安全断言全部保留，没有伪 ready。四套最多两套并发，各只执行一轮，导航结束后才更新继承说明文件。四套源码 fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`，详细定义和审计见最新 RESULTS/final-audit；日志 `/tmp/dc0323-old-ui-final-task-state-ui.log`。不外推原生 Mac/Windows、SDK 或后端执行。

本目录保留 0.3.19 的任务状态回归，并在 0.3.20 增加明确交付文件验收。受测对象是工程原始的 `src/renderer`、CSS、Zustand store 和 `src/preload`；测试构建只在 store 模块末尾附加 `window.__taskStateStore = useStore`，以调用生产操作和读取结果。没有替换状态归并、发送处理器、组件或样式，也不修改任何生产源码。

2026-12-28 已适配新增 tasks:historyPage：初始加载真实单页协议并等待 historyPaging.ready/loading，不依赖前端 history fallback。共享夹具提供 messages、独立 warnings、轻量 users、null before、false hasMore、稳定 revision 与真实索引范围；不返回 TItem 全量快照。原 16 项状态/身份/安全断言保留，没有伪造 ready。长历史用例在初始分页完成后明确调用生产 reloadHistory，再检查全部 140 个真实 DOM 节点、原生上翻和发送回底。实际结果见 RESULTS.md。

Electron 使用本目录的离线主进程封套创建窗口，并加载独立构建后的生产 renderer/preload。**不导入生产 main、engine、SDK 或真实 CLI**。主进程只提供明确列出的静态 seed/mock IPC；未知 IPC、子进程、TCP、DNS、外部 shell 和 Chromium 外部请求全部拒绝。fixture 的模型标签是静态 UI 数据，没有模型调用。项目提前标记 trusted，测试不会点击信任弹窗。

## 命令

在工程根目录执行：

```bash
# 开发并行时可安全执行：不构建，不启动 Electron，不导入生产代码。
node tests/task-state-ui/run.mjs --check

# 等父代理通知源码固定后，才运行独立构建 + 真实 Electron 离线回归。
xvfb-run -a node tests/task-state-ui/run.mjs --build

# 如果 Linux Chromium 沙箱在当前容器不可用，显式使用这一命令；不会下载依赖。
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/task-state-ui/run.mjs --build

# 已有独立产物的复跑。启动器先校验源码指纹；源码变化必须重新 --build。
DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/task-state-ui/run.mjs

# 自定义报告目录必须是本测试 artifacts/ 或 outputs/ 下尚不存在的新目录。
DC_STATE_UI_REPORT_DIR="$PWD/tests/task-state-ui/outputs/manual-001" \
  DC_STATE_UI_NO_SANDBOX=1 xvfb-run -a node tests/task-state-ui/run.mjs --build
```

`--check` 检查所有测试脚本语法、独立构建路径、README 和 fixture 的 controlled promise。它还验证 `list` 能保留调用时的 running 快照，而 fixture 当前状态已变为 idle；这只检查测试夹具，不执行生产 store，不能作为行为通过结果。`--check --build` 仍只执行 check，避免并行开发期间误启动。

依赖仅来自已有 `node_modules`。没有安装或下载命令，没有连接开发服务器。构建输出只能写入 `tests/task-state-ui/.build/`，不会构建或改动生产 `out/`。测试不会修改其他 tests，不创建 commit。

## 确定性竞态重放

`ipc-fixture.cjs` 的 `hold('send')`、`hold('list')` 将下一次对应 IPC 挂起。suite 等待实际 IPC 已进入后，发送真实 `webContents.send('task:state', payload)`，最后显式 `release()` 回执。不靠计时猜测事件顺序，不直接 setState 修补生产任务状态，不调用状态处理器的测试副本。

原始 renderer `api.tasks.send/list` 经原始 preload `ipcRenderer.invoke` 到离线 mock handler，受控 promise 留在主进程，不改写或绕过冻结的 `contextBridge` API。核心竞态可直接调用生产 `sendMessage`/`refreshTasks`，从而避免信任弹窗或合成 click 影响状态结论。输入、发送、停止、审批和滚动另有真实 Electron 输入用例；可信 click/input/keydown 会记录 `isTrusted`。

| 用例 | 验收内容 |
| --- | --- |
| 启动 idle | 顶部状态文本/aria/CSS、侧栏标记/待确认文字、项目执行蓝点、发送/停止名称一致 |
| running → waiting → idle | 用 `task:state` 推送；真实审批卡片点击进入 mock `perm:respond`，显式模拟最终 idle |
| 迟到 send ack | 生产 send 挂起时先收到 running，再收到 idle/waiting/error；迟到 ok 不回滚状态或 pendingCount，仍只发布一条用户消息 |
| 迟到 list | 调用时捕获 running 旧快照，idle/waiting/error 推送先到；旧快照释放后不覆盖新状态 |
| send/list 双重迟到 | idle 后两个回执依次到达；后台 B waiting 推送不污染当前 A，也不被旧 list 回滚 |
| 连续输入 | 首条 send 未回执时继续编辑第二条，Enter 不重复提交；回执保留新草稿，后续 Enter 连续发送且每条只出现一次 |
| 运行/等待时补充与停止 | 有草稿可发送并排队，清空草稿恢复停止；真实生产 interrupt 经 mock 返回 idle |
| 发送失败与重试 | mock 拒绝不虚构 running，不清草稿；用户明确重试后正常发送 |
| 发送回底 | 真实长 TimelineList + Chromium 原生滚轮上翻；发送回执递增生产 followSendSeq，回到底部并保持后续发送有效 |
| 明确交付 | 两个 `.bin` 和打包说明的交付卡片准确显示，40 个散列 `.txt` 与过程预览不混入；真实点击切换全部文件仍可查看全部 44 项 |
| 空交付清单 | 后续成功空清单替换三个旧成品，底部不恢复旧交付，默认交付页不拿过程文件补数 |
| 离线安全与异常 | 没有禁止操作尝试，真实输入可信，renderer 无匹配到的 React/运行时异常 |

项目蓝点检查的是 `.sidebar-executing-dot`，不是 `.sidebar-service-dot` 或未读结果点。所有用例都没有运行服务 fixture；waiting 和 idle 不应留下执行蓝点。任务 A 一直是当前打开任务，未读结果不是这里的状态标准。

### 长历史与原生上翻

当前生产 TaskView 支持窗口化。长历史 fixture 是 70 对用户/回复共 140 条；此旧用例明确走完整 reloadHistory 路径，先等待完整历史加载完成、全部 140 个原始消息节点已挂载、滚动高度超过视口至少 1000px，且生产自动跟随已到底。不把单页故意当成全量。滚轮命中点来自 `.task-view .scroller` 的真实视口中心，并用 `elementFromPoint` 检查命中，不创建假滚动容器。

Electron `webContents.sendInputEvent({ type: 'mouseWheel' })` 的原生 `deltaY` 与 DOM `WheelEvent.deltaY` 符号相反：原生 `+1400` 上翻，在受测 Chromium 中产生可信的 DOM `-1400`。初验使用原生 `-1400`，实际向下滚动；因为已经在底部，无法触发回底按钮。`native.cjs` 现在记录 `isTrusted`、命中匹配、原生/DOM 方向及容器滚动前后几何，并等待实际 `scrollTop` 减少；不写 `scrollTop`、不调用 `scrollTo`、不对历史执行 `scrollIntoView` 来替代用户上翻。

用例仍要求真实上翻超过 150px 且显示回底按钮；编辑并提交未回执时也必须保持上翻位置。只有原始生产 `sendMessage` 成功回执递增 `followSendSeq` 后，才能满足距离底部不超过 3px、回底按钮消失、已发送文本清空；第二次真实 Enter 发送再次验证回底。报告新增 `native-history-scrolled-up.png` 及 `scroll-native-up` / `scroll-before-ack` 快照，原有迟到 idle、连续发送和离线 guard 均保留。

## 报告与隔离

每次运行使用新报告目录，生成 `summary.json`、`environment.json`（版本及源码 SHA-256）、`integrity.json`、`electron.log`、`events.jsonl`、`state-snapshots.json`、逐用例 `ipc-audit-by-test.json`、`native-input.json`、`renderer-errors.json` 和真实截图。失败会保存截图及原始 DOM。所有构建、报告、截图仅在本目录已忽略的 `.build/`、`artifacts/`、`outputs/` 中；临时 HOME/userData/profile 在退出后删除。

启动器记录运行前后生产 `src/` 和 `out/` 指纹。源码在构建或运行中变化会使本次验收失败；应等并行改动固定后重新运行，而不是认作测试修改了源码。已有构建与源码指纹不一致时拒绝启动。报告目录不能复用，避免读到旧 summary。

## 验收边界

这是 **真实 renderer/store/preload 的离线 IPC 顺序和界面回归**，不是完整后端端到端验收。fixture 仅重放请求回执和事件，不模拟 SDK 调度器，不执行工具命令，不声称任务真的调用模型完成。审批后 idle、停止后 idle 都是明确的 mock 状态推送；它们验证原始 UI 对这些输入的行为。

生产 engine/main 的状态机、SDK/供应商响应、真实 CLI、磁盘持久化与重启恢复需由其他测试覆盖。Linux Electron 的真实窗口和输入已在本测试执行环境内使用；Windows/macOS 原生窗口标题栏不在验收范围。首次交付阶段只允许 `--check`，实际通过/失败应以父代理授权后新生成的 `summary.json` 为准。
