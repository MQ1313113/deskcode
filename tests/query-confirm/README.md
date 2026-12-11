# 查询确认 SDK 合同已退役

产品不再支持 `queryConfirm`。旧套件验证查询自动允许、变更逐项确认、严格 hook 标记以及重启后仍保持旧档位。这些断言与迁移为 `default` 的新合同冲突，受 Git 跟踪的旧脚本已退役。

当前经典权限测试位于 [`tests/permissions-classic/`](../permissions-classic/)。UI 回归说明见 [`UI.md`](../permissions-classic/UI.md)。旧 `/tmp/dc0310` 就绪标记与历史通过记录不作为本轮证据。

本目录 `.gitignore` 和忽略目录内历史产物均保留。只移除被替代的受跟踪测试文件，不删除安装包或其他工作树。旧测试未提交的展开侧栏适配备份在 `/tmp/dc0313/qa/retired-query-tests/sidebar-uncommitted-adaptation.patch`，原生侧栏展开继续由新 UI 套件覆盖。
