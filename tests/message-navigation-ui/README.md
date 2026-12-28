# 我的消息导航：真实 Electron 离线验收

## 最新验收：2026-12-28，0.3.23

最新异步导航回执 pin、单一 flash、fadeUp 6px 布局坐标和工具快照修复固定后，实际重新 `--build`，**14/14 通过、0 失败、退出码 0**，见 [新 summary.json](artifacts/2026-12-28T02-41-58-164Z/summary.json) 与 [RESULTS.md](RESULTS.md)。本轮 run/suite/fixture 未改，正常定位 24px±3px、唯一 flash、精确 currentIds、61/70/72 计数、流式位置及高度、离线安全全部原样执行；两项钳制用例后续真实增量与回底跟随也完整执行。四套最多两套并发、各只一轮，未再次适配或盲目重跑。日志 `/tmp/dc0323-old-ui-final-message-navigation-ui.log`；四套源码 fingerprint 为 `c08012f0037237bab5ae2101d25c73206f7612e5959d31f23baa28f8b8bc52a0`，定义见最新 RESULTS/final-audit。旧 `artifacts/2026-12-28T02-22-42-021Z/` 10/14 失败原件及逐文件哈希完整保留，以下适配描述中的失败属于修复前历史，不代表当前结果。仅 Linux arm64 Electron 实测，不外推原生 Mac/Windows。

本目录独立验收对话右侧的“我的消息”导航。受测对象是当前工程的真实 renderer、CSS、preload 和 Zustand store。测试不修改 `src/`、生产 `out/` 或其他测试原文件，也不提交或发布。

2026-12-28 适配新增 historyPage：继承的旧状态夹具提供真实单页 messages/warnings/users/revision/范围，首次加载等待真实 historyPaging.ready/loading，不依赖 fallback，不伪造 ready。原流式长历史几何用例明确调用完整 reloadHistory。新增目录最多挂载 64 条，70/72 条的总数读取真实触发器 aria-label；原 61 条混合目录的顺序与唯一 ID 断言保持不变。窗口外目标通过真实 End/Home 键盘挂载，不写目录或对话 scrollTop；末尾 spacer 只调整选择器为 last-of-type。

原生导航现在异步调用真实 jumpTo；suite 等待 flash、当前 ID、唯一 active 刻度和真实视口位置共同稳定，仍要求 currentIds 精确为点击 ID，绝不接受最后一条代替。首个 flash 同时保存身份和几何证据。14 项全部保留，最终轮 10 过 4 失败，剩余特殊 ID、混合附件和两项底部钳制当前身份错误据实交回主代理；未改 src 掩盖失败。复验命令：`DC_STATE_UI_NO_SANDBOX=1 DC_MESSAGE_NAV_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs --build`。

## 运行指令

在当前项目根目录执行：

```bash
# 可在源码并行修改时执行；只检查测试语法、独立路径及 fixture。
node tests/message-navigation-ui/run.mjs --check

# 主线程确认源码固定后才执行：独立构建 + 真实 Electron 离线验收。
xvfb-run -a node tests/message-navigation-ui/run.mjs --build

# 当前容器如不支持 Chromium 沙箱，显式关闭测试沙箱。
DC_MESSAGE_NAV_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs --build

# 重跑已有独立产物；先校验源码指纹，过期则拒绝启动。
DC_MESSAGE_NAV_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs

# 可指定本目录下尚不存在的新报告目录。
DC_MESSAGE_NAV_REPORT_DIR="$PWD/tests/message-navigation-ui/outputs/manual-001" \
  DC_MESSAGE_NAV_NO_SANDBOX=1 xvfb-run -a node tests/message-navigation-ui/run.mjs --build
```

`--check` 和 `--build` 同时传入时仍只执行 check。`--check` 通过仅说明测试文件和夹具有效，行为结果以实际 Electron 运行产生的 `summary.json` 为准。

## 复用和隔离

`run.mjs`、`electron-bootstrap.cjs`、`electron.vite.config.mjs` 由已审阅的 `tests/task-state-ui` 小文件复制并调整为本目录独立路径。`fixture.cjs` 引用原 `ipc-fixture.cjs`；suite 直接引用原 `native.cjs`；构建配置引用原惰性 `build-entry.cjs`。原测试文件保持不动。

测试构建仅向真实 store 模块附加 `window.__taskStateStore = useStore`，用于注入消息夹具和调用原有 `openTask`。普通用例注入 `TItem` 数据，不替换组件、导航回调、滚动处理、键盘处理、store reducer 或 preload API。流式用例从受控主进程发出真实 `task:event`，经过产品 preload、TimelineBuilder 和 store 更新。

