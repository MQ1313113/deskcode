# 正式当前版本桌面旧会话升级黑盒验收

本测试从 package.json 读取当前版本（0.4.3），只写自身隔离目录和 `/tmp/dc043/desktop-runs/`，不构建、不提交、不修改生产代码。官方 CLI 的对话与落盘、正式 renderer/preload/main、可信鼠标键盘输入和第二个 Electron 进程均为真实执行；本地模型网关仅提供合成固定 SSE，并记录合成请求消息正文。

**历史证据不改写：**本目录 `REPORT.md` 与 `evidence/` 保留的是 0.4.2 既有验收；本版适配未执行正式桌面续聊，不得把旧截图、旧 PASS 或 `/tmp/dc042` 结果当作 0.4.3 新模式或续聊已验证。当前功能的新权限模式须由主代理另测。

## 运行

```sh
# 不依赖生产 out：先验证真实 CLI 的旧会话落盘与真实旧 store 索引生成
node tests/stable-desktop-upgrade/run.cjs prepare

# 只接受打包代理生成的正式构建；缺失时拒绝，不回退经典预览 out
node tests/stable-desktop-upgrade/run.cjs official

# 最多等十八分钟出现正式标记，再执行以上正式验收
bash tests/stable-desktop-upgrade/wait-ready.sh
```

正式模式调用 `scripts/classic-build-state.mjs` 的 `requireFreshBuild` 检查本版 `/tmp/dc043/build.ready`：必须包含完整 out 文件集合及 SHA-256，构建晚于输入，版本为 `0.4.3`、包名为 `deskcode`。测试复制冻结的 out、package.json 和 resources，检查复制前后哈希以及结束时原工作树 out 哈希。依赖固定从本工作树 `/home/ubuntu/deskcode-classic/node_modules` 只读绑定，不能使用另一工作树依赖；不接受旧 0.4.2 或预览版标志。版本和许可路径均由当前包派生，不改历史 UUID 或旧 store 来源。

## 严格验收标准

1. `unshare -Urnmpf` 仅启动回环接口、隐藏真实 `/home` 和 `/root`，白名单环境变量、新 HOME / XDG / userData；证实外网 `ENETUNREACH`，无真实账号、凭据或外部模型 API。
2. 官方 CLI `2.1.335` 经回环网关返回合成旧问答，指定固定旧 UUID 和准确 cwd。不使用 `--no-session-persistence`，CLI 自行写出官方 JSONL；核实 user/assistant、sessionId、cwd 与文本，保存原始 JSONL 和 SHA-256。
3. 从本地 `v0.3.7` 标签提取真实 `store.ts`、`shared/types.ts`、`shared/files.ts`，仅做 TypeScript 类型去除及 import/export CommonJS 语法转换。通过原 `initStore/addProject/trustPath/upsertTaskMeta/flushStore` 生成六索引；Electron app.getPath 作为主机路径边界提供，未手写新格式索引。保存标签 commit 和源码哈希。旧 profile 不带 classic-history。
4. 在隔离 Xvfb 中运行真实 Electron 与正式冻结产品。通过真实 preload 只读取得任务/历史用作审计；所有用户操作使用 Electron `sendInputEvent`，断言 DOM `isTrusted`。不替换任务、历史、引擎或生产 IPC 业务逻辑。
5. 点击原任务，确认原问题与完整原回答在 timeline 可见；只打开旧历史不应请求模型。发送合成跟进，若出现目录信任卡则可见点击“信任并继续”。
6. 网关捕获的跟进请求必须按角色和先后顺序含旧 user 问题、完整旧 assistant 回复、新 user 跟进。仅看到原 UUID、旧标题或 UI 文字不算通过；固定网关即便回复成功也不能绕过请求正文断言。
7. 原任务四条新旧问答均可见、任务数恰好为一、无 tasks:create 调用。真正退出第一个 Electron，再用相同 profile 启动第二进程，完整结构化历史保持一致、四条仍可见、仍只有原 UUID/cwd，重开不请求模型。

## 证据

`/tmp/dc043/desktop-upgrade.result.json` 汇总当前结果；同目录 `desktop-latest-official.txt` 指向本次证据目录。目录内包括 `seed-summary.json`、旧源码与转换副本、`old-profile-before-upgrade/`、原 CLI transcript、正式 build provenance / SHA-256、`followup-context-proof.json`、`logs/gateway-followup.jsonl` 完整合成消息、可信事件、可见截图、两进程 history / tasks / IPC 审计及 `snapshot-integrity.json`。失败尽早写 `/tmp/dc043/desktop-issue.txt`，必须再区分测试驱动问题与产品缺陷。历史 `/tmp/dc042`、本目录 REPORT 与 evidence 只证明当年的 0.4.2。

## 边界

这验证 Linux namespace 中的真实 Electron 桌面对话升级路径，而不是原生 Windows/macOS 安装、自动更新器替换、真实账号登录、外部供应商兼容性或模型回答质量。旧索引由标签源码实际执行构造，不是启动整套旧 GUI；旧对话本身由真实官方 CLI 生成，而非手写 JSONL。Electron 使用冻结生产 bundle，但作为测试启动包运行，不能据此声称验证了最终 macOS/Windows 安装包或 app.isPackaged 路径。
