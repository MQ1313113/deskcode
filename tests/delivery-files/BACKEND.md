# 0.3.20 交付文件后端离线回归

`backend.mjs` 使用真实源码验证显式交付清单。最终完整运行共 55 项，全部通过，无跳过或待办。首次运行发现的 5 项工具身份缺陷已通过源码修复：整个运行时保留已见工具身份，拒绝无效身份，不允许消费后重放或重新绑定下一轮。下文保留首次失败的复现证据，断言没有放宽。

## 运行命令

在仓库根目录运行：

```bash
node tests/delivery-files/backend.mjs
```

需要机器上已经安装的 TypeScript compiler API。工程当前的 TypeScript 7 主导出不含 `transpileModule`，运行器会继续查找 Node 同目录下已安装的兼容版本。也可以明确指定：

```bash
DESKCODE_TEST_TYPESCRIPT=/absolute/path/to/typescript \
  node tests/delivery-files/backend.mjs
```

运行器不安装依赖，也不调用 `npx`、`tsc`、构建工具或发布命令。语法检查命令：

```bash
node --check tests/delivery-files/backend.mjs
```

仅排查工具身份安全用例：

```bash
node --test --test-name-pattern='安全回归' tests/delivery-files/backend.mjs
```

以完整运行的退出码为验收依据。安全断言没有 `skip`、`TODO` 或允许失败标记。

## 实际执行的源码

| 源码 | 执行方式 |
| --- | --- |
| `src/shared/files.ts` | 整个模块转译后在 VM 执行，提供正式路径解析与规范化函数 |
| `src/shared/delivery-records.ts` | 整个模块转译后在 VM 执行，仅允许导入上述正式文件 helper |
| `src/main/taskTurns.ts` | 整个模块转译后在 VM 执行，使用正式输入轮次账本 |
| `src/main/engine.ts` | AST 提取正式 `publishFiles`、`showFile`、`runtimeActive`、`trackBackground`、`onMessage`、`toolKey` 和 `BG_STATUS`，转译后在 VM 执行 |
| `src/main/engine.ts` 的 `sdk.tool('publish_files', …)` | AST 提取实际异步 handler；直接执行回调，检查成功文本、空清单文本与 `isError` |
| `src/main/store.ts` | AST 提取正式 `getOutputs`、`addOutputs` 与 `setDeliveryOutputs`；仅替换 `outputsFile` 持久化边界 |
| `src/main/files.ts` | AST 提取实际 `isExistingFile`，使用临时目录中的真实文件及目录 |
| `src/main/taskdir.ts` | AST 提取正式 `memoryZoneOf` 及其闭包依赖；使用临时 DeskCode/Claude 记忆目录，并验证软链接记忆拒绝 |

提取器按声明名称核对完整性。没有复制业务算法，也不把生产函数改写为测试实现。`onMessage` 的交付工具事件走正式 `trackBackground`，旧 runtime 事件走正式入口保护。

测试不导入真实 engine 模块，不加载 Electron 或 SDK。VM 不提供 SDK `query`、网络客户端或子进程能力。模型请求、Claude CLI、登录凭据和真实用户数据均不参与。所有文件夹和文件通过 `mkdtemp` 创建，每个用例结束后递归删除。

`outputsFile` fake 会记录每次 `save()` 的 JSON 快照。测试据此检查记录、工具 ID 和空交付标记的持久化，并用快照重新创建 store fixture。这里不模拟真实 `JsonFile` 的防抖、原子重命名或磁盘故障。

## 覆盖内容

路径验证包含真实普通文件、缺失文件和目录拒绝。清单中出现一个坏路径时整单失败。内部记忆文件及其软链接被拒绝，检查发生在普通文件判定之前。测试也覆盖相对路径、`~`、`file://`、空格和路径规范化，Windows drive 大小写与不同斜杠去重，以及 POSIX 大小写保留。`.bin`、未知扩展名和无扩展名文件可以显式交付。空清单合法，空白项、NUL、非字符串与非数组输入非法。100 项允许，101 项即使全部重复也拒绝。

记录验证包含同 turn 的清单整体替换、其他 turn 与其他 task 保留、空路径无交付标记及后续替换。过程记录不能覆盖明确交付。排序和 300 条上限也执行正式逻辑。实际 store `addOutputs` 测试确认过程等级去重仍有效，而 deliver 不与过程或其他 deliver 合并。

实际 `publishFiles` 测试覆盖当前输入成功、缺少工具事件身份、参数不匹配、subagent、停止中、retired、interrupted、abort、没有 active turn、runtime 已移除及同 task runtime 被替代。失败断言同时核对既有记录、保存次数、事件数量和成功日志都未变化。成功断言核对 `outputs:changed`、`file.deliver`、turn ID 与 tool-use ID，并确认没有自动打开预览。交付后的真实 `showFile` 也不会盖掉 deliver。

事件测试覆盖 top-level 主代理登记、subagent 标志、pending ID 去重与 100 项队列上限。Bash/service 工具登记依旧执行正式 `trackBackground`，但不启动命令。重复直接调用被拒绝。已登记旧 turn 调用不能覆盖后续输入，旧 runtime 的迟到事件不能污染新 runtime。

## 首次完整运行发现的缺陷

2026-12-22 在尚未修复工具身份逻辑的源码上运行：

```text
# tests 55
# pass 50
# fail 5
# skipped 0
# todo 0
```

命令退出码为 `1`。5 个失败断言属于以下三类：

| 失败用例 | 复现与实际行为 | 源码原因 |
| --- | --- | --- |
| 已消费 ID 的重复 `tool_use` 不能重新授权同 turn | 登记并成功发布 ID A，随后重放同一个 assistant 工具事件，再次调用 `publishFiles`。预期拒绝，实际再次保存并 emit |
| 已消费旧 ID 的迟到事件不能登记到新 turn | 先成功发布 ID A，使用正式 `TaskTurns` 完成旧输入并派发新输入，重放 ID A。预期拒绝，实际把旧 ID 绑定为新 turn 的交付 |
| 缺失、空、非字符串 ID 不得授权（3 项） | 分别用 `undefined`、空字符串、数字作为 `tool_use.id` 登记，再发布有效路径。预期拒绝，实际成功写入交付 |

前两项的原因是 `publishFiles` 从 pending 数组中 `splice` 掉已消费调用后，`trackBackground` 只对当前 pending 数组去重。已经消费的 ID 不再被记住。迟到事件又使用到达时的 `rt.turns.active?.uuid`，因此可获得新输入身份。第三类的原因是登记与发布都未验证 ID 是非空字符串。

父代理负责修改生产源码。修复应保留 runtime 生命周期内已见或已消费的工具身份，拒绝无效 ID，并防止重复事件再次获得新 turn 授权。完成后重新运行完整命令；测试保留严格失败条件，不通过改断言来绕过缺陷。

## 修改范围

本次后端工作仅新增 `tests/delivery-files/backend.mjs` 与本文件。没有修改生产源码、既有回归或其他代理的前端测试。没有执行真实 SDK query、模型请求、提交或发布。既有后端和前端回归由父代理另行执行。
