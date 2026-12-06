# queryConfirm 任务权限真实验证

基线 DeskCode Classic 0.3.9；验证新任务档位 `queryConfirm`。菜单完整名称「查询自动允许，修改前确认」，输入框紧凑名称「查询放行，变更确认」。本目录独立构建，不改生产 `out/`、源代码、Git 配置或安装包，默认权限设置仍为 `default`。

## 一键复现

需要仓库依赖、Linux x64、Xvfb，以及本机官方 `@anthropic-ai/claude-agent-sdk` 0.3.332 随包 CLI 2.1.332。测试不安装或更新 CLI，不使用 PATH 中未知的 `claude`；版本与二进制 SHA-256 均锁定，变化必须人工审查测试锁。

```bash
cd /home/ubuntu/deskcode-classic
xvfb-run -a node tests/query-confirm/run.mjs
# 仅脚本语法，不宣称行为通过：
node tests/query-confirm/run.mjs --check
# 确认本目录已有最新独立构建时才使用：
xvfb-run -a node tests/query-confirm/run.mjs --no-build
# 当前发布流程授权的就绪标记；开始时清理旧标记，只在完整通过后写入：
xvfb-run -a node tests/query-confirm/run.mjs --mark-ready
```

构建写入 `.build/`，报告写入 `artifacts/<UTC时间>/`，临时资料写入 `.runtime/` 并于结束后清理；三者均由本目录 `.gitignore` 忽略。测试没有调用生产构建脚本。非零退出、缺总结、超时、任何用例失败或测试期间源哈希变化均不能算通过。`--check` 仅表示脚本可解析；`--no-build` 不保证现有构建对应当前源，正式验收必须完整构建。

## 产品真实链路

`main-entry.ts` 引入实际产品主进程；实际 preload、React renderer、任务创建/发送/档位切换和 `perm:respond` IPC 使用原实现。Electron 原生鼠标输入点击真实任务行、「允许一次」「拒绝」「确认拒绝」、服务卡和模式菜单，不替换权限状态或回包。独立构建插件只保留产品交给 **真实 `sdk.query`** 的原始 `options` 与 runtime 引用，不替换 SDK、CLI、分类器、hook 或决策函数。

实体文件用例由锁定的官方 CLI 真正执行 `Read`/`Edit`，不是脚本代改文件，也不以伪模型的文字冒充执行证据。核对 CLI 回传的 `tool_result` 含夹具原文，并逐次检查磁盘字节：Read 不问；Edit 先问；拒绝不变；允许前不变、允许后才变；同任务下一次仍询问。临时项目 `.claude/settings.json` 设置已有 `Edit`/`Bash` allow 规则，真实验证它们不能跳过编辑和删除前确认。删除命令仅针对本测试夹具，批准前存在，拒绝后仍存在。

服务新增经真实 SDK MCP 调用，参数 `start:false`：只添加定义，不让模型开启进程。验证内外层只问一次、严格服务卡只按原参数批准、真实 UI 回包不带 `updatedInput`、批准后服务无 PID。随后经真实**用户**服务 IPC 启动一次性 `printf qc-local-only` 生成本地 stdout 夹具，进程自行退出，不开端口或长驻服务。再让官方 SDK 分别调用 `service_list`/`service_logs`，在无额外用户 allow 规则时验证无确认卡，并检查实际工具结果包含服务名称、`status:` 与 `qc-local-only`。这项不再仅依据原始 hook 的 `continue` 宣称只读直通。

最后退出整个 Electron，启动独立 Electron 进程，从磁盘恢复任务并真正 SDK `resume`。恢复后继续是 `queryConfirm`，下一次 Edit 仍需确认，拒绝不改文件，不以同进程内存快照冒充恢复。

## 明确的模拟与补充范围

`fake-model.mjs` 只绑定 `127.0.0.1` 随机端口，是确定性 Messages API 脚本，只按 `QC_CASE` 返回工具调用/文字。它模拟**供应商模型响应**，不模拟 SDK、CLI、文件工具、产品 hooks、IPC 或 UI；没有调用大模型、真实供应商或真实账号。

原始 `options` 补充用例直接调用产品实际 `PreToolUse`/`canUseTool`，通过真实 IPC 决策，但不通过 CLI 执行对应工具。覆盖 Write、删除/改名命令、通用 Bash（即使 `cat` 也需询问）、服务 start/stop/restart、未知外部/未来工具，以及 Read/Glob/Grep/服务列表/日志只读路径。未知外部工具只是虚拟名字，不连接第三方。

多卡、伪造 `always`/`updatedInput`/`switchMode` 和缺失 preflight 凭证等路径用原始 hook 产生严格请求，真实 UI/IPC 处理；验证逐项一次批准、无「始终允许」和批量同意、后端不得因此写会话规则/替换输入/扩权，以及任务之间审批/档位互不污染。原始 hook 用例没有执行对应工具，不能据此宣称已证明每种平台命令或完整服务生命周期的副作用隔离。

环境检测和模型菜单 IPC 返回静态本地夹具，避免联网检测/安装；这些接口不参与权限决策。DOM 临时标记仅用于定位原生点击目标。只读服务工具处的 SDK shadowed 警告反映它们的应用级已知只读 allow 配置；通用修改工具仍由真实 preflight 强制守门，本测试已核对实际实体文件与未知工具边界，未把警告忽略成所有工具均安全。

## 隔离、证据与最终结果

使用专用临时 HOME、userData、Claude 设置、工作目录和 Chromium profile，清除继承的密钥/令牌/云厂商配置/代理/Node 注入变量，固定无效测试 API key。登录 shell 限制为无 profile/rc 的本地 shell，不读个人登录配置。禁用 CLI 非必要流量和遥测，非回环请求代理到不可用的本地端口；Electron/主进程拦截非回环网络与外部打开操作。这是有限本地回归，不攻击第三方，不读个人资料。

`environment.json` 记录 SDK/CLI 版本与 CLI SHA-256；`sdk-settings-contract.json` 是隔离环境调用真实 SDK 的设置返回合约；`fake-model.jsonl` 记录模型回合、真实工具结果和脚本化响应；`*-events.jsonl` 记录真实 IPC/产品广播/CLI 启动；`*-summary.json` 是逐项结果；失败保存实际页面 HTML/截图。所有动态报告在忽略目录，不应提交，其中只有测试夹具数据。

**最终完整运行：2026-12-06 UTC 15:23:42，10 项主阶段 + 1 项独立恢复阶段，共 11 项零失败。** 报告：`artifacts/2026-12-06T15-23-42-874Z/`，`run-result.json` 为 `success:true`。构建前后全 `src/` SHA-256 一致，见 `source-sha256.json`；对应结果已写 `/tmp/dc0310/qa-passed`，源再变化必须重跑。Linux x64 实测，不冒充 Windows/macOS 真机验证。

测试曾在实施中发现并推动修正 `assertQuerySettings` 未定义、误用 SDK 不存在的 `resolved.errors` 字段，以及 `service_list` 默认 MCP 路径仍询问的问题。最终复跑包含这些实际链路；早期失败不作为最终通过依据。未提交临时问题草稿，仅保留本说明和核心可复现脚本。
