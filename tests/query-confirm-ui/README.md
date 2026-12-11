# 查询确认 UI 测试已退役

产品已恢复经典四档。旧套件验证第五档、紧凑标签和专属审批限制，与当前合同相反，因此删除受 Git 跟踪的旧脚本及过时结果。

替代测试见 [`tests/permissions-classic/UI.md`](../permissions-classic/UI.md)，覆盖经典菜单、设置、热切换、遗留值隔离和真实原生交互。原套件未提交的展开侧栏适配已纳入新套件，共用 `tests/helpers/sidebar.cjs`。

保留本目录 `.gitignore`。未删除忽略目录中的历史构建、安装包、运行数据或报告。旧结果不作为本轮验收依据。
