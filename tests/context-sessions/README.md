# 上下文与会话恢复独立验收

只新增本目录的测试，不修改应用源码、其他测试、依赖或正式 `out/`，不提交。使用 `tests/permissions-classic/legacy-sdk-*` 和 `tests/effort/` 相同的生产 Electron main/preload/renderer 执行链。

## 运行

```bash
node tests/context-sessions/run.mjs --check
xvfb-run -a node tests/context-sessions/run.mjs --probe
xvfb-run -a node tests/context-sessions/run.mjs
# 希望保留各阶段更多失败证据时：
xvfb-run -a node tests/context-sessions/run.mjs --keep-going
```

`--check` 只校验测试脚本语法，不代表产品通过。`--probe` 只执行官方 SDK/CLI 的原生能力探针，不代表 `engine` 恢复实现通过。默认运行按顺序执行 `probe`、`primary`、`restart`；`restart` 是共享隔离 HOME/userData 的另一个独立 Electron 进程。没有完整的主阶段持久化夹具时不运行重启阶段。

生产接口未实现时，主阶段会明确失败为 `Not implemented`，不会伪造接口或把缺失能力跳过后报成功。新建任务、回复、列表、历史、权限决定走真实产品 IPC；上下文、压缩和恢复调用约定的生产导出：

```ts
contextUsage(taskId: string, full?: boolean): Promise<ContextInfo | null>
compactTask(taskId: string, focus: string): Promise<{ ok: boolean; error?: string }>
recoverTask(taskId: string, kind: 'fork' | 'fresh', expectedSessionId: string): Promise<{ ok: boolean; error?: string }>
```

## 真实执行链与隔离

独立构建使用仓库现有 Electron 和官方 `@anthropic-ai/claude-agent-sdk` 0.3.332，以及已安装的官方 Linux x64 原生 CLI。CLI 二进制 SHA256 锁定为 `a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026`。测试不下载依赖、不替换 `sdk.query`、`forkSession`、`getContextUsage` 或 CLI，也不模拟持久化会话。

运行器通过 `unshare --user --map-current-user --net --keep-caps` 启动一个**只有回环网卡**的网络命名空间，保留能力仅用于启用回环网卡。随后以 `setpriv` 清除能力并设置 no-new-privileges，启动非 root UID 的 Electron，避免官方 CLI 的 root/危险权限标志安全限制。假模型也在该命名空间中仅监听 `127.0.0.1`。Electron 和所有原生 CLI 子进程继承该网络命名空间，无法通过其他网卡访问外部模型。`unshare`/`ip`/`setpriv` 不可用或隔离验证失败时立即失败，没有弱隔离回退。需要 Linux 用户/网络命名空间支持和现有 `xvfb-run`；不安装系统工具。

独立 HOME、Claude 配置、项目、userData、Chromium 缓存、TMPDIR 和报告均位于 `/tmp/dc0314/sdk/context-sessions-*`。云凭据环境变量被清除，仅注入明确无效的本地假 API Key；禁用遥测和非必要流量，非回环代理指向本机拒绝端口。登录 shell 不读取宿主配置。Chromium 额外阻断非回环 URL。只跳过环境安装检测，不跳过真实模型能力发现或任务校验。

测试构建只附加只读 runtime/options 观察导出；不会落盘到生产源码。`getContext` 的证据来自实际 SDK 控制接口，压缩的证据是实际 `compact_boundary` 和异步 `result`，fork 的证据是官方 SDK 生成的新 JSONL、重映射 UUID 和后续请求的对话内容。假模型返回最小 Anthropic SSE；真实原生压缩请求返回带 `CTX_LOCAL_SUMMARY` 的摘要，慢响应为忙时/重复提交测试留出窗口。

## 覆盖

