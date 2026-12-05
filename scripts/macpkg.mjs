// 当前正式流程只提供 Mac ZIP/DMG；旧 PKG 工具保持停用，不写源码或发布。
throw new Error('当前正式流程不生成 PKG；请在完整构建验收后用 npm run release -- --use-built 生成本地 ZIP/DMG 与 Windows 附件。')
