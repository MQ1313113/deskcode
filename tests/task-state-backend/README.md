# 任务状态后端离线回归

适用于工程 0.3.19（从 0.3.18 修复）。不加载真实 engine 模块、不启动 Electron / Claude CLI / SDK query、不调用任何提供商接口，也不修改原连接回归测试。

## 运行

```bash
node tests/task-state-backend/run.mjs
node tests/task-state-backend/connection-regression.mjs
npm run typecheck
```

`run.mjs` 使用已安装的 TypeScript compiler API，将实际 `engine.ts` 的相关函数 / InputQueue 声明摘取到 VM 执行；两个纯 helper 也直接读取正式源码，不复制业务算法。当前 22 项覆盖 UUID 合并与错配、重复 / 乱序结果、无关联字段旧 CLI、`queued_turn_count`、同状态审批数更新、审批取消 / 响应、notes 与附件授权时机、手动压缩、停止成功 / 失败、迟到停止、新发送竞态、锁中等待的旧发送、runtime 尚未创建时停止、关闭队列、旧空闲计时器，以及停止未回执时续接启动失败。

`connection-regression.mjs` 读取原 `tests/connection-runtime/run.mjs` 并创建临时同级运行器，结束后删除；运行原 47 项。适配范围只有：VM 白名单允许导入 `./taskTurns`，两处“运行中补充应立即出现在 SDK 输入”断言改为本地排队，一处“停止后旧 runtime 仍在”断言改为明确关闭旧 runtime、只有用户再次发送才续接。原文件保持不变。未经适配直接运行原测试会因新增 helper 不在白名单而在加载阶段失败，这不是 47 项行为测试的结果。

## 正式实现

- `src/main/taskTurns.ts`：本地 FIFO 输入账本，一次最多派发一条到 SDK。每条带客户端 UUID，result 的 `user_message_uuids` / `user_message_uuid` 只匹配已派发输入；不完成未派发的新输入。用 result 自身 UUID 与 `result_index` 防重复和乱序。关联字段存在但不匹配时绝不使用顺序兜底。字段缺失时仅完成唯一已派发输入。
- `queued_turn_count` 只是 SDK 明示尚待执行的发送数，不当成剩余 result 数，也不把 0 当作清空本地队列的命令。明示 SDK 还有队列时暂缓新的本地派发。
- `src/shared/task-state.ts`：新增 `TaskStateSnapshot` / `TaskStateEvent`，包含 `state`、`pendingCount`（审批）、`queuedCount`（本地 + SDK 排队）、`turnActive`。未改既有 `shared/types.ts` 或 API。状态优先级为审批 waiting、真实轮次或排队 running、否则 idle。同 state 也发布最新审批数。
- `engine.ts`：运行中补充改为**下轮执行**，不会合并进正在执行的轮次。当前 result 到达后才派发下一条；剩余审批会阻止派发。notes 和新补充附件只在真正派发时生效；手动压缩保持单字符串，notes 保留给下条普通输入。仅整个队列与审批都空时发“任务已完成”通知，中间轮次保留 `turn.done` 日志。
- 停止不进入输入锁。根据父代理最后确认的安全方案，停止成功或失败均关闭 / abort 旧 runtime，关闭时明确提示排队输入取消、不自动重发；不是仅将运行状态强行改为 idle。读取 `still_queued` 只用于记录存活排队事实，绝不据它猜测完成，再关闭旧进程以防继续运行。新发送若遇停止中的旧 runtime，会先关闭旧实例再显式续接；迟到的停止回执 / 旧 result 无权覆盖新实例。
- 停止增加发送代次，撤销停止之前尚在输入锁或启动检查中等待的发送。停止后的显式新发送仍可正常执行。关闭 InputQueue 后丢弃缓冲、结束 waiter、拒绝新 push。

## 限制与取舍

1. 最早的生产者若同时缺少用户关联 UUID、result 自身 UUID、`result_index`，无法证明一个无标识迟到消息是否是重复结果；串行派发依赖其契约“一轮恰好一个 result”。无法用时间或猜测安全补足，未加入任何时间假完成逻辑。
2. 字段存在但错配、预期 result 缺失或 CLI 永不响应时，宁可保持真实未知 / 忙碌，不自动完成或重发。停止请求若一直不 resolve / reject，也不依靠超时假装完成；用户显式新发送会关闭旧 runtime 后续接。
3. 运行中补充从当前轮即时插入改为下轮 FIFO，停止时未执行队列被明确取消，这是有意的行为变化，需要发布说明。
4. 本次只验证离线函数、VM SDK 队列桩和类型检查，没有运行真实 CLI / SDK / 提供商接口，未验证实际进程终止时延。
5. 保持既有隔离、文件清理与权限策略；不修改 renderer/store.ts、不提交、不发布。

验证结果：22/22 后端离线测试通过；适配后的原连接回归 47/47 通过；`npm run typecheck`（node + web）通过。
