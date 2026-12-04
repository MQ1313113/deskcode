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
const temporary = mkdtempSync(join(tmpdir(), 'classic-import-ui-'))
let server
try {
  server = await createServer({ configFile: false, root, plugins: [react()], resolve: { alias: { '@shared': join(root, 'src/shared') } }, server: { host: '127.0.0.1', port: 0, strictPort: false, fs: { allow: [root] } }, cacheDir: join(temporary, 'vite-cache') })
  await server.listen()
  const address = server.httpServer.address()
  const url = `http://127.0.0.1:${address.port}/tests/classic-directory-import/ui.html`
  const args = [require('electron'), '--no-sandbox', '--disable-gpu', join(root, 'tests/classic-directory-import/ui-electron.cjs')]
  const env = { ...process.env, CLASSIC_IMPORT_UI_URL: url, CLASSIC_IMPORT_UI_DATA: join(temporary, 'electron-data'), CLASSIC_IMPORT_UI_EVIDENCE: process.env.CLASSIC_IMPORT_UI_EVIDENCE || '/tmp/dc-classic/import-ui' }
  delete env.ELECTRON_RUN_AS_NODE
  console.log('Isolated fixture:', url)
  const child = spawn(process.env.DISPLAY ? args.shift() : 'xvfb-run', process.env.DISPLAY ? args : ['-a', ...args], { cwd: root, env, stdio: 'inherit' })
  const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
  clearTimeout(timer)
  if (code !== 0) throw new Error(`Electron UI regression failed: ${code}`)
} finally {
  if (server) await server.close()
  rmSync(temporary, { recursive: true, force: true })
}
