import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const shared = { '@shared': resolve(repo, 'src/shared') }
// Only exposes the ORIGINAL Zustand store to seed offline fixtures. No UI, CSS,
// layout, click handler, toggleRight or preview implementation is substituted.
const exposeStore = {
  name: 'task-panel-layout-test-store', enforce: 'pre',
  transform(code, id) {
    if (id.replaceAll('\\', '/') === resolve(repo, 'src/renderer/src/store.ts').replaceAll('\\', '/')) {
      return code + '\n;(window as any).__taskPanelStore = useStore\n'
    }
  }
}
export default defineConfig({
  main: { resolve: { alias: shared }, build: { outDir: resolve(here, '.build/main'), rollupOptions: { input: { index: resolve(repo, 'src/main/index.ts') } } } },
  preload: { resolve: { alias: shared }, build: { outDir: resolve(here, '.build/preload'), rollupOptions: { input: { index: resolve(repo, 'src/preload/index.ts') } } } },
  renderer: { root: resolve(repo, 'src/renderer'), resolve: { alias: { ...shared, '@': resolve(repo, 'src/renderer/src') } }, plugins: [exposeStore, react()], build: { outDir: resolve(here, '.build/renderer'), emptyOutDir: true, rollupOptions: { input: { index: resolve(repo, 'src/renderer/index.html') } } } }
})
