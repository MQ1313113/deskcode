# 推理强度后端独立验收

本目录不修改产品源码，不提交、不发布。所有运行时、独立构建和报告写入 `/tmp/dc0311/qa/`，不覆盖正式 `out/` 或其他测试目录。

## 运行

```bash
node tests/effort/run.mjs --check
node tests/effort/sdk-probe.mjs
xvfb-run -a node tests/effort/run.mjs --keep-going
```

`--check` 只做脚本语法检查，不宣称行为通过。集成运行前会完整构建真实产品到独立临时目录；源码 SHA256 记录在每次报告中。运行期间源码变化时，即使用例成功也不宣称当前源码通过，需重跑。

`/tmp/dc0311/qa/probe-latest` 与 `integration-latest` 指向最近一次各自运行。每次使用新的子目录，旧证据不会覆盖。

## 实际执行链

集成套件使用真实 Electron、原产品 main/preload/renderer、原任务和模型 IPC、锁定官方 SDK 0.3.332、本机已安装官方 Linux x64 原生 CLI 2.1.332。未替换 `sdk.query` 或任务操作。测试构建仅附加只读 runtime/options 观察导出。跳过环境安装检查，不跳过模型能力发现或任务检查。

本机 PATH 没有独立系统 claude。测试明确使用仓库现有 `claude-agent-sdk-linux-x64/claude`；二进制 SHA256 锁定为 `a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026`，不是假 CLI。

模型服务是仅监听 `127.0.0.1` 的 HTTP 回环假模型。它记录真实 CLI 发出的原始 JSON 请求，并返回最小 Anthropic SSE 文本响应。故障夹具会给当前消息返回 400；慢请求延时用于在途输入隔离。测试从响应中不伪造 effort 成功证据，实际断言来自请求体 `output_config.effort`。

## 隔离

测试使用独立 HOME、Claude 设置、项目、userData、Chromium 缓存与日志。所有云凭据相关环境变量被移除，随后仅注入明确无效的本地假 API Key。禁用非必要流量和遥测；非回环代理指向本机拒绝端口；Chromium 和 Electron Node 非回环网络请求被拦截。登录 shell 被限制为无配置文件的隔离 shell。

## 覆盖与边界

SDK 探针对照 `getSettings().applied.effort` 与实际模型请求，覆盖当前模型五档、旧模型不支持档的降级、默认继承、同会话 null 重置、环境 low/unset 与显式 high 冲突，以及选择不触发模型请求。

产品套件覆盖能力发现不触发请求、默认不注入 SDK effort、五档实传、已有任务后续修改与恢复默认、任务隔离、运行中保存下条配置而不修改在途输入、提前发送拒绝、非法/不支持档失败、切换不支持模型清值、真实 HTTP 模型失败可见，以及独立 Electron 进程重启后的恢复。环境冲突阶段检查显式发送在入队前失败，再切回默认验证继承。

本测试证明客户端向回环网关实际发送了什么，以及产品 IPC 的返回和持久化行为。真实 Anthropic/其他网关是否支持、接受或兑现这些字段，以及模型推理质量，不在无付费本地测试的保证范围内。Linux Electron 结果也不替代 Windows/macOS 原生验收。
