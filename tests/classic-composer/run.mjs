import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const temporary = mkdtempSync(join(tmpdir(), 'classic-composer-ui-'))
let server
try {
  server = await createServer({ configFile: false, root, plugins: [react()], resolve: { alias: { '@shared': join(root, 'src/shared') } }, optimizeDeps: { entries: ['tests/classic-composer/ui.html'] }, server: { host: '127.0.0.1', port: 0, strictPort: false, fs: { allow: [root] }, watch: { followSymlinks: false, ignored: ['**/.cache/**', '**/release/**', '**/out/**', '**/.git/**'] } }, cacheDir: join(temporary, 'vite-cache') })
  await server.listen()
  const url = `http://127.0.0.1:${server.httpServer.address().port}/tests/classic-composer/ui.html`
  const probe = process.argv.includes('--full-access') ? 'tests/classic-full-access/ui-electron.cjs' : 'tests/classic-composer/ui-electron.cjs'
  const args = [require('electron'), '--no-sandbox', '--disable-gpu', join(root, probe)]
  const env = { ...process.env, CLASSIC_COMPOSER_UI_URL: url, CLASSIC_COMPOSER_UI_DATA: join(temporary, 'electron-data') }
  delete env.ELECTRON_RUN_AS_NODE
  console.log('Isolated composer fixture:', url)
  const hasDisplay = !!process.env.DISPLAY
  const child = spawn(hasDisplay ? args.shift() : 'xvfb-run', hasDisplay ? args : ['-a', ...args], { cwd: root, env, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
  clearTimeout(timer)
  if (code !== 0) throw new Error(`Composer UI regression failed: ${code}`)
} finally {
  if (server) await server.close()
  rmSync(temporary, { recursive: true, force: true })
}
