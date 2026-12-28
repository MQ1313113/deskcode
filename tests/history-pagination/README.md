# 历史分段加载回归

本目录离线运行真实后端分页模块、前端状态仓库和退出协调代码。Electron 通信使用明确的测试替身，不启动 Claude、SDK Query，不访问网络或模型接口；`backend-disk.mjs` 的 worker 冒烟会导入 SDK 的本地文件读取函数。

## 执行

使用本地提供 compiler API 的 TypeScript。正式工程使用 TypeScript 7；测试不会安装或替换工程依赖。

```bash
export DESKCODE_TEST_TYPESCRIPT=/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js
node --test tests/history-pagination/backend.mjs
node --test tests/history-pagination/backend-disk.mjs
node --test tests/history-pagination/frontend.mjs
node --test tests/history-pagination/quit.mjs
```

路径可替换为本机已安装、支持 `transpileModule` 的 TypeScript compiler API。

## 后端分页

`backend.mjs` 验证最近 30 个完整轮次、稳定游标、目标消息定位、实时追加后旧快照保持、并发请求去重、缓存失效、缓存限额和不可拆分的超长工具轮次。原始记录完整恢复后建立快照，再分段返回；测试不声称磁盘只读取一页。

`backend-disk.mjs` 使用真实 worker、磁盘派生索引和字节范围读取。覆盖重启近页不调用恢复 loader、旧页上翻才读正文、运行时/外部追加和等长改写/删除立即失效、来源不稳定明确拒绝、任务会话身份检查、完整工具组、损坏索引/正文保留证据及重建、旧游标租约和派生旧代回收。巨型 checkpoint 测试禁止主线程执行大 `JSON.parse`，但保留全部事务校验、原文与退出 flush。

生产快路径以完整验证后的派生索引为基础，每次最新页重新核对全部同 sid 来源指纹，不按 5 秒 TTL 判断最新。首次无索引和来源改变仍需完整恢复后重建；它不是对 Claude 原始 JSONL 的无索引尾读。SDK 本地读取、大 JSON 和压缩分支恢复使用 worker，普通批处理让出事件循环；最终同步写入/fsync、超大单消息的结构化克隆/IPC，以及全历史导航目录仍有成本。持续变化会返回 `HISTORY_SOURCE_CHANGED` 要求重试，不返回伪最新缓存。后端最终及历次失败日志保留在 `artifacts/backend-fast-path/`，不覆盖旧轮次。

## 前端合并

`frontend.mjs` 验证分页与实时事件合并、请求身份、迟到结果隔离、失败保留、切回缓存、跨页定位以及完整历史接口兼容。前端完整正文留在内存，窗口化限制挂载数量，不删除历史原文。追加修复回归继续保留既有断言。

## 退出屏障

`quit.mjs` 提取真实 `before-quit` 和 `requestExit` 函数，并加载真实存档模块。验证 2048 条在途导入、重复退出单飞、许可前不收尾、更新程序启动前等待存档、失败留在窗口，以及一项失败时仍等待其余事务。Electron 退出及安装动作使用替身，不宣称原生安装验收。

## 真实窗口

真实 Electron 分页和原生滚轮验收位于 `tests/history-pagination-ui/`；既有历史、状态、导航和布局验收保留在各原目录。真实窗口结果以每轮新建的 `artifacts` 与 `RESULTS.md` 为准，失败产物不覆盖、不删除。
