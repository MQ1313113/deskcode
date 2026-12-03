import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const root = mkdtempSync(join(tmpdir(), 'deskcode-extras-'))
for (const dir of ['app', 'home', 'userData', 'config', 'cache']) mkdirSync(join(root, dir))
writeFileSync(join(root, 'app', 'package.json'), JSON.stringify({ name: 'deskcode-extras-acceptance', version: '0.4.0', main: join(project, 'tests/extras/acceptance.cjs') }))
console.log('Isolated fixture: ' + root)
const result = spawnSync('xvfb-run', ['-a', join(project, 'node_modules/electron/dist/electron'), '--no-sandbox', join(root, 'app')], {
  cwd: project, encoding: 'utf8', timeout: 90000,
  env: { PATH: process.env.PATH, HOME: join(root, 'home'), USER: 'ubuntu', LANG: 'C.UTF-8', XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), DESKCODE_USERDATA: join(root, 'userData'), DESKCODE_EXTRAS_TEST_DIR: root }
})
writeFileSync(join(root, 'stdout.log'), result.stdout || '')
writeFileSync(join(root, 'stderr.log'), result.stderr || '')
console.log(result.stdout)
if (result.status !== 0) console.error(result.stderr)
try { console.log(readFileSync(join(root, 'results.json'), 'utf8')) } catch { /* prerequisite failure */ }
console.log('Reports: ' + root)
process.exitCode = result.status === 0 ? 0 : 1
