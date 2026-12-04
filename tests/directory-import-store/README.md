# Directory import store regression

本目录只测试 `src/main/workbenchStore.ts` 的主进程目录导入。测试将 TypeScript 编译到独立 `os.tmpdir()`，以 VM 注入临时 `HOME/userData`，不构建、不读取也不写共享 `out/`。没有新运行时模块：异步目录 API 从既有 `node:fs` 的 `promises` 取得，原 store VM 的自定义 require 无须新映射。

## 运行

```sh
node --test tests/directory-import-store/store.test.cjs
node --test tests/quick-task/store.test.cjs

# 可选：保存 TAP 和完整文件树、文件内容 SHA256、I/O 记录证据。
mkdir -p /tmp/deskcode-dir5/store-evidence
DIRECTORY_IMPORT_EVIDENCE=/tmp/deskcode-dir5/store-evidence \
  node --test tests/directory-import-store/store.test.cjs \
  > /tmp/deskcode-dir5/store-evidence/tests.tap 2>&1
```

`source-integrity.json` 同时保存源目录导入前后完整文件树、每个普通文件字节数及 SHA256、文件树摘要和旧聊天目录的前后摘要；I/O 记录显示只检查目录及项目标志类型，不打开源内容或旧聊天。其它用例也对取消、导入、外链、重复确认和失败后的文件树作相等断言。证据是测试生成物，不提交临时目录。

## 精确扫描规则

扫描仅针对用户明确选择的绝对普通根，根本身列为项目候选，`parentProjectPath=null`；根已登记为任务且不是项目时，只列已有任务根，不把它隐式转换为项目。已有任一种角色的目录不转换角色。

最多展示 **256 行（包括根）**，所有根枚举和浅探测合计最多处理 **4096 个目录条目**。使用异步 `opendir`、32 条缓冲，每 16 个处理条目额外异步 `lstat` 让出事件循环；不生成无限子目录数组或无限 Promise。预算用尽而尚有扫描工作时返回 `truncated=true`，可明确选择更深的根重新预览。目录条目顺序由文件系统提供，不保证排序。`skipped` 包含不展示的文件、隐藏/跳过项及普通目录浅探测中不匹配规范任务名的子项，不是所有未访问后代的总数。

1. 根的直接子目录都可成为候选；规范 `deskcode-task-<UUID v4>` 子目录建议任务。
2. 已注册项目，或具有 `.git`（普通文件或目录）、`package.json`、`pyproject.toml`、`Cargo.toml`、`go.mod`、`pom.xml`、`build.gradle`、`build.gradle.kts`、`CMakeLists.txt`、`composer.json`、`Gemfile`、`mix.exs`、`Makefile` 普通文件标志的子目录建议项目。标志仅 `lstat`，不读内容、不跟标志链接。
3. 已识别的第一层项目再列其直属子目录，不继续第三层。普通子目录为 `folder`，只在用户明确选择项目/任务后导入。
4. 普通第一层目录额外做一次直属规范任务名浅探测：仅确实发现普通的 `deskcode-task-<UUID v4>` 子目录，才提升其为项目并列出这些任务；不枚举 `src/docs` 内部，不因它们存在而产生任务。用例覆盖 `集合/无标志设计甲/deskcode-task-UUID`、直接选设计甲、已注册无标志项目。
5. 普通根直属任务归根项目；识别项目下直属任务归那个项目。缺少已选任务的父项目时，在同一次原子索引写入中创建父项目；其它未勾文件夹不自动成为任务。已有任务保留实际原归属，不跨项目重复挂接。

隐藏组件、依赖/构建目录（如 `node_modules/vendor/venv/build/dist/out/target/coverage`）、敏感组件（如 `Library/AppData/credentials/secrets`）、系统目录、整个用户主目录、DeskCode userData 及其祖先、链接和非普通目录不扫描。拒绝 UNC、设备命名空间和 Windows alternate-data-stream 路径。用户的普通 `/Users/Alice/Work` 和 `C:\Users\Alice\Work` 可用。某个普通第一层目录可能被浅探测，探测仅为其直属目录条目，不读取文件；已跳过项不进入浅探测。

## 提交与原数据保护

主进程保有不透明预览 token 与行 ID 的路径映射，提交只接受 `{id,kind}`，拒绝额外路径字段、越界/重复 ID、不支持角色和返回行篡改。单活动预览，替代/取消/十分钟过期令旧预览失效。成功后 token 锁定已确认的规范化选项集合；同组重试新增数为零，不再次写入；改选必须重新预览。写失败未生成成功回执，可以重试。

既有索引路径原本已规范化，匹配时只使用该索引，不 `realpath` 探查未选项目、离线盘或用户其它目录。候选根规范化，Windows 路径键大小写不敏感。已有项目名、任务标题、ID 和记录不覆盖；新任务独立分配 UUID，状态为 `stopped`，不读取目录名中旧 UUID 的聊天，不自动开 shell。

预览记录去重的目录父链 `dev/ino/birthtimeMs`，保存项目标志类型/身份签名。发布预览及每次提交都复核全部已展示候选（包括未勾选项）、父链和 userData，检查链接/替换/重建/标志变化，异常 fail closed 并取消能力。提交复核最多 256 行，去重父链只检查一次，不按行重扫父链。配额及元数据大小检查先于写入；有新增时只调用一次原 `persist`，原子 rename 成功后才更新内存；幂等不写。没有任何源标记、新文件或目录创建。

## 验证边界

真实文件 I/O、链接替换、inode/父链身份、取消/重试/重开、配额、写失败回滚和有界大目录均在 Linux 临时目录验证；另用真实临时文件配合 Windows/macOS 路径适配器，验证 `/Users`、Windows 大小写和路径拒绝规则。这不是原生 NTFS/APFS 平台认证；原生 Windows junction/reparse point、APFS 大小写/Unicode、特殊文件系统和低速介质仍需平台实测。

安全复核使用 Node 可移植的 `lstat/realpath`，不是原生 `openat`/目录句柄事务。可检测预览和提交间的稳定替换；无法宣称对恶意进程在最后一次检查与文件系统操作的极短窗口中持续置换整个命名空间具备完全无竞态保证。源目录不写与旧聊天不读取不依赖任何源标记。
