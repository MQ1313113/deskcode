# Classic engine regression tests

运行：

```sh
node tests/classic-engine/run.mjs
./node_modules/.bin/tsc --noEmit -p tsconfig.node.json
```

测试通过 Rolldown 在临时目录编译真实 `engine.ts`、`models.ts`、`serviceTools.ts`、应用自有历史存储及共享 TimelineBuilder，只在进程/存储/服务边界注入隔离替身。测试不启动真实 CLI，不读取本机账号、旧会话或凭据，不发送模型 API 请求，不输出共享 `out/`，结束后清理临时数据。

10 组测试覆盖本应用历史录制及费用用量、同任务并发拦截、跨任务审批绑定、真实 AskUserQuestion/ExitPlanMode 请求与失效审批、服务只添加和真实审批、文件预览及被拒绝写入不冒充产出、403 与未登录区分、结果前退出失败、导入目录首次发送、新建/续聊 ID 绑定、模型切换失败不假写元数据、记忆 hook、无模型消息的列表探测、目录分配失败不回退共用根、初始化中停止不漏发消息。

## 产品边界

- `bypassPermissions` 仅在用户显式选择并确认当前任务后生效；创建与切换未传 `fullAccessConfirmed: true` 不能升权，旧存档的模式字符串不构成授权。改回安全模式会撤回确认，再次升权必须重新确认。同项目其它任务、全局默认值与目录信任不受本任务授权影响。实际 store、transport 与跨进程重启回归见 `../classic-full-access/`。单条工具“始终允许”仍仅在真实 CLI 请求附有可用权限建议且用户显式选择时生效，范围仅本会话。
- 预览和服务是 classicTransport 提供的真实本地 MCP 请求。服务添加、启动、停止、重启均经真实审批卡片；计划模式拒绝服务变更。服务登记不等于启动或就绪，真实失败原样返回。
- 模型列表仅走 CLI initialize 控制请求，不发模型探测消息。列表不可读取时显式带错误并只提供 CLI 默认项，不假称有可用命名模型；缓存不跨目录/环境混用。
- 历史只读写本版本登记的应用自有结构化录制；不枚举终端会话。目录导入标记允许展示尚无历史的新任务，但打开不登记、不启动 CLI，首次发送才登记。删除只删除本应用记录，保留工作文件与本机 CLI 原生会话。
- 新任务 `--session-id` 与应用任务 UUID 一致；仅收到同 UUID 的真实 CLI init 才登记可续聊标记。续聊使用同任务 `--resume`，不以新会话偷偷替代失败的恢复。
- 工作目录按用户选择分配；独立目录分配失败明确失败，绝不回退共用根。范围过大的目录也不隐式改为共用。记忆通过实际 CLI settings 和 PreToolUse hook 隔离；CLI 若不能确认 hook 生效，transport 会在模型消息发送前失败。工作目录与 hook 并非操作系统沙箱；用户批准的 shell 命令仍具有本机 CLI 自身的访问能力。
- 停止发送真实 interrupt 控制并等待确认；不伪造 idle，直到 CLI result 或进程结束才允许下一轮。旧审批、已取消审批、已删除任务的排队事件不会重放或重建任务。
- 本测试不替代官方 CLI 隔离回环或整应用 Electron 验收；参见同伴 `tests/classic-transport/`、`tests/classic-e2e/`。
