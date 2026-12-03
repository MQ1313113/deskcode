import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import JSZip from 'jszip'
const project = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const root = mkdtempSync(join(tmpdir(), 'deskcode-extras-update-'))
for (const dir of ['app', 'home', 'userData', 'config', 'cache', 'target.app/Contents/MacOS']) mkdirSync(join(root, dir), { recursive: true })
writeFileSync(join(root, 'target.app/Contents/MacOS/DeskCode'), 'old version', { mode: 0o755 })
writeFileSync(join(root, 'app/package.json'), JSON.stringify({ name: 'deskcode-update-acceptance', version: '0.4.0', main: join(project, 'tests/extras/update-acceptance.cjs') }))
writeFileSync(join(root, 'release-mode.txt'), 'valid')
const zip = new JSZip()
zip.file('DeskCode.app/Contents/MacOS/DeskCode', '#!/bin/sh\necho updated\n', { unixPermissions: 0o100755 })
zip.file('DeskCode.app/Contents/Resources/app.asar', 'fixture resources')
const payload = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' })
const sha = createHash('sha256').update(payload).digest('hex')
let base = ''
const counters = { requests: 0, assets: 0 }
const saveStats = () => writeFileSync(join(root, 'network.json'), JSON.stringify(counters))
saveStats()
const server = createServer((req, res) => {
  counters.requests++; saveStats()
  const missing = readFileSync(join(root, 'release-mode.txt'), 'utf8') === 'missing-sha'
  const version = missing ? '0.4.2' : '0.4.1'
  if (req.url === '/repos/MQ1313113/deskcode/releases/latest') {
    res.setHeader('Content-Type', 'application/json')
    return res.end(JSON.stringify({ tag_name: 'v' + version, name: 'fixture', body: 'safe local fixture', html_url: base + '/release', assets: [{ name: 'DeskCode-' + version + '-linux-x64.zip', size: payload.length, browser_download_url: base + '/asset.zip', url: base + '/asset.zip', ...(missing ? {} : { digest: 'sha256:' + sha }) }] }))
  }
  if (req.url.endsWith('/CHANGELOG.md')) return res.end('## 0.4.1\nfixture\n')
  if (req.url === '/asset.zip') {
    counters.assets++; saveStats()
    let start = 0, end = payload.length - 1
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
    if (range) { start = Number(range[1]); if (range[2]) end = Math.min(Number(range[2]), end); res.statusCode = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${payload.length}`) }
    res.setHeader('Accept-Ranges', 'bytes'); res.setHeader('Content-Length', end - start + 1); res.setHeader('Content-Type', 'application/zip')
    return res.end(req.method === 'HEAD' ? undefined : payload.subarray(start, end + 1))
  }
  res.statusCode = 404; res.end('not found')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
base = 'http://127.0.0.1:' + server.address().port
console.log('Isolated update fixture: ' + root)
const child = spawn('xvfb-run', ['-a', join(project, 'node_modules/electron/dist/electron'), '--no-sandbox', join(root, 'app')], { cwd: project, env: { PATH: process.env.PATH, HOME: join(root, 'home'), USER: 'ubuntu', LANG: 'C.UTF-8', XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), DESKCODE_USERDATA: join(root, 'userData'), DESKCODE_EXTRAS_TEST_DIR: root, DESKCODE_UPDATE_API: base, DESKCODE_UPDATE_WEB: base, DESKCODE_UPDATE_RAW: base, DESKCODE_UPDATE_MIRRORS: ',', DESKCODE_UPDATE_DRYRUN: '1', DESKCODE_UPDATE_TARGET: join(root, 'target.app') } })
let stdout = '', stderr = ''
child.stdout.on('data', value => { stdout += value; process.stdout.write(value) })
child.stderr.on('data', value => { stderr += value })
const timer = setTimeout(() => { console.error('test timeout'); child.kill('SIGKILL') }, 60000)
const code = await new Promise(resolve => child.on('exit', resolve))
clearTimeout(timer)
server.close()
writeFileSync(join(root, 'stdout.log'), stdout); writeFileSync(join(root, 'stderr.log'), stderr)
if (code !== 0) console.error(stderr)
let ok = false
try { const result = readFileSync(join(root, 'results.json'), 'utf8'); console.log(result); ok = JSON.parse(result).ok === true } catch { /* prerequisite failed */ }
console.log('Reports: ' + root)
process.exitCode = code === 0 && ok ? 0 : 1
