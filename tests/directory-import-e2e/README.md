# 真实 Electron 目录导入端到端测试

本目录仅包含测试，不修改产品源码、版本、共享 `out/`，不执行构建、不提交 Git。测试启动父代理最终构建产物的逐字节独立快照，实际执行 Electron 主进程、生产 renderer、生产隔离 preload、IPC 权限检查和磁盘存储。唯一替换产品行为的地方是原生目录选择器：返回专用临时测试目录或取消。不会用 mock renderer / mock store / 假 preload 代替端到端链路。

## 运行

父代理应先完成最终 `npm run build`，再创建 `/tmp/deskcode-dir5-final-built`。测试自己绝不构建共享 `out/`。

```sh
cd /home/ubuntu/deskcode
node tests/directory-import-e2e/run.cjs --wait
```

不传 `--wait` 时，如最终构建标志不存在则立即失败。等待最多 45 分钟，并每 10 秒输出进度。依赖仓库已安装的 Electron、系统 `unshare`、挂载命名空间、`Xvfb` 和 `ip`；隔离能力缺失时失败，不降级为读取真实用户目录。每次运行最长为两个 180 秒的 Electron 进程。

## 隔离与真实性

每次运行在 `/tmp/deskcode-dir5-qa/run-*` 创建全新的 HOME、userData、Chromium 会话、XDG 路径和合成 fixture。`unshare -Urnmpf` 创建用户、网络、挂载和进程命名空间；真实 `/home` 与 `/root` 用空 tmpfs 隐藏，只启用回环网络并验证外网连接返回 `ENETUNREACH`。环境变量采用白名单，不继承真实凭据。只读挂载 Node 与 Electron 运行依赖。不会读取真实项目、旧对话、登录数据或发出付费调用。

测试使用 `webContents.sendInputEvent` 发送原生鼠标/键盘事件；旁路记录 DOM `isTrusted`，不通过 `element.click()` 或替换 API 来伪造确认。renderer 脚本执行仅用于观察 DOM、调用真实只读 `window.desk.list()`，以及一个明确标注的**补充后端幂等性测试**：在 UI 已阻止重复选择后，通过真实 preload 的 `confirmDirectoryImport` 再确认相同目录，验证主进程依然不会新增记录。首次成功导入必须由实际 UI 确认按钮触发。

产品加载前对 `ipcMain.handle`、Node 文件读取 API 与 `child_process` 安装透明观察器，原始参数、执行和返回值不变。除原生目录选择器外，不改写产品行为。真实的 preload 仍使用 sandbox、contextIsolation，renderer 仍通过生产主进程的本地 file sender 验证。

## 合成目录与覆盖

fixture 包含 `.git` 标志项目、`package.json` 标志项目、现有 `deskcode-task-<uuid>` 目录、无代码清单但直接包含 UUID 任务的普通父目录、普通项目子目录、普通独立目录、源文件、多个 `.claude/projects/synthetic-session.jsonl` 旧聊天样例、指向外部目录的符号链接，以及 `node_modules`、`vendor` 依赖树。全部数据是测试专用合成文本，无真实对话或账号。

1. 进入导入弹窗时无选择，确认按钮禁用；向禁用按钮发送真实点击也不能发起确认 IPC。
2. 原生选择器取消不新增记录。扫描不自动勾选；选中后取消整个预览也不新增，磁盘索引字节不变。
3. `.git` / `package.json` 显示为项目，`deskcode-task-<uuid>` 显示为任务；普通目录必须明确选择“任务”或“项目”，改类型不自动勾选。
4. 任务预览显示项目归属；首次 UI 确认导入两个任务、两个明确选择的项目及任务必需的父项目，最终共三个项目、两个任务。侧边栏父子关系、目录提示、真实磁盘 cwd 和存储索引一致。
5. 旧聊天目录、依赖目录及外部链接目标不进入候选。
6. 重复扫描标记已导入，不自动勾选，UI 无选择不能确认；补充真实 IPC 重复确认返回新增零，记录 ID、归属和数量不变。
7. 完整退出 Electron，再用同一独立 userData 启动**第二个 Electron 进程**，验证侧边栏、原 ID、项目任务归属和磁盘记录仍在。
8. 导入任务持久化为 `stopped`；无新任务创建、CLI 对话、登录、shell 或服务启动 IPC。产品首页原有的 `--version` 发现行为单独归类，不能误称为导入发起聊天；断言不存在其他产品 Node 子进程，并保留版本探测计数。HOME 始终为空，不自动创建 `DeskCode 工作区`。
9. 父测试进程在产品启动前和两个 Electron 进程退出后对 fixture 全树取文件 SHA-256、符号链接目标和目录结构快照，比较源文件、旧聊天样例、外部树和原目录无变化；没有额外任务工作目录。

## “未读取旧聊天”的验证边界

`audit.cjs` 在实际主进程产品加载前旁路观察 `node:fs` 的 `readFile` / `readFileSync` / `open` / `openSync` / `createReadStream` 与 `node:fs/promises` 的 `readFile` / `open`，记录任何针对合成 `.claude` 路径的内容打开或读取。测试断言观测次数为零；目录列举独立记录，不把列举名字误称为读取聊天内容。所有方法都真正执行原方法，没有用权限错误或假返回掩盖读取。

这一结论仅覆盖本次真实产品主进程上述 Node API 与合成样例，**不声称是内核 syscall 全覆盖证明**。测试 harness 自身在产品外取合成 fixture 哈希属于完整性取证，不属于产品导入器读取旧聊天。不会访问真实旧聊天来验证此结论。

## 证据

主目录 `/tmp/deskcode-dir5-qa/latest.txt` 指向本次运行。每次运行保存：

- `manifest.json`：独立路径、版本、最终构建标志及隔离方式。
- `final-out-sha256.json`：每个实际受测最终 `out/` 文件的 SHA-256，用于与打包输入对照。测试前后同时比对共享最终 out 与受测副本，任何差异均失败。
- `import-summary.json`、`reopen-summary.json`：分阶段检查清单与失败栈。
- `import-ipc-audit.json`、`reopen-ipc-audit.json`：真实主进程通道、参数与响应。
- `*-fs-process-audit.json`、`logs/*-audit.jsonl`：文件 API 与子进程旁路证据。
- `*-trusted-input.json`：原生输入事件可信度。
- `import-preview.json`、`import-selected-preview-dom.json`、各阶段 `*-list.json` / `*-disk.json`：预览、实际归属、sidebar 数据及磁盘记录。
- `fixtures-before.json`、`fixtures-after.json`、`parent-audit.json`：原树完整性与 out 未改动证据。
- `logs/*.png` 与 `logs/*.html`：无选择、选中、确认成功、重复导入、重开 sidebar，以及失败现场。
- `logs/console.txt`、`exit.json`：完整运行日志和最终退出状态。

目录内只有测试文件；它们不会更改产品源码或打包元信息。共享 `out/` 与版本文件只读，测试用临时副本的 `package.json.main` 指向 harness 入口，以便在产品加载前装配原生选择器和观察器；原始包元信息另存留证，生产 out 文件不作任何变换。
