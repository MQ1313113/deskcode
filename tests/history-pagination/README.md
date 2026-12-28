# 历史分段加载回归

本目录离线运行真实后端分页模块、前端状态仓库和退出协调代码。后端恢复入口及 Electron 通信使用明确的测试替身，不启动 Claude、第三方 Agent SDK 或任何模型接口。

## 执行

使用本地提供 compiler API 的 TypeScript。正式工程使用 TypeScript 7；测试不会安装或替换工程依赖。

```bash
export DESKCODE_TEST_TYPESCRIPT=/tmp/deskcode-history-test-tools/node_modules/typescript/lib/typescript.js
node --test tests/history-pagination/backend.mjs
node --test tests/history-pagination/frontend.mjs
node --test tests/history-pagination/quit.mjs
```

路径可替换为本机已安装、支持 `transpileModule` 的 TypeScript compiler API。

## 后端分页

`backend.mjs` 验证最近 30 个完整轮次、稳定游标、目标消息定位、实时追加后旧快照保持、并发请求去重、缓存失效、缓存限额和不可拆分的超长工具轮次。原始记录完整恢复后建立快照，再分段返回；测试不声称磁盘只读取一页。

## 前端合并

`frontend.mjs` 验证分页与实时事件合并、请求身份、迟到结果隔离、失败保留、切回缓存、跨页定位以及完整历史接口兼容。前端完整正文留在内存，窗口化限制挂载数量，不删除历史原文。追加修复回归继续保留既有断言。

## 退出屏障

`quit.mjs` 提取真实 `before-quit` 和 `requestExit` 函数，并加载真实存档模块。验证 2048 条在途导入、重复退出单飞、许可前不收尾、更新程序启动前等待存档、失败留在窗口，以及一项失败时仍等待其余事务。Electron 退出及安装动作使用替身，不宣称原生安装验收。

## 真实窗口

真实 Electron 分页和原生滚轮验收位于 `tests/history-pagination-ui/`；既有历史、状态、导航和布局验收保留在各原目录。真实窗口结果以每轮新建的 `artifacts` 与 `RESULTS.md` 为准，失败产物不覆盖、不删除。
