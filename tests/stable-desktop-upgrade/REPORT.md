# 正式 0.4.2 旧桌面对话升级独立验收

**结论：PASS。** 2026-12-04 16:13（UTC+8）真实官方 CLI 2.1.335 → 真实旧 store 索引 → 冻结正式 0.4.2 Electron → 原任务跟进 → 退出后第二进程重开，完整通过。没有只凭 UI 文本或 UUID 下结论，已断言实际模型网关请求正文包含旧问答。

[旧会话实际接续证据](evidence/continuation.json)及下方截图均来自正式版测试。

## 验收结果

| 检查 | 实际结果 |
|---|---|
| 隔离与凭据 | `unshare -Urnmpf` 隐藏真实 HOME / root，回环以外无路由，连接外网为 ENETUNREACH；CLI 未登录；只使用合成令牌和回环 SSE |
| 官方 CLI | 本地官方独立二进制 2.1.335，真实首轮问答、成功 result |
| 旧会话落盘 | CLI 自行写 JSONL，不是手写 transcript；明确 session UUID `edc04237-3350-4367-8a42-000000000001`、原 cwd `…/work/legacy-project` |
| 旧项目任务索引 | 执行本地 v0.3.7 标签真实 store/types/files 去类型源码，以原 initStore/addProject/trustPath/upsertTaskMeta/flushStore 写六索引；未带 classic-history |
| 正式冻结构建 | 只接受 `/tmp/dc042/build.ready`，完整 out 文件集合 SHA-256 与 mtime 检查通过；版本 0.4.2、name deskcode / app name DeskCode |
| 依赖 | 本工作树 `/home/ubuntu/deskcode-classic/node_modules` 只读绑定，Electron 45.5.0 |
| 旧问答界面 | 点击原任务后，原问题和完整原回答实际可见，截图已目视复核；只展示历史时没有模型请求 |
| 信任卡 | 旧版 trusted 字符串没有自动升级为新版目录身份信任，实际显示卡片并通过可信点击“信任并继续” |
| 原任务跟进 | 可信输入发送跟进；仅有一次跟进模型请求，messages 严格按 user / assistant / user 顺序，索引 0 / 1 / 2 包含完整旧问题、旧回复和新问题 |
| 任务身份 | 发送仍为原 UUID/cwd，tasks:create 调用为 0；重开后 API 列表和磁盘 tasks.json 均仅一个原任务 |
| 真正退出重开 | 不同 Electron 主进程启动相同 profile，完整结构化历史与退出前逐字一致，四条新旧问答均可见，重开不请求模型 |
| 可信输入 | 主进程阶段记录 96 条、重开阶段 1 条可信 UI 事件，全部 isTrusted=true |
| 冻结完整性 | `snapshotUnchanged=true`、`sourceOutUnchanged=true` |

## 实际界面

升级后原问答真实可见：

![正式 0.4.2 打开旧任务，原问题与完整旧回答可见](evidence/02-old-question-answer-visible.png)

新目录身份信任重新确认：

![旧信任字符串不会静默放行，新版实际显示信任并继续卡片](evidence/03-reconfirm-legacy-trust.png)

第二个 Electron 进程重开后的新旧历史：

![退出重开后旧问题旧回答跟进和新回复同时可见且只有一个任务](evidence/21-restart-history.png)

## 非阻断观察

旧任务的迁移说明目前会以红色「任务异常中断」样式显示，即使原任务正常完成、已经成功续聊也可能保留。仅这一条说明不代表会话损坏；若有独立的命令或授权错误，请按该错误处理。

## 范围与边界

这是 Linux 无外网 namespace 中的真实 Electron 桌面 bundle 验收。旧 profile 索引由真实旧源码执行生成，Electron app.getPath 仅作为旧 store 主机路径边界供给；不是启动整套 v0.3.7 GUI。旧对话则完全由官方 CLI 真实生成并落盘。正式 out 保持逐字节不变，但由独立测试启动包以非 packaged 模式加载，故不声称验证原生 Windows/macOS 最终安装包、app.isPackaged 分支、更新器文件替换或 OS 签名。也不验证真实账号登录、外部模型 API 或回答质量；界面显示费用是 CLI 对合成 token 的本地计算，不代表真实付费调用。

重跑方法与完整断言规则见 [README.md](README.md)。
