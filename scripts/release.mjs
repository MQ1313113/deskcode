#!/usr/bin/env node
// 旧发布入口已硬停用，永不创建 GitHub Release 或更新稳定版。
console.error('旧 release.mjs 已停用。仅可执行 npm run release（classic-preview.mjs；本地冻结构建打包，无发布）。')
process.exitCode = 2
