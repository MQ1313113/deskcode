import assert from 'node:assert/strict'
import { resolve, join } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
const source = process.env.DC_ENERGY_UI_SOURCE, build = process.env.DC_ENERGY_UI_BUILD
assert.ok(source && build && resolve(build).startsWith('/tmp/dc315bench/'), '只能由 run.mjs 构建到临时目录')
const shared = { '@shared': resolve(source, 'src/shared') }
// 与 context-ui 相同：仅暴露原始 store，绝不替换真实流解析、刷新、React 或 Markdown。
const exposeStore = {
  name: 'energy-ui-original-store', enforce: 'pre',
  transform(code, id) {
    if (id.replaceAll('\\', '/') === resolve(source, 'src/renderer/src/store.ts').replaceAll('\\', '/')) return code + '\n;(window as any).__contextStore = useStore\n'
  }
}
export default defineConfig({
  main: { resolve: { alias: shared }, build: { outDir: join(build, 'main'), rollupOptions: { input: { index: resolve(source, 'src/main/index.ts') } } } },
  preload: { resolve: { alias: shared }, build: { outDir: join(build, 'preload'), rollupOptions: { input: { index: resolve(source, 'src/preload/index.ts') } } } },
  renderer: { root: resolve(source, 'src/renderer'), resolve: { alias: { ...shared, '@': resolve(source, 'src/renderer/src') } }, plugins: [exposeStore, react()], build: { outDir: join(build, 'renderer'), emptyOutDir: true, rollupOptions: { input: { index: resolve(source, 'src/renderer/index.html') } } } }
})