- 创建任务与回复：真实 CLI 成功结果、原始请求中的模型/推理参数、首条输入不重发。
- `getContext` 的 summary/full：原生 used/max/percent/auto、活动 sessionId；count 按当前实现表示压缩次数，初始为 0，两次手动压缩后分别为 1/2。仅允许 token-count 请求，不生成模型回答。未知任务返回 null。
- 手动空 focus 和自定义 focus 的原生 `/compact`：提交后立即返回、异步结果、真实 manual 边界、focus 实际进入摘要请求；压缩期间重复压缩、发送和恢复拒绝。
- 在途慢消息和真实待批准 Write：压缩/fork/fresh 拒绝，元数据不变、不追加请求、不替用户批准、不修改物理文件。
- 非法 focus/恢复参数原子拒绝；真实模型 HTTP 失败可见，查询列表/历史/context 不自动恢复、不重发，显式后续消息仍可继续。
- 一次性真实 HTTP 403 JSON：使用给定反滥用文案与两个 request ID，检查官方 CLI 的真实 assistant/result、旧历史可读、原任务内静默 fork；不手动重试失败输入。
- 真实 fork 与后续对话：官方新会话文件、UUID 重映射、旧上下文进入新请求、旧会话文件不被追加。
- fresh 与后续对话：切换不请求模型；新会话 ID 绑定，`sessionPending` 正确持久化/清除，旧用户和助手对话及压缩摘要不进入新请求。
- 稳定任务 ID/标题/目录/权限/记忆/模型/推理/项目/置顶属性不变；任务记忆目录及物理文件不变；旧历史可通过产品历史接口查到，含 `type: 'desk_session'` 分隔。
- 同一个 expectedSessionId 的两次并发恢复仅一次成功；过期 expectedSessionId 拒绝且不变更元数据、不请求模型。
- SDK 子会话不以重复任务出现在列表，活动会话不会改变应用任务 ID。
- 独立 Electron 重启后 fork、已对话 fresh、尚未发送 fresh 三类绑定仍在；列表/历史/context 查询不重发输入，下一条真实对话使用保存的新会话 ID，fresh 不携带旧对话。

## 报告与磁盘

`/tmp/dc0314/sdk/context-sessions-latest` 保存最近一次运行目录。主要证据位于该目录的 `reports/`：`environment.json`、`requests.jsonl`、`*-events.jsonl`、`*-summary.json`、`run-result.json`、前后源码 SHA256 和重启夹具。

403 用例另外输出 `responses.jsonl`、`risk403-sample.json` 和 `risk403-native-source.jsonl`。样本包括真实 SDK assistant/result、产品历史、切换前后任务元数据、真实 HTTP 请求与原始 403 JSON；原生 source JSONL 可作为旧历史升级卡片的来源证据。返回 403 仅一次，没有伪造 SDK 消息或向应用注入错误事件。

普通 400 失败用例允许官方 CLI 在同一次输入内执行自己的内部传输/参数重试，记录 `official-cli-error-transport-retries` 事件；它仍严格验证应用仅发送一次输入、收到一次结果，以及结果后查看/恢复/显式继续不重发旧消息。正常文本输入仍要求真实请求仅一次。

原生 `q.close()` 之后 CLI 可能继续刷新本地计费元数据，旧会话 SHA256 快照在连续稳定落盘之后才采集，避免把合法的关闭收尾当作新会话污染。原子拒绝比较不包含只读统计缓存 `contextSnapshot`，但仍完整比较任务配置、会话链、绑定、状态和其它元数据；重启夹具按 JSON 对不存在的字段保持一致。

运行前至少要求 160 MiB 空闲；请求日志限制 24 MiB、每阶段事件日志限制 12 MiB、每阶段终端日志限制 2 MiB；运行结束仅删除**本次运行**的构建、Chromium 和临时缓存，保留报告、官方历史和持久化数据。不复制 384 MiB CLI，不删除其他人或旧测试的文件。源码/正式构建/依赖清单运行期间被其他实现者修改时，最终结果标记 `sourceChangedDuringRun: true`，不能宣称当前源码通过，需稳定后重跑。

这些测试验证客户端原生会话操作、参数、历史和请求隔离，不保证真实供应商的收费、token 计费、压缩质量或推理质量。Linux 独立 Electron 验收也不替代 Windows/macOS 验收或界面点击测试。
