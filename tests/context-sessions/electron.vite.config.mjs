import { resolve, dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
const here = dirname(fileURLToPath(import.meta.url)), repo = resolve(here, '../..')
const build = process.env.DC_CONTEXT_BUILD
if (!build || !resolve(build).startsWith('/tmp/dc0314/sdk/' + 'context-sessions-')) throw new Error('Use run.mjs; isolated output only')
const alias = { '@shared': resolve(repo, 'src/shared') }
// Read-only observations in the test bundle, never written to src or substituted for SDK methods.
const observe = { name: 'context-sessions-observe', enforce: 'pre', transform(code, id) {
  if (id.split('?')[0].split(sep).join('/') !== resolve(repo, 'src/main/engine.ts').split(sep).join('/')) return
  const needle = 'rt.q = sdk.query({ prompt: input, options })'
  if (!code.includes(needle)) throw new Error('Review changed production SDK query entry before adapting observer')
  return code.replace(needle, '__contextOptions.set(taskId, options); ' + needle) + '\nconst __contextOptions = new Map()\nexport function __qaOptions(id) { return __contextOptions.get(id) }\nexport function __qaRuntime(id) { return runtimes.get(id) }\n'
} }
export default defineConfig({
  main: { resolve: { alias }, plugins: [observe], build: { outDir: resolve(build, 'main'), rollupOptions: { input: { index: resolve(here, 'main-entry.ts') } } } },
  preload: { resolve: { alias }, build: { outDir: resolve(build, 'preload'), rollupOptions: { input: { index: resolve(repo, 'src/preload/index.ts') } } } },
  renderer: { root: resolve(repo, 'src/renderer'), resolve: { alias: { ...alias, '@': resolve(repo, 'src/renderer/src') } }, plugins: [react()], build: { outDir: resolve(build, 'renderer'), emptyOutDir: true, rollupOptions: { input: { index: resolve(repo, 'src/renderer/index.html') } } } }
})