Electron 由离线自定义 main 创建窗口，不导入生产 main、engine、SDK 或 CLI。模型列表只是静态 IPC 数据，没有模型请求。未知 IPC、外部 shell、子进程、TCP、DNS 和 Chromium 外网请求均 fail-closed。启动器使用临时 HOME、profile 和 userData，移除凭据环境变量并在退出后清理自己的临时目录。既有依赖缺失时直接失败，不下载依赖。

构建只写本目录 `.build/`。报告只写本目录 `artifacts/` 或 `outputs/`。启动器在构建和运行前后验证 `src/`、生产 `out/` 指纹；并行源码改动会使验收失败，须等源码固定后重跑。

## 验收用例

| 场景 | 核查内容 |
| --- | --- |
| 无用户消息 | 空任务和仅助手内容不显示导航 |
| 混合历史 | 61 条顶层 user 的顺序、唯一 ID；排除助手、思考、通知、工具、工具内嵌套 user 和会话分隔线 |
| 打开与关闭 | 默认窄条；真实鼠标悬停展开、移出关闭；点击展开、外部点击关闭；展开不滚动对话 |
| ID 精确跳转 | 两条完全重复正文分别定位正确 user 节点；特殊字符 ID；目标顶部对齐和唯一 flash；定时清理旧 flash |
| 无正文摘要 | 纯图片、纯文件、混合图片附件均有摘要和可访问名称；长多行正文规范化并截断 |
| 长目录 | 面板真实 overflow 滚动；可信原生滚轮移动目录而不移动对话；键盘末条可达 |
| 键盘 | 标准 Tab 可进入；方向键、Home、End 遍历；Enter 跳转；Escape 关闭并返回触发器；隐藏列表不留 Tab 焦点 |
| 任务隔离 | 切换任务重置展开与当前项；不串 flash；后台任务 user 增量不会污染当前导航 |
| 真实流式增量 | 70 对历史，导航回溯后持续真实 IPC text_delta；原始 store 内容增长，导航和 scrollTop 保持；显式回底仍有效 |
| 底部钳制后阅读 | 70 对真实历史加两条 user，先从较早历史原生点击倒数第二条，使 scrollTop 实际钳制到底部；6 次真实 task:event 增量均保持点击当前项、位置和回底按钮；可信原生滚轮实际移动后才解除 pin |
| 钳制后恢复跟随 | 同样从钳制阅读开始，5 次增量不抢位置；原生点击回底后再发 5 次真实增量，每轮 renderer 内容及高度增长、scrollTop 自动增长并保持贴底，不改变 followSendSeq |
| 实时 user | 当前任务新增 user 后列表更新；同 ID 修改摘要不重复；新增助手不混入 |
| 响应式布局 | 1440/980 宽度及 1280/980 文件面板布局；窄条贴对话右侧，弹层不越界，不挤压正文，长摘要单行省略 |
| 离线和异常 | 无禁止操作尝试；无发送/中断/审批 IPC；真实输入可信；renderer 无匹配到的运行时异常 |

交互断言使用 `.message-nav-trigger[aria-expanded]`、`.message-nav-popover[hidden]`、滚动容器 `.message-nav-panel`、`.message-nav-item[data-message-id]`、`aria-current="location"` 和 `.message-nav-mark.active`。点击结果核查真实 `.msg-user[data-tid]`、`.flash`、`.scroller` 几何和回底按钮。

底部钳制测试不通过直接赋值 scrollTop 或调用组件内部函数制造交互：末尾两条 user 追加到离线 IPC 历史，经产品 preload、history replay 和 TimelineBuilder 载入；导航点击、回底及手动滚动均使用原 native helper。原有特殊字符 ID 和混合附件用例的严格当前项断言保持不变，不接受“到底部即最后条”代替点击目标。

原生输入由 Electron `sendInputEvent` 产生。滚轮的 Electron 原生 `deltaY` 与 DOM 方向相反，沿用已验证的原 helper，并记录可信性、命中和前后 scrollTop。不创建假滚动容器，不直接调用导航组件内部函数来替代交互。

## 报告

每轮报告含 `summary.json`、`environment.json`、`integrity.json`、`build.log`（仅构建轮）、`electron.log`、`events.jsonl`、`navigation-snapshots.json`、`ipc-audit-by-test.json`、`native-input.json`、`hover-input.json`、`renderer-errors.json` 及真实截图。失败用例另保存截图和 DOM。

本测试覆盖 Linux Electron 中真实页面行为。真实供应商调用、后端持久化、重启恢复和原生 Windows/macOS 窗口不在本次范围内。实际结果写入 `RESULTS.md`，保留失败轮与通过轮的真实记录。
