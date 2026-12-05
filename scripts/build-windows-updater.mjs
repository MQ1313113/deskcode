#!/usr/bin/env node
// 发布准备不生成 helper 或写 src；当前正式版复用历史已核对的嵌入资源。
console.error('此 helper 生成入口保持停用。当前正式合同复用已验证的嵌入 Windows helper；如需修改运行时资源，须由源码负责人重新审查及验收。')
process.exitCode = 2
