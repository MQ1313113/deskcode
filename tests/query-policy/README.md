# queryConfirm 查询分类器单测

## 接口与执行

唯一公共接口位于 `src/main/queryPolicy.ts`，不依赖 SDK、Electron 或 engine。

```ts
export function classifyQueryTool(
  tool: string,
  input: Record<string, unknown>,
  scope: { cwd: string; attached: ReadonlyMap<string, boolean>; extraDir?: string }
): 'read' | 'ask' | 'deny'
```

在仓库根目录执行：

```sh
node tests/query-policy/run.mjs
```

运行器使用项目安装的 TypeScript CLI 独立、严格编译分类器，再运行 Node 纯策略单测。构建产物和所有测试资料仅位于本次自建临时目录，结束后清理；不启动 Electron、SDK、Git、终端脚本或外部服务器，不读取用户 home 内容，不修改生产 `out/`。

## 自动读取行为

仅精确匹配可信内置 `Read`、`NotebookRead`、`Glob`、`Grep`、`LS` 和当前项目的 `mcp__deskcode__service_list`、`mcp__deskcode__service_logs`。调用者必须保证工具来源可信，不可将外部 MCP 名称或只读 annotation 映射成这些名称。

项目目录、明确附加的普通文件或目录、客户端提供的额外授权目录可以形成范围。文件附件仅授权该文件，目录授权以目录边界匹配；词法路径与 `realpath` 必须同时归属于同一个授权根，文件必须存在、可读，不能是设备/FIFO 等特殊类型。最终为符号链接的授权根不自动形成范围。项目内指向项目外的符号链接不授权；指向项目内普通文件的链接可读取，递归查询则不猜测链接遍历行为。

正常用法例如 `Read {file_path:'src/main.ts'}`、`Read {file_path:'changes.diff'}`、`Read {file_path:'application.log'}`、`Grep {pattern:'query',path:'src',output_mode:'content'}`、`Glob {pattern:'src/**/*.ts'}`、内置项目日志 `service_logs {service:'api',lines:100}`。已有差异文本可自动读取；现有改动面板不变。

## 保守边界与真实限制

- **普通 Git、Bash、PowerShell 与所有终端命令始终询问**，包括 `git diff`、`git log`、`cat`、`ls`、`pwd` 等看似只读命令。网络、脚本、未知/外部工具也始终询问。不解析命令，不按照前缀自动放行。本版没有新增专用 Git 工具或对象库快照，未实现的 `git_diff`/`git_log` 名称仍询问。未来若需无弹窗 Git，应先设计独立可信只读执行器，而不是扩大普通终端白名单。
- 目录递归验证只枚举元数据，不读取文件内容；不依赖 `.gitignore`、Glob/Grep filter 或输出模式保证安全。含敏感路径、符号链接、硬链接、跨设备、特殊文件或权限不明的树询问。以 4,000 个条目、32 层、75 毫秒为检查预算；任何预算耗尽都询问。75 毫秒是检查点预算，不是对单次阻塞文件系统调用的硬实时保证。
- `Glob` 的固定字面前缀会缩小验证范围，`src/**/*.ts` 不扫描无关 `.git` 或 `node_modules`。`Read` 和对单个文件的 `Grep` 不递归。没有缓存安全结果，避免文件变更导致失效许可。普通项目根目录通常含 `.git`/`.env`；整库 `Grep` 或无固定前缀 `Glob` 因而可能询问，建议给 `path:'src'`，或模式使用明确子目录。`LS` 也采取递归保守验证，不假定其永远只列一层。
- `.env`、密钥/凭据文件、`.git`、`.ssh`、云凭据目录、Apple `Library`、Windows `AppData` 等敏感名称，即使明确附加也询问。敏感名称集合不是内容扫描器，不能辨识普通名字文件中的秘密；用户授权的普通代码/日志中也可能包含秘密，分类器不提供 DLP 保证。
- 磁盘根目录、home、公共临时根目录不能整体自动授权；本次创建的独立临时项目目录可以。内置服务工具不读磁盘，只读取执行端按当前项目归属筛选的客户端记录；它们的执行端仍须防跨项目读取。
- Windows 采用原生盘符、分隔符和大小写语义，拒绝 UNC、设备命名空间、ADS、盘符相对路径、保留设备名及尾随点/空格；`realpath` 返回 UNC/设备路径也拒绝。Apple/POSIX 不擅自折叠大小写或 Unicode，可处理 `/tmp` → `/private/tmp` 的父路径别名。Windows/Apple 是**合成文件系统语义单测**，并非原生操作系统集成运行。单靠 Node 元数据不能对未暴露 UNC 的映射卷/网络挂载作出完整本地介质证明。
- 路径元数据验证与 SDK 执行间仍有 TOCTOU；策略不是文件系统沙箱，不能防止恶意并发替换祖先目录/文件。engine 应紧邻执行重新分类，且不得通过 `allowedTools`、旧附件前缀规则或用户全局配置绕过。任何来源、范围、输入或只读语义不能确认时询问，控制字符文件路径为 `deny`。

测试覆盖精确工具白名单、未知 Git 与脚本、防词法前缀越界、单文件附件、目录附件、额外范围、外向/内向/悬空/循环符号链接、附加链接根、硬链接、敏感路径、递归泄漏、目录预算、Glob 缩窄、类型/参数异常、服务契约、Windows/Apple 语义及合成权限/跨设备/特殊文件。所有安全测试只使用本测试自建合成资源。
