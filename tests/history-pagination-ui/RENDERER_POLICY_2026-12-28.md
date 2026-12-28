# 2026-12-28 renderer 策略与回归记录

## 明确授权的策略变化

普通进入任务与 A→B→A 切回任务均默认显示最新内容并到底，不再恢复旧任务的历史阅读位置。只有全历史搜索、右侧“我的消息”导航和显式会话导航可以跳到历史。用户主动上翻之后，实时增量、异步图片解码与重内容格式化不得抢回底部。

因此仅调整旧的“切回恢复 scrollTop”断言：改为缓存内容不变、不重复首次 IPC，且切回后 distance ≤3px。原本的 before/after 状态快照、旧报告与截图全部保留，不删除旧失败，不放宽分页锚点 ≤3px、消息身份、原文完整性、流式去重、重试和安全断言。VM 测试增加显式 wheel 事件以区分用户意图与程序 scroll，并补齐 performance 宿主；交付测试只增加可见性 hook 替身，不改变原断言。

## 实现范围

仅修改 `src/renderer/src/components/TaskView.tsx`、`Timeline.tsx`、`Markdown.tsx` 与 `styles/task.css`，以及前端测试。没有修改 store、main 或 shared；这些目录的并行修改由父任务/其他子任务负责。

屏外重回复保留完整原文，但延迟 Markdown 与代码高亮，最近两轮或接近视口时才格式化。超过 32,000 字符的单条回复默认完整原文，提供显式格式化按钮；超过 12,000 字符不执行语法高亮。工具详情按可见性挂载，完整工具组与输出块的身份/次序不裁剪。长 diff 默认提供修改前、修改后的完整原文，不在首屏运行全量算法；显式请求也限制 20ms/1500 编辑预算，超预算仍保留原文。小 diff 限制 8ms/1500 编辑预算，缓存最多 64 条且源 key 字符累计不超过 512,000。阅读锚点记录最多保留 24 个任务，普通切回不会使用它恢复旧位置。

滚动区在捕获 wheel、键盘、触摸和滚动条拖动意图时先退出跟随；程序 scroll 事件不被当成用户意图。布局恢复使用 layout effect 与 ResizeObserver，在跟随时到底、阅读时保留当前消息锚点，不靠定时滚底。

## 已完成回归

最终前端小回归：`node --test tests/history-pagination/renderer-heavy.mjs tests/history-pagination/frontend.mjs tests/delivery-files/frontend.mjs tests/history-retention/frontend.mjs`，**96/96 通过**。其中分页 43、重渲染预算 3、交付 22、历史保留 28。`npx tsc --noEmit -p tsconfig.web.json` 通过。

第一轮完整真实 UI：

- 分页与新增重内容套件 **15/15 通过，退出码 0**：`artifacts/2026-12-28T09-12-46-949Z/summary.json`。源码/生产 out 完整性均为 true。
- 原有右侧消息导航套件 **14/14 通过，退出码 0**：`../message-navigation-ui/artifacts/2026-12-28T09-13-22-488Z/summary.json`。
- 原有任务状态套件 **16/16 功能断言通过**，但源码完整性闸门失败，因为并行任务修改了 `src/main/conversationArchive.ts`：`../task-state-ui/artifacts/2026-12-28T09-13-41-985Z/`。该轮整体不能宣称通过。

最终缓存入口收尾与短代码围栏预算调整后的重建复验：

- `artifacts/2026-12-28T09-14-56-109Z/`：前两项通过后，runner 检测到 main 源码变化自动停止；不是功能断言失败。该轮还加入真实 Ctrl/Cmd+K 打开搜索的键盘刺激，未执行到此项。
- `../message-navigation-ui/artifacts/2026-12-28T09-14-56-013Z/`：14 项功能断言全部通过，但并行 main 源码变动使完整性检查失败。
- `../task-state-ui/artifacts/2026-12-28T09-14-56-601Z/`：16 项功能断言全部通过，但并行 main 源码变动使完整性检查失败。

这些轮次均使用 `xvfb-run -a`、runner `--build`，显式设置相应 `NO_SANDBOX=1` 环境变量。原始命令日志、首次 VM 旧策略失败证据与测试差异存于 `outputs/renderer-policy-2026-12-28/`。最终交付前应在父任务统一冻结 src 后再跑完整性闸门；不要忽略完整性失败或将旧构建等同最终源码。

## 观测与限制

首轮当前 Linux arm64 离线 UI 中，长文本近页只有 30 轮、60 个 timeline 顶层节点、515 个后代元素；长代码/diff 场景 28 个重回复保留 raw、1 个格式化、长 diff 行节点为 0，55,829 字符代码与两份各 33,607 字符 diff 原文逐字相等。单长轮原文完整，但滚动高度仍可很大；这不是字节级虚拟化，也不承诺用户 Mac 性能。

大回复的显式“按需格式化”仍会运行完整 Markdown 解析（只禁用高亮）；原文显示和关闭 diff 的预算分支避免默认集中计算，不等于 Web Worker 解析。用户已读过并格式化的内容在当前已挂载窗口内会保留。超长 diff 的进一步展开使用完整原文，而不是一次挂载所有逐行 diff DOM。

全部是真实生产 renderer/preload/store 的受控离线 Electron 夹具，不加载生产 main/SDK/CLI，不访问模型、官方接口或网络。不证明真实磁盘历史、真实供应商、macOS/Windows 原生 UI 或用户设备响应时间。未提交、发布或修改生产 out。

## 最后一次构建窗口

09:16:12Z 再次并行启动三个 runner 的 `--build`。这次三者都在构建前后源码指纹比较阶段被 `构建期间源码变化，请等并行修复固定后重新运行` 阻断，没有启动或判定功能测试。日志已保留为 `renderer-*-ui-frozen.log`。前端代码于 09:14:28Z 后未再修改；请父任务在后端/main 全部稳定后统一复跑，不要绕过源码完整性闸门。renderer 任务至此停止重试并交还，以避免与仍在编辑的并行后端反复争用构建。
