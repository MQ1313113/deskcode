import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../..')
const shared = { '@shared': resolve(repo, 'src/shared') }
// Test-only instrumentation invokes the ORIGINAL private permission handler.
// It adds an in-memory runtime; no SDK, model, subprocess or tool execution occurs.
const seedApproval = {
  name: 'inbox-remove-test-seed',
  enforce: 'pre',
  transform(code, id) {
    if (id.replaceAll('\\', '/') !== resolve(repo, 'src/main/engine.ts').replaceAll('\\', '/')) return
    return code + `\nexport function __inboxSeedApproval(taskId, kind = 'approval') {
      const abort = new AbortController()
      const rt = { taskId, cwd: process.env.DC_INBOX_ROOT, mode: 'default', queryGuard: new QueryGuardRuntime(), serviceActions: 0, state: 'idle', pending: new Map(), attached: new Map(), abort, q: { close() {} }, input: { close() {} }, bgCmds: new Map(), toolIds: new Map(), env: {}, stderrTail: [], commands: [], turnFiles: new Set() }
      runtimes.set(taskId, rt)
      let settled = false
      let outcome = null
      const promise = handleCanUse(rt, kind === 'question' ? 'AskUserQuestion' : 'Bash', kind === 'question' ? { questions: [{ question: '本地审批回归？', header: '测试', options: [{ label: '测试', description: '不会执行任何工具' }] }] } : { command: 'echo NEVER_EXECUTED_BY_TEST' }, { signal: abort.signal, toolUseID: 'inbox-test-tool-' + taskId, forced: true })
      promise.then((value) => { settled = true; outcome = value })
      return { requestId: [...rt.pending.keys()][0], state: () => ({ settled, outcome, pending: rt.pending.size, state: rt.state }) }
    }\n`
  }
}
export default defineConfig({
  main: { resolve: { alias: shared }, plugins: [seedApproval], build: { outDir: resolve(here, '.build/main'), rollupOptions: { input: { index: resolve(here, 'main-entry.ts') } } } },
  preload: { resolve: { alias: shared }, build: { outDir: resolve(here, '.build/preload'), rollupOptions: { input: { index: resolve(repo, 'src/preload/index.ts') } } } },
  renderer: { root: resolve(repo, 'src/renderer'), resolve: { alias: { ...shared, '@': resolve(repo, 'src/renderer/src') } }, plugins: [react()], build: { outDir: resolve(here, '.build/renderer'), emptyOutDir: true, rollupOptions: { input: { index: resolve(repo, 'src/renderer/index.html') } } } }
})
