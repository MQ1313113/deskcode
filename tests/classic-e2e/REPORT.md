# 经典版端到端冒烟报告

**结果：通过。** 2026-12-04 在 Linux 隔离环境实际运行，测试对象为基于 v0.3.7 经典界面迁移的 **DeskCodeClassicPreview 0.4.2-preview.1**，Electron 45.5.0、官方 Claude Code CLI 2.1.335。最终状态 `/tmp/dc-classic/e2e.done` 为 `pass`。

这是**真实产品窗口 / preload / 自写引擎和传输 / 官方独立 CLI / 回环固定响应**的端到端验证，不是真实供应商账号登录，也不是模型质量或跨平台安装验证。

## 实测结果

| 链路 | 实际结果 | 证据目录 |
|---|---|---|
| 独立手写 CLI 驱动＋官方 CLI | 通过：完整首回复、同会话跟进、真实允许/拒绝协议与安全文件副作用 | `/tmp/dc-classic/runs/cli-qLJXSq` |
| 真实经典产品＋官方 CLI | 主阶段 14 项检查通过；真实第二 Electron 进程恢复四任务和结构化历史；退出 0 | `/tmp/dc-classic/runs/official-JYtWZW` |
| 可选自写合成 CLI 夹具 | 主阶段与真正重启均通过；明确非官方、不执行原生 MCP | `/tmp/dc-classic/runs/fixture-p8vqw8` |
| 测试架构独立自检 | 3/3 通过；不依赖 typecheck/build | `/tmp/dc-classic/e2e-harness-selftest-final.log` |

完整机器可读结果见 [三条链路汇总](evidence/e2e-results.json)。官方轮 [主阶段结果](evidence/summary.json)、[重启结果](evidence/restart-summary.json) 和 [快照不变校验](evidence/snapshot-integrity.json) 均为通过。

## 官方链路覆盖

首次空白 HOME/userData 的经典首页，不选项目直接在可见输入框发送，自动在隔离 HOME 的「DeskCode 经典工作区」创建任务专属子目录并收到完整回复。随后经可见项目对话框添加本轮 project-a，在经典 composer 发首条消息，再在同一个任务跟进；首条完整回复和跟进均出现在真实时间线与持久历史。

经典审批真实显示完整合成命令及“允许一次 / 拒绝”。等待决定期间文件始终不存在；两步“拒绝→确认拒绝”后 deny-marker 不存在；“允许一次”后 allow-marker 实际存在。不是把文字里出现“允许”当作授权。网关记录中拒绝工具结果为 `is_error=true`，允许结果成功，且每项仅有一次 `perm:respond`。

官方 CLI 经原生本地工具桥调用 `show_file`，真实 preload `files:preview` 读取本轮 Markdown，并在内置预览窗格显示 `CLASSIC_NATIVE_PREVIEW`。随后原生 `service_add` 触发经典服务审批卡，实际点击“只添加，不启动”；真实服务面板显示未启动，状态为 idle，合成命令副作用文件不存在，没有调用服务 start/restart。

真实点击“复制终端续聊命令”，验证新 `tasks:copyResume` 返回正确工作目录，隔离 Xvfb 剪贴板实际写入 `claude --resume UUID`；没有打开终端或执行接续命令。真实打开设置、环境检测及服务面板，不触发默认登录、安装、服务执行或模型请求。

project-a 的第二任务使用不同专属目录、没有第一任务的跟进内容；project-b 的独立任务不含 project-a 历史。加上自动工作区任务，共四任务。应用真正退出，再用同一隔离 userData 启动第二个 Electron 进程，经侧栏逐个打开；四任务 cwd/项目归属保留，重启前后结构化历史完全一致，时间线内容可见。官方轮主阶段 **520** 个输入事件、重启阶段 **4** 个事件全部 `isTrusted=true`。

## 截图

