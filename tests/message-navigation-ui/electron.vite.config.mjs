import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const shared = { '@shared': resolve(repo, 'src/shared') }
// Append one test handle; never rewrite store reducers, API, UI or CSS.
const exposeStore = {
  name: 'message-navigation-ui-expose-original-store', enforce: 'pre',
  transform(code, id) {
    if (id.replaceAll('\\', '/') === resolve(repo, 'src/renderer/src/store.ts').replaceAll('\\', '/')) {
      return code + '\n;(window as any).__taskStateStore = useStore\n'
    }
  }
}
export default defineConfig({
  // Deliberately never import src/main or any SDK. Electron starts the offline wrapper.
  main: { build: { outDir: resolve(here, '.build/main'), rollupOptions: { input: { index: resolve(here, '../task-state-ui/build-entry.cjs') } } } },
  preload: { resolve: { alias: shared }, build: { outDir: resolve(here, '.build/preload'), rollupOptions: { input: { index: resolve(repo, 'src/preload/index.ts') } } } },
  renderer: {
    root: resolve(repo, 'src/renderer'), resolve: { alias: { ...shared, '@': resolve(repo, 'src/renderer/src') } },
    plugins: [exposeStore, react()],
    build: { outDir: resolve(here, '.build/renderer'), emptyOutDir: true, rollupOptions: { input: { index: resolve(repo, 'src/renderer/index.html') } } }
  }
})
