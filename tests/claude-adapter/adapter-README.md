# ClaudeAdapter 专属测试与边界

本组仅维护 `src/main/claudeAdapter.ts` 和 `tests/claude-adapter/adapter*`。不修改其他作者文件、不提交 Git、不读真实账号。

## 复现

```sh
node --test tests/claude-adapter/adapter.test.cjs
node tests/claude-adapter/adapter-native.cjs
./node_modules/.bin/tsc --noEmit -p tsconfig.node.json
```

2026-12-04 最终结果：28/28 单测、主进程类型检查通过；真实 Claude Code 2.1.335 的 8 类验收均通过。原生测试依赖 `/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude` 和 `/tmp/deskcode-cli-compat/bin/node`。缺少资源会明确失败，不回退到真实账号或外网。

最终原生证据：`/tmp/deskcode-adapter-acceptance.SVJFL1/`，包括帮助文本、合成 stdout 协议、各场景状态和固定请求。总输出分别保存在 `/tmp/deskcode-adapter-native-results.txt` 与 `/tmp/deskcode-adapter-unit-results.txt`。这些测试协议中只有合成数据。

原生测试使用用户/网络/PID/挂载命名空间、新建 HOME、遮蔽 `/home` 和 `/root`、仅启用回环网卡。固定 HTTP 服务只在该隔离命名空间内返回预设 SSE，不调用模型、不读取真实账号。测试设置 `CLAUDE_CODE_MAX_RETRIES=0` 仅为了令固定 401 快速进入终态；产品适配器不修改用户的原生重试策略。

## 已验证行为

- 同一个长运行 CLI 接收 stream-json 多轮输入，assistant/result 不重复，UUID 与 assistant message id 双层去重。忽略 thinking、redacted_thinking、partial stream_event、子代理文本、工具输出及原始 stderr。
- 实测支持 `--permission-prompt-tool stdio`。只有结构化 `control_request/request.subtype=can_use_tool` 才创建审批；一次允许返回 `behavior:allow, updatedInput:<原始input>`；拒绝返回 `behavior:deny, message`。不接受客户端改写 input，不返回/持久化 `updatedPermissions`。
- 原生 Bash 写入在用户批准前没有执行，批准后才产生标记；拒绝和停止均不产生标记。重复请求只显示一张卡；取消、超时、轮次结束、进程退出关闭卡，迟到决策无法复活权限。
- UI 审批 id 包含实例随机 session 前缀；即使两个实例收到相同原始 request_id 也无法相互批准。
- 完整审批 JSON 包含 input、描述和 blocked_path，上限 8 KiB；超长、敏感数据或无法安全展示时直接拒绝，不提供截断后的批准入口。额外选择问答、退出计划模式/工作区切换等当前接口不能准确回答的交互会拒绝。未知控制交互返回协议 error 并停止，不猜测或自动回答。
- 停止先拒绝待办、发送 interrupt、关闭 stdin，再升级 SIGTERM/SIGKILL；Linux/macOS 独立进程组也会清理后代。Windows 只使用 Node child.kill，未宣称 Windows 进程树行为已在本环境验证。
- 不持久化环境或凭据。仅为精确脱敏短暂保留传入环境的敏感值，退出时清空引用；不读取凭据文件。还屏蔽常见密钥、Bearer、凭据赋值、私钥和 URL 凭据。跨消息拼接形成凭据时停止转发，避免补全泄露。原始错误不展示；固定诊断仅来自结构化字段。
- 单行协议最多 1 MiB；输入最多 32 KiB；每轮可见输出最多 128 KiB；原始可见缓存最多 256 KiB；消息/权限请求最多 8192 个；审批最多并发 16 个，120 秒未决定即拒绝。

## 信任与已有授权边界

`-p` 是真实 CLI stdio 所需模式，其自身不等价于交互式工作区 trust。适配器不添加跳过信任或自动授权标志，且固定使用：

```text
--print --input-format stream-json --output-format stream-json --verbose
--permission-prompt-tool stdio --permission-mode manual
--setting-sources user --strict-mcp-config
--settings {"disableAllHooks":true}
--no-session-persistence --session-id <每实例随机UUID>
```

真实测试放置的项目/本地/user hooks 和项目/user MCP 陷阱均未启动；用户 settings 内的合成 API 路由仍正常生效。不会使用 `--bare` 丢失订阅登录，也不覆写用户代理或模型路由。组织强制策略仍由 CLI 自身实施，本适配器不是系统沙箱。

**不能承诺所有工具都逐项审批。** CLI 内建免询问操作及用户/组织已有允许规则仍由 CLI 判断。原生测试已验证：用户级 `permissions.allow:["Write"]` 下，Write 可以无需 host 审批完成。这是用户既有授权，而非适配器授予新权限。相反，窄 Bash 规则并不必然允许重定向写文件；CLI 仍可能请求文件路径许可。适配器从不添加允许规则，也不修改用户权限配置。

额外参数采用白名单：可配置 `--model`、`--effort`、`--fallback-model`、`--max-budget-usd`，及已解析的 Node + 真实 JS 入口。会话恢复、配置/MCP/插件加载、工具列表、自动权限或 stdio 协议替换等参数明确拒绝。

## 认证对接

`api_error:no_credential` 仅证明 CLI 没找到当前可用凭据，不证明必须官方登录；触发 onLogin，由 Workbench 展示官方登录或 CC Switch/第三方配置选项，并允许取消。固定文案明确这一点。

结构化 `error:authentication_failed` 不触发 onLogin。真实固定 401/403 只产生安全的服务认证/权限通知，不显示 raw error 或供应商秘密。`api_error_status` 的 401/402/403/429/5xx、`api_error_type:billing_error` 与明确轮次/预算 subtype 有固定原因提示。普通 assistant 文本、stderr、任意包含 login/approve 的字符串不会被猜成登录或审批；result 即使 subtype=success，is_error=true 仍按失败处理。

产品源码最终 SHA-256：`9cd5f0d9d4f0bf5ad23e831ba09435c68eed5fba234e5e42187e27b854a06cac`。产品源已锁定，请以当前源码重新构建，不复用旧构建。