官方最终轮共 23 张原始截图，均在 `official-JYtWZW/logs/`。截图等待两次绘制帧和额外 100ms 后采集；已人工核对关键画面。

[经典空白首页](evidence/01-classic-home.png) · [未选目录首发](evidence/02-quick-no-directory.png) · [完整首回复](evidence/03-first-reply.png) · [同任务跟进](evidence/04-followup.png)

![真实经典审批卡](evidence/05-allow-pending.png)

[两步拒绝待处理画面](evidence/05-deny-pending.png) · [原生文件预览](evidence/08-native-preview-content.png) · [服务添加待审批](evidence/09-service-add-pending.png) · [服务已登记但未启动](evidence/11-service-panel.png) · [来源环境检测](evidence/11-source-environment.png)

![真实第二进程恢复的经典时间线与项目任务侧栏](evidence/21-restart-8f8b75e9.png)

## 隔离、鉴权与完整性

使用 `unshare` 的网络/用户/PID/挂载命名空间，仅启用回环；实际外部连接断言为 `ENETUNREACH`。真实 `/home`、`/root` 及全局 Claude 配置入口隐藏，所有 HOME、XDG、Claude 配置、userData、Chromium 与临时文件在本轮目录，启动环境不继承真实密钥或代理。初始 HOME 和 userData 均为空；见 [隔离断言](evidence/isolation.json)。没有真实外部联网或付费调用。

原生官方 CLI 在未注入合成令牌时返回 `loggedIn=false`、`authMethod=none`、退出 1，见 [原生无凭据鉴权状态](evidence/native-auth-status.json)。另一次不发送 user 消息的官方 initialize 确认 hooks 已应用、失败阻断能力受支持，并返回 5 个模型条目、44 条命令。之后的合成回环 token 只用于本地固定响应，**不能解释为真实登录成功**。界面里按固定 usage 展示的估算金额不是实际计费。

仅写 `tests/classic-e2e/` 和本轮 `/tmp/dc-classic/` 测试证据；没有构建共享 out、修改生产源码或 package、提交 Git。收到父任务 build.ready 后才复制冻结产物，原始快照 package/out 不改。运行后快照 SHA 不变，父任务 build.ready 五项校验仍全部通过。冻结主进程 SHA-256 为 `da10ddb42ebe6cd9f22c98acd06f2722172ec15990600fb666fc4a90af427918`。

## 修正记录与未测边界

最初两次官方轮分别暴露驱动误点被预览覆盖的 topbar 关闭入口、Electron 45 异步剪贴板读取未 await；只修测试。之后人工截图复核发现一张重启旧帧，增加绘制同步并重新跑完整官方链路，交付本报告链接的最终轮。

可选夹具先后被严格版本外形、匿名脚本自动发现限制、缺少工具桥/hooks 策略握手字段正确拒绝；最终通过真实设置显式选择并补齐合成协议。未降低任何生产安全检查，合成握手不算真实工具证据。详细时序和所有失败目录保留在 测试状态记录。

未测真实 OAuth/CC Switch 账号、真实供应商模型、重启后再次实际发送并恢复 CLI 对话、完整恶意跨任务写入防护、macOS/Windows 安装运行；本报告不宣称这些通过。目录/历史隔离检查也不是操作系统级恶意代码沙箱认证。

## 复现

```bash
cd /home/ubuntu/deskcode-classic
node --test tests/classic-e2e/harness.test.cjs
node tests/classic-e2e/run.cjs cli
test -f /tmp/dc-classic/build.ready
sha256sum -c /tmp/dc-classic/build.ready
node tests/classic-e2e/run.cjs official
node tests/classic-e2e/run.cjs fixture  # 可选，明确非官方夹具
node tests/classic-e2e/collect.cjs      # 汇总最新三轮并写 e2e.done
```

具体环境覆盖、启动边界与证据文件结构见 [运行说明](README.md)。各轮都有有限超时，结束后清理本轮 Xvfb 和 namespace 内进程。
