import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const alias = { '@shared': resolve(repo, 'src/shared') }
// 不替换 sdk.query、不实现权限算法：只保留产品交给真实 SDK 的 options 引用。
// raw 覆盖使用原始 hook/canUseTool，未执行对应工具，README 单独说明。
const observe = {
  name: 'query-confirm-test-observe', enforce: 'pre',
  transform(code, id) {
    if (id.replaceAll('\\', '/') !== resolve(repo, 'src/main/engine.ts').replaceAll('\\', '/')) return
    const needle = 'rt.q = sdk.query({ prompt: input, options })'
    if (!code.includes(needle)) throw new Error('产品 SDK query 入口发生变化，必须审查测试插桩')
    return code.replace(needle, '__qcCaptured.set(taskId, options); ' + needle) + `
const __qcCaptured = new Map()
export function __qcOptions(id) { return __qcCaptured.get(id) }
export function __qcRuntime(id) { return runtimes.get(id) }
export function __qcClose(id) {
  const rt = runtimes.get(id)
  if (rt) { rt.abort.abort(); rt.input.close(); rt.q.close() }
}
`
  }
}
export default defineConfig({
  main: { resolve: { alias }, plugins: [observe], build: { outDir: resolve(here, '.build/main'), rollupOptions: { input: { index: resolve(here, 'main-entry.ts') } } } },
  preload: { resolve: { alias }, build: { outDir: resolve(here, '.build/preload'), rollupOptions: { input: { index: resolve(repo, 'src/preload/index.ts') } } } },
  renderer: { root: resolve(repo, 'src/renderer'), resolve: { alias: { ...alias, '@': resolve(repo, 'src/renderer/src') } }, plugins: [react()], build: { outDir: resolve(here, '.build/renderer'), emptyOutDir: true, rollupOptions: { input: { index: resolve(repo, 'src/renderer/index.html') } } } }
})
