import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
await build({
  configFile: false, root: here, base: './', plugins: [react()],
  resolve: { alias: { '@shared': resolve(root, 'src/shared') } },
  build: { outDir: resolve(here, '.build'), emptyOutDir: true, minify: false }
})
const userData = mkdtempSync(resolve(tmpdir(), 'deskcode-renderer-recovery-'))
try {
  const env = Object.fromEntries(['PATH', 'HOME', 'DISPLAY', 'XAUTHORITY', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  env.RECOVERY_USER_DATA = userData
  const result = spawnSync('xvfb-run', ['-a', resolve(root, 'node_modules/.bin/electron'), '--no-sandbox', resolve(here, 'suite.cjs')], { cwd: root, env, stdio: 'inherit', timeout: 150000 })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(userData, { recursive: true, force: true })
}
