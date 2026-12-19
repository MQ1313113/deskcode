# 任务运行状态：前端离线回归

在工程根目录运行：

```bash
node --test tests/task-state-frontend/store.test.cjs
./node_modules/.bin/tsc --noEmit -p tsconfig.web.json
```

测试直接用 Rolldown 打包 `src/renderer/src/store.ts` 和它实际引用的 `task-state.ts`，运行真实 Zustand store、真实 TimelineBuilder 及真实事件处理器。只替换 IPC、最小 DOM 和定时器边界；不启动 Electron、真实 SDK、模型或网络服务。每个用例单独实例化 store，不会污染主程序数据。

## 覆盖

36 个用例覆盖 idle/running/waiting/error 在 send 回执前到达、旧列表与新状态竞态、并发列表两种返回顺序、最新列表失败、正常 send、同任务并发 send、任务间状态隔离、等待审批时入队、result 不假完成、会话替换及 A→B→A、恢复成功但新列表未到、信任检查期间会话替换、新建任务的事件/列表/回执竞态和发送/新建失败。

同时验证用户消息仍排在 IPC 回包前到达的助手输出前，图片和文件不丢失，当前任务成功回执只触发一次回底并清除定位，切换到其他任务后不抢阅读位置，发送失败返回 false 且不修改草稿、时间线或任务状态。

## 合并规则与边界

`TaskStateOrder` 独立记录每任务权威状态版本、会话 epoch 和本地更新版本。只有没有较新权威事件/快照且当前不等待审批时，成功 send 回执才能补记 running；回执自身不被当作权威状态事件。列表只接受最新发起的请求，列表发起后更新的任务保留当前数据，旧响应也不能删除新建任务或清理新会话上下文。

本测试不覆盖视觉布局或真正 SDK 生命周期。现有 `task:state` 契约只有任务 ID，没有会话 ID；前端能隔离旧发送回执/旧列表，旧 SDK 会话迟发事件的隔离仍由后端负责。本次前端修复没有修改该契约。
