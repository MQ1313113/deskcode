import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, join } from 'node:path'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, cpSync, symlinkSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const args = process.argv.slice(2)
function option(name, fallback) {
  const at = args.indexOf(name)
  if (at < 0) return fallback
  if (!args[at + 1] || args[at + 1].startsWith('--')) throw new Error(`Missing value for ${name}`)
  return args[at + 1]
}
if (args.includes('--help')) {
  console.log('node tests/task-dialog-focus/run.mjs [--source-root <checkout-or-git-archive>] [--label old|current] [--report-dir <directory>] [--show]\nExit: 0 all pass, 1 acceptance failure, 2 setup error. Only temporary source snapshot/build/HOME/userData are used; never shared out/.')
  process.exit(0)
}
for (let i = 0; i < args.length; i++) {
  if (['--source-root', '--label', '--report-dir'].includes(args[i])) i++
  else if (args[i] !== '--show') throw new Error(`Unknown argument ${args[i]}`)
}
const source = resolve(option('--source-root', root))
const label = option('--label', 'current')
if (!/^[a-zA-Z0-9_-]+$/.test(label)) throw new Error('Label must contain only letters, digits, _ or -')
const report = resolve(option('--report-dir', join(here, 'artifacts', `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`)))
const temp = mkdtempSync(join(tmpdir(), 'deskcode-task-focus-'))
mkdirSync(report, { recursive: true })
const git = (...params) => { try { return execFileSync('git', ['-C', source, ...params], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }
let exit = 2
try {
  const tree = join(temp, 'source')
  mkdirSync(tree)
  cpSync(join(source, 'src'), join(tree, 'src'), { recursive: true })
  cpSync(join(source, 'package.json'), join(tree, 'package.json'))
  symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'), 'dir')
  const appFile = join(tree, 'src/renderer/src/App.tsx')
  const metadata = {
    label, sourceRoot: source, sourceHead: git('rev-parse', 'HEAD'), sourceStatus: git('status', '--short'),
    sourceAppSha256: createHash('sha256').update(readFileSync(appFile)).digest('hex'),
    productVersion: JSON.parse(readFileSync(join(tree, 'package.json'), 'utf8')).version,
    startedAt: new Date().toISOString(), reportDir: report,
    isolation: 'temporary source copy, temporary build, independent HOME + userData; renderer-only fake bridge; all network requests blocked',
    sourceSnapshot: existsSync(join(source, '.focus-snapshot.json')) ? JSON.parse(readFileSync(join(source, '.focus-snapshot.json'), 'utf8')) : null
  }
  writeFileSync(join(report, 'metadata.json'), JSON.stringify(metadata, null, 2) + '\n')
  await build({
    configFile: false, root: here, base: './', plugins: [react()], logLevel: 'warn',
    resolve: { alias: {
      '@focus-app': appFile,
      '@focus-style': join(tree, 'src/renderer/src/styles/app.css'),
      '@shared': join(tree, 'src/shared')
    } },
    build: { outDir: join(temp, 'build'), emptyOutDir: true, minify: false, chunkSizeWarningLimit: 2000 }
  })
  const home = join(temp, 'home'), userData = join(temp, 'userData'), runtime = join(temp, 'runtime')
  for (const dir of [home, userData, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const env = Object.fromEntries(['PATH', 'DISPLAY', 'XAUTHORITY', 'LANG', 'LC_ALL'].filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, {
    HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'), XDG_RUNTIME_DIR: runtime,
    FOCUS_USER_DATA: userData, FOCUS_BUILD: join(temp, 'build/index.html'), FOCUS_REPORT: report, FOCUS_LABEL: label,
    NO_PROXY: '*', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: ''
  })
  const electronArgs = ['--no-sandbox', join(here, 'suite.cjs')]
  const electron = join(root, 'node_modules/.bin/electron')
  const result = args.includes('--show')
    ? spawnSync(electron, electronArgs, { cwd: temp, env, stdio: 'inherit', timeout: 120000 })
    : spawnSync('xvfb-run', ['-a', electron, ...electronArgs], { cwd: temp, env, stdio: 'inherit', timeout: 120000 })
  if (result.error) throw result.error
  exit = result.status ?? 2
  console.log(`Report: ${join(report, 'results.json')}`)
} catch (error) {
  console.error(error)
  writeFileSync(join(report, 'setup-error.txt'), String(error.stack || error) + '\n')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
process.exitCode = exit
