# 单条站内信删除回归（基线 0.3.7）

所有测试、专用构建和报告均在 `tests/inbox-remove/`。不修改 `src/`，不写生产 `out/`，不安装依赖，不发布，不提交。请先由主代理恢复根项目 `node_modules`。

## 运行

```sh
# 只检查测试脚本语法，不代表行为通过
node tests/inbox-remove/run.mjs --check

# 真实 store + 临时磁盘文件，无桌面依赖
node tests/inbox-remove/run.mjs --store-only

# 首次：构建测试目录专用应用，运行 store 和真实 Electron
node tests/inbox-remove/run.mjs --build

# 无显示环境 Linux
xvfb-run -a node tests/inbox-remove/run.mjs --build

# 本沙箱若 Chromium 用户命名空间不可用，显式允许隔离测试进程使用 --no-sandbox
DC_INBOX_NO_SANDBOX=1 node tests/inbox-remove/run.mjs --build

# 复用已生成的测试专用构建（源码变化后应重新 --build）
DC_INBOX_NO_SANDBOX=1 node tests/inbox-remove/run.mjs --electron-only
```

`electron.vite.config.mjs` 使用产品实际 main、preload、renderer 源码，输出仅为 `.build/`。`store.test.cjs` 使用同一个项目 Rolldown 编译真实 store；不复制或重新实现通知删除逻辑。仅将 Electron 的 `app.getPath('userData')` 指向临时目录，并提供未加密的空凭据边界。不存在/重复 ID 允许返回任一布尔幂等结果，但必须不影响其他通知、不产生重复删除日志；空 ID 必须返回 `false`。

## 覆盖

Store 测试验证精确单项删除、全 kind/已读/未读/强弱/已处理/已取消状态、任务不存在、服务异常待处理 1→0、任务元数据/产出/其他审批记录不被改动、真实原子 JSON 落盘、重新实例化不复活、实际 fs 写入与 rename 故障恢复，以及新增通知仍在防抖保存时删除不丢数据。

Electron 测试通过 `webContents.sendInputEvent` 发送 Chromium 原生鼠标/键盘输入，验证全部、未读、待处理三个标签的单条按钮、确认前取消、Escape、强提醒与侧栏计数 1→0、其他通知逐字段保留、Promise 布尔 API、真实 `notify:remove` IPC、操作记录文件和真实操作记录页面、renderer reload 和真正第二个 Electron 进程重启。

故障测试仅在指定案例中拦截 IPC 返回 `false`/抛错，或令真实 `fs.renameSync` 对通知文件抛 EACCES；验证消息及待处理计数仍在、可见失败反馈和成功重试。还覆盖慢 IPC 的非乐观删除/重复确认、删除前发出的延迟列表响应不把记录复活。

真实审批隔离夹具只在**测试构建**的 engine 模块追加 `__inboxSeedApproval` 导出，建立最小内存 Runtime，随后调用原始 `handleCanUse`。不会注入虚假审批结果，不 mock 权限判定/通知删除逻辑，不调用 SDK、CLI、模型或工具。删除审批/提问通知后直接检查真实引擎 pending map 与原 Promise 仍未解决，再使用真实 `perm:respond` IPC 显式拒绝，确认原请求仍可处理。该方法验证真实引擎处理，不声称启动过真实模型会话。

## 隔离与产物

每次运行创建临时 HOME、`.claude`、APPDATA、Chromium profile 和 `DESKCODE_USERDATA`；清除进程环境中的 token/secret/key、模型变量、代理配置；不读取登录 shell 配置；只允许本地文件协议，拒绝 Chromium 网络、Node TCP/DNS/fetch 和外部链接。环境检测/模型列表仅提供启动夹具，不干预被测通知或权限 IPC。Claude CLI 及探测被拒绝。结束或超时只终止本测试的 Electron 进程树，删除临时用户数据。

`artifacts/<时间>/` 保存 TAP、构建日志、两次 Electron 日志/结构化报告、IPC 事件、失败页面 HTML 和截图、删除日志与持久通知快照。成功截图包含故障保留态、服务待处理归零、操作记录、刷新前和重启后。`.build/` 和 `artifacts/` 已忽略，不应提交生成产物。
