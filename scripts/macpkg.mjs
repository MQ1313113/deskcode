// 经典预览版只交付 DMG。旧 PKG 工具有稳定版产品路径，禁止调用。
throw new Error('经典预览版禁用 PKG；请用 scripts/classic-preview.mjs --only=mac 生成独立 DMG。')
