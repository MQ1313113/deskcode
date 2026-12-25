# 长任务历史保留验收

本目录验证 0.3.22 的压缩前原文恢复、独立展示存档及前端读取保护。测试不调用模型，不执行用户项目命令，不读取用户本机数据。运行于 Linux ARM 云端，不等于用户 Mac 或 Windows 的实机安装验收。

## 运行

需要具备 `transpileModule` 的测试编译器 API。正式依赖的 TypeScript 7 只提供类型检查命令时，可用外部测试工具目录里的 TypeScript 5.9，不改变工程依赖或锁文件。

```bash
DESKCODE_TEST_TYPESCRIPT=/路径/typescript/lib/typescript.js node --test tests/history-retention/*.mjs
```

`archive.mjs` 也支持 Node 22 原生类型剥离单独运行。真实界面操作另见 `tests/history-retention-ui/README.md`。

## 覆盖与边界

- `backend.mjs`：14 项。直接编译实际 `compactHistory.ts`，使用真实锁定 SDK 的 `getSessionMessages` 读取本地 JSONL 夹具；禁用 socket 与 fetch，不调用 query。覆盖两次压缩、SDK 无摘要标记或无 system 输出、首个 system 并非压缩边界、分支/侧链过滤、循环/断链、显式 null、超过 64MB 日志、运行中未完成末行、中间损坏行与非法会话编号。
- `archive.mjs`：29 项。真实临时文件、子进程重启、完整消息追加、SDK 投影兼容、锚点与正文冲突拒绝、去重、损坏日志/磁盘不足/短写/fsync 错误保原件、目录/软链接防护和显式删除。独立存档使用本地明文，不是异地备份。
- `frontend.mjs`：28 项。从实际前端 store 与 TimelineBuilder 提取执行，验证失败保留旧内容、显示提示与重试、回包回退/身份变更拒绝覆盖、加载期间实时增量不重复、并发请求顺序、子代理身份范围及运行状态不受存档警告影响。
- `integration.mjs`：30 个 Node 测试，含分组子用例。真实临时文件与实际 sessions/compactHistory/archive 实现，SDK 为本地可控投影；验证两次压缩后存档、真正 Node 子进程重启、源文件暂失、同会话后续回复、异常矩阵、分支隔离、损坏保留与明确删除。另从实际 engine 提取派发/存档函数，验证只在实际派发时保存输入、完整回复与边界、错误会话身份拒绝保存、存档故障仅提醒一次且不阻断任务。

最终合计 101 个测试。此统计不含原有状态、连接、交付和真实 Electron UI 回归。

## 本轮发现与修正

首次后端脚本使用正式 TypeScript 7 的旧编译器 API 失败；改用隔离测试编译器，不改变产品依赖。集成测试曾发现“一个读取路径返回空、另一个路径报错”仍被判为空历史，已修复生产判定并保留严格用例。最后加强会话身份规则：错误 session_id 不应被改写成当前会话后保存，新增用例确认拒绝混入并显示存档警告。

这些测试证明本地构造的历史读取和存档行为，不证明已访问用户 Mac，也不保证原始文件已删除后仍能恢复。应用不会为了显示历史自动重发模型请求，也不会把独立存档重新注入模型上下文。
