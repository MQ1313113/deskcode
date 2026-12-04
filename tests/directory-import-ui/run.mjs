import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

const here = dirname(fileURLToPath(import.meta.url))
const project = resolve(here, '../..')
const require = createRequire(import.meta.url)
const root = mkdtempSync(join(tmpdir(), 'deskcode-directory-ui-'))
for (const name of ['home', 'userData', 'chromium', 'config', 'cache', 'runtime']) mkdirSync(join(root, name), { mode: 0o700 })
console.log(`Isolated renderer UI run: ${root}`)
await build({
  configFile: false, root: join(project, 'src/renderer'), base: './',
  resolve: { alias: { '@shared': join(project, 'src/shared'), '@': join(project, 'src/renderer/src') } },
  plugins: [react()],
  build: { outDir: join(root, 'renderer'), emptyOutDir: true, rollupOptions: { input: join(project, 'src/renderer/index.html') } }
})
const executable = require('electron')
const env = { ...process.env, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), XDG_RUNTIME_DIR: join(root, 'runtime'), DESKCODE_DIRECTORY_UI_ROOT: root, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn('xvfb-run', ['-a', '-s', '-screen 0 1440x1050x24 -nolisten tcp', executable, '--no-sandbox', join(here, 'electron.cjs')], { cwd: root, env, stdio: 'inherit' })
const timeout = setTimeout(() => child.kill('SIGKILL'), 70_000)
const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve) })
clearTimeout(timeout)
try { console.log(readFileSync(join(root, 'summary.json'), 'utf8')) } catch {}
console.log(`Renderer-only report: ${join(root, 'summary.json')}`)
process.exitCode = code === 0 ? 0 : 1
