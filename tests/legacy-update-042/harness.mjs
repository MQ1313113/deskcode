import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import * as util from 'node:util'
import * as cp from 'node:child_process'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
// 保留既有命令的隔离路径；当前目标独立写入报告，历史记录不改写。
export const temp = '/tmp/dc042-legacy'
const targetArg = process.argv.indexOf('--target-version')
export const targetVersion = targetArg < 0 ? JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version : process.argv[targetArg + 1]
assert(/^\d+\.\d+\.\d+$/.test(targetVersion), '--target-version 必须是无后缀稳定版本')
export const legacyRef = 'v0.3.7'
export const hash = (b) => crypto.createHash('sha256').update(b).digest('hex')
export const mkdir = (p) => fs.mkdirSync(p, { recursive: true })
export const json = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n')
export const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export function inside(p, root = temp) {
  const q = path.resolve(String(p))
  assert(q.startsWith(root + path.sep), `拒绝访问隔离目录外路径: ${q}`)
  return q
}
export async function shaFile(p) {
  const h = crypto.createHash('sha256')
  for await (const b of fs.createReadStream(p)) h.update(b)
  return h.digest('hex')
}
export function gitSource(file, ref = legacyRef) {
  return cp.execFileSync('git', ['show', `${ref}:${file}`], { cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
}
export function sourceManifest(ref = legacyRef) {
  const files = ['src/main/updater.ts', 'src/main/download.ts', 'src/shared/version.ts', 'src/shared/update-config.ts', 'src/main/windows-updater/helper-resource.ts']
  if (ref !== legacyRef) files.push('src/shared/stableUpdates.ts', 'src/main/stableUpdateZip.ts')
  return {
    ref,
    commit: cp.execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim(),
    files: Object.fromEntries(files.map((f) => [f, hash(gitSource(f, ref))]))
  }
}

export async function zipContract040() {
  const ref = 'v0.4.0'
  const file = 'src/main/safeZip.ts'
  const source = cp.execFileSync('git', ['show', `${ref}:${file}`], { cwd: repo, encoding: 'utf8' })
  const JSZip = createRequire(import.meta.url)('jszip')
  const context = vm.createContext({ Buffer, TextDecoder })
  const module = new vm.SourceTextModule(stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: `${ref}/${file}` }), { context, identifier: `${ref}/${file}` })
  const dependencies = {
    'node:path': { posix: path.posix },
    jszip: { default: JSZip }
  }
  await module.link((name) => {
    const obj = dependencies[name]
    assert(obj, `v0.4.0 ZIP 合同出现未声明依赖 ${name}`)
    return new vm.SyntheticModule(Object.keys(obj), function () { for (const [k, v] of Object.entries(obj)) this.setExport(k, v) }, { context, identifier: name })
  })
  await module.evaluate()
  const limits = { entries: 20000, total: 2 * 1024 * 1024 * 1024, entry: 512 * 1024 * 1024 }
  return {
    manifest: { ref, commit: cp.execFileSync('git', ['rev-parse', `${ref}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim(), file, sha256: hash(source), limits, symlinks: { darwin: true, win32: false } },
    validate: (buffer, platform) => {
      assert(['darwin', 'win32'].includes(platform))
      return module.namespace.validateZip(buffer, { ...limits, symlinks: platform === 'darwin' })
    }
  }
}

// All updater/download traffic stays on this in-process loopback GitHub simulator.
// It implements real Range/HEAD/redirect requests; it never proxies to the Internet.
export async function githubServer({ assets, channel = 'api', digest = true, sums = true, corruptDirect = false, corruptMirror = false, extraSums = '', officialSums }) {
  const requests = []
  let base
  let published = targetVersion
  let currentAssets = assets
  const sumsText = () => officialSums ?? currentAssets.map((a) => `${a.sha}  ${a.name}`).join('\n') + '\n' + extraSums
  const assetURL = (name) => `${base}/web/fixture/deskcode/releases/download/v${published}/${encodeURIComponent(name)}`
  const release = () => ({ tag_name: `v${published}`, name: `v${published}`, body: '自动化验收\n<!-- deskcode:install -->安装说明不应出现在客户端', html_url: `${base}/web/fixture/deskcode/releases/tag/v${published}`, assets: [
    ...currentAssets.map((a) => ({ name: a.name, size: a.size, url: `${base}/api/assets/${encodeURIComponent(a.name)}`, browser_download_url: assetURL(a.name), ...(digest ? { digest: `sha256:${a.sha}` } : {}) })),
    ...(sums ? [{ name: 'SHA256SUMS.txt', size: Buffer.byteLength(sumsText()), url: `${base}/api/assets/SHA256SUMS.txt`, browser_download_url: assetURL('SHA256SUMS.txt') }] : [])
  ] })
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, base)
    requests.push({ method: req.method, path: decodeURIComponent(u.pathname), range: req.headers.range || '', authorization: req.headers.authorization || '' })
    const answer = (code, body, headers = {}) => {
      const b = Buffer.from(body)
      res.writeHead(code, { 'content-length': b.length, ...headers })
      res.end(req.method === 'HEAD' ? undefined : b)
    }
    if (u.pathname === '/api/repos/fixture/deskcode/releases/latest') {
      if (channel !== 'api') return answer(channel === 'web503' ? 503 : 429, JSON.stringify({ message: 'API rate limit exceeded' }), { 'content-type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) })
      return answer(200, JSON.stringify(release()), { 'content-type': 'application/json' })
    }
    if (u.pathname === '/web/fixture/deskcode/releases/latest') return answer(302, '', { location: `${base}/web/fixture/deskcode/releases/tag/v${published}` })
    if (/^\/raw\/fixture\/deskcode\/v[\d.]+\/CHANGELOG.md$/.test(u.pathname)) return answer(200, `## v${published}\n验收目标版本\n## v0.4.1\n历史中间版本\n## v0.4.0\n历史先前版本\n## v0.3.7\n历史旧版本\n`)
    const name = decodeURIComponent(u.pathname.split('/').pop())
    const isMirror = u.pathname.startsWith('/mirror/')
    if (name === 'SHA256SUMS.txt' && sums) return answer(200, sumsText())
    const a = currentAssets.find((x) => x.name === name)
    if (!a) return answer(404, `Not found ${name}`)
    // Public browser/API asset URLs redirect to a signed-style local object URL.
    if (!isMirror && !u.pathname.startsWith('/objects/')) return answer(302, '', { location: `${base}/objects/${encodeURIComponent(name)}` })
    const r = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
    const start = r ? Number(r[1]) : 0
    const end = r ? Math.min(Number(r[2]), a.size - 1) : a.size - 1
    if (start > end || end >= a.size) return answer(416, 'bad range')
    const corrupt = (isMirror && corruptMirror) || (!isMirror && corruptDirect)
    res.writeHead(r ? 206 : 200, { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(r ? { 'content-range': `bytes ${start}-${end}/${a.size}` } : {}) })
    if (req.method === 'HEAD') return res.end()
    if (a.bytes) {
      const data = Buffer.from(a.bytes.subarray(start, end + 1))
      if (corrupt && data.length) data[0] ^= 1
      return res.end(data)
    }
    // Stream real release assets, never load a complete large ZIP in RAM.
    const stream = fs.createReadStream(a.path, { start, end })
    let first = true
    stream.on('data', (b) => {
      if (corrupt && first && b.length) { b[0] ^= 1; first = false }
    })
    stream.on('error', (e) => res.destroy(e))
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  base = `http://127.0.0.1:${server.address().port}`
  return { base, requests, release, publish: (version, nextAssets = assets) => { published = version; currentAssets = nextAssets }, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)) } }
}

export async function loadLegacy({ root, github, platform = 'darwin', arch = 'arm64', kind = 'portable', mirror = false, version = '0.3.7', sourceRef = legacyRef, existing = false, pid = 99999999 }) {
  assert([legacyRef, '50646345c78edbe7f24b7d503f739ba925018b3a'].includes(sourceRef), '只允许已核对的固定历史来源')
  inside(root)
  const userData = path.join(root, 'userData')
  const appPath = path.join(root, 'packaged-app')
  const target = platform === 'darwin' ? path.join(root, "中文 应用 & ' 空格", 'DeskCode.app') : path.join(root, 'Windows portable or installed')
  const execPath = platform === 'darwin' ? path.join(target, 'Contents', 'MacOS', 'DeskCode') : path.join(target, 'DeskCode.exe')
  for (const p of [userData, appPath, path.dirname(execPath)]) mkdir(p)
  if (!existing) { fs.writeFileSync(execPath, 'OLD 0.3.7\n', { mode: 0o755 }); fs.chmodSync(execPath, 0o755) }
  json(path.join(appPath, 'package.json'), { version, repository: 'https://github.com/fixture/deskcode.git' })
  const settings = { updateRepo: '', updateMode: 'manual', updateAutoMirror: false, autoCheckUpdate: false, updateTokenEnc: '', updateMirror: mirror ? `${github.base}/mirror/` : '' }
  const events = [], logs = [], notifications = [], execs = [], spawns = [], timers = new Set(), intervals = new Set(), children = []
  const shellLog = path.join(root, 'shell-actions.jsonl')
  const bin = path.join(root, 'bin'); mkdir(bin)
  fs.writeFileSync(path.join(bin, 'open'), '#!/bin/bash\nprintf \'open:%s\\n\' "$1" >> "$DC_SHELL_LOG"\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'xattr'), '#!/bin/bash\nprintf \'xattr:%s:%s\\n\' "$1" "$2" >> "$DC_SHELL_LOG"\n', { mode: 0o755 })
  fs.writeFileSync(path.join(bin, 'ditto'), '#!/bin/bash\n[ "$#" -eq 2 ] || exit 90\nprintf \'ditto:%s:%s\\n\' "$1" "$2" >> "$DC_SHELL_LOG"\n/bin/cp -a -- "$1" "$2"\n', { mode: 0o755 })
  const env = { HOME: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'), PATH: `${bin}:/usr/bin:/bin`, LANG: 'C.UTF-8', DC_SHELL_LOG: shellLog, DESKCODE_UPDATE_API: `${github.base}/api`, DESKCODE_UPDATE_WEB: `${github.base}/web`, DESKCODE_UPDATE_RAW: `${github.base}/raw`, DESKCODE_UPDATE_MIRRORS: `${github.base}/unused-mirror/`, DESKCODE_UPDATE_DELAY_MS: '1', DESKCODE_DL_CHUNK: String(4 * 1024 * 1024) }
  mkdir(env.HOME); mkdir(env.TMPDIR)
  const networkBoundaryRemaps = []
  const guardedURL = (url) => {
    let u = new URL(url)
    if (sourceRef !== legacyRef && u.origin !== github.base) {
      const prefix = { 'https://api.github.com': '/api', 'https://github.com': '/web', 'https://raw.githubusercontent.com': '/raw' }[u.origin]
      assert(prefix, `拒绝未声明网络边界 ${url}`)
      const mapped = new URL(prefix + u.pathname + u.search, github.base)
      networkBoundaryRemaps.push({ requested: u.href, mapped: mapped.href })
      u = mapped
    }
    assert.equal(u.origin, github.base, `拒绝非本地网络 ${url}`)
    return u
  }
  const localFetch = (url, init) => fetch(guardedURL(url), init)
  const electronSession = { setProxy: async () => {}, fetch: localFetch, closeAllConnections: async () => {} }
  const request = (options) => {
    const target = guardedURL(options.url)
    const emitter = new EventEmitter()
    const headers = {}
    let req
    emitter.setHeader = (k, v) => { headers[k] = v }
    emitter.abort = () => req?.destroy()
    emitter.end = () => {
      req = http.request(target, { method: options.method, headers }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const location = new URL(res.headers.location, options.url).href
          guardedURL(location)
          emitter.emit('redirect', res.statusCode, options.method, location)
          res.resume()
        } else emitter.emit('response', res)
      })
      req.on('error', (e) => emitter.emit('error', e))
      req.end()
    }
    return emitter
  }
  const childProcess = {
    execFile(file, args, options, callback) {
      execs.push({ file, args })
      if (file.endsWith('/helper.exe') && args[0] === '--probe') return queueMicrotask(() => callback(null, `${kind}\n`, ''))
      if (file.endsWith('/helper.exe') && args[0] === '--busy') return queueMicrotask(() => callback(null, 'idle\n', ''))
      let zip, out
      if (file === '/usr/bin/ditto') { assert.deepEqual(Array.from(args.slice(0, 2)), ['-x', '-k']); zip = args[2]; out = args[3] }
      else if (file === 'tar.exe') { assert.equal(args[0], '-xf'); assert.equal(args[2], '-C'); zip = args[1]; out = args[3] }
      else throw new Error(`拒绝执行未声明命令 ${file}`)
      inside(zip, root); inside(out, root)
      // Linux unzip preserves Unix ZIP modes and symlinks. It cannot validate
      // Apple's resource forks/quarantine/signing or Windows filesystem behavior.
      return cp.execFile('/usr/bin/python3', [path.join(repo, 'tests/legacy-update-042/extract.py'), zip, out], { timeout: options.timeout, env }, callback)
    },
    spawn(file, args, options) {
      assert.equal(file, '/bin/bash', '不运行 Windows EXE/helper 或真实系统启动器')
      assert.equal(args.length, 1)
      inside(args[0], root)
      for (const k of ['DC_NEW', 'DC_TARGET', 'DC_LOG']) inside(options.env[k], root)
      assert.equal(options.env.DC_PID, String(pid))
      spawns.push({ file, args, env: Object.fromEntries(Object.entries(options.env).filter(([k]) => k.startsWith('DC_'))) })
      const child = cp.spawn(file, args, { ...options, detached: false, env: options.env })
      const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code) => resolve(code)) })
      children.push({ child, done })
      return child
    }
  }
  // Node's real execFile has this custom promisifier and resolves both fields.
  childProcess.execFile[util.promisify.custom] = (file, args, options) => new Promise((resolve, reject) => {
    childProcess.execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))
  })
  // Export only functions used by the exact old source. Every write/read path from
  // the updater is restricted to its disposable case root (including pending paths).
  const safeFS = {}
  for (const k of ['accessSync', 'existsSync', 'mkdirSync', 'readdirSync', 'readFileSync', 'rmSync', 'writeFileSync', 'statSync', 'createReadStream']) safeFS[k] = (p, ...args) => fs[k](inside(p, root), ...args)
  safeFS.renameSync = (a, b) => fs.renameSync(inside(a, root), inside(b, root))
  safeFS.constants = fs.constants
  const safeFSP = { open: (p, ...args) => fsp.open(inside(p, root), ...args) }
  const wrappedTimeout = (fn, ms, ...args) => {
    const t = setTimeout(() => { timers.delete(t); fn(...args) }, ms)
    timers.add(t); return t
  }
  const wrappedInterval = (fn, ms, ...args) => { const t = setInterval(fn, ms, ...args); intervals.add(t); return t }
  const ctx = vm.createContext({
    console, Buffer, URL, TextDecoder, AbortController, AbortSignal, Date, Uint8Array,
    setTimeout: wrappedTimeout, clearTimeout: (t) => { timers.delete(t); clearTimeout(t) },
    setInterval: wrappedInterval, clearInterval: (t) => { intervals.delete(t); clearInterval(t) },
    process: { platform, arch, execPath, pid, env }
  })
  const mocks = {
    electron: { app: { isPackaged: true, getVersion: () => version, getPath: (k) => { assert.equal(k, 'userData'); return userData }, getAppPath: () => appPath }, net: { fetch: localFetch, request }, session: { defaultSession: electronSession, fromPartition: () => electronSession }, shell: { openExternal: () => { throw new Error('拒绝真实外部链接') } }, powerMonitor: new EventEmitter() },
    'node:child_process': childProcess, 'node:crypto': crypto, 'node:fs': safeFS, 'node:fs/promises': safeFSP, 'node:path': path, 'node:util': util,
    jszip: { default: createRequire(import.meta.url)('jszip') },
    './notify': { notify: (n) => notifications.push(n), refreshBadge: () => {} },
    './oplog': { oplog: (...args) => logs.push(args) },
    './store': { getSettings: () => settings, decryptSecret: () => { throw new Error('测试不读取秘密') }, allNotifications: () => [], patchNotification: () => {}, patchSettings: (s) => Object.assign(settings, s) }
  }
  const sources = { updater: 'src/main/updater.ts', './download': 'src/main/download.ts', '@shared/version': 'src/shared/version.ts', '@shared/update-config': 'src/shared/update-config.ts', './windows-updater/helper-resource': 'src/main/windows-updater/helper-resource.ts', '@shared/stableUpdates': 'src/shared/stableUpdates.ts', './stableUpdateZip': 'src/main/stableUpdateZip.ts' }
  const modules = new Map()
  async function getModule(name) {
    if (modules.has(name)) return modules.get(name)
    let mod
    if (mocks[name]) {
      const obj = mocks[name]
      mod = new vm.SyntheticModule(Object.keys(obj), function () { for (const [k, v] of Object.entries(obj)) this.setExport(k, v) }, { context: ctx, identifier: name })
    } else {
      assert(sources[name], `未声明旧版依赖: ${name}`)
      const source = gitSource(sources[name], sourceRef)
      // Native TypeScript transform only: no regex rewriting of product logic.
      mod = new vm.SourceTextModule(stripTypeScriptTypes(source, { mode: 'transform', sourceUrl: `${sourceRef}/${sources[name]}` }), { context: ctx, identifier: `${sourceRef}/${sources[name]}` })
    }
    modules.set(name, mod)
    return mod
  }
  const main = await getModule('updater')
  await main.link((specifier) => getModule(specifier))
  await main.evaluate()
  const api = main.namespace
  return {
    api, root, target, execPath, userData, shellLog, execs, spawns, logs, events, notifications, settings, networkBoundaryRemaps,
    init: () => api.initUpdater({ emit: (channel, payload) => events.push({ channel, payload: structuredClone(payload) }), getWin: () => null }),
    childrenDone: async () => { for (const c of children) assert.equal(await c.done, 0, '旧版 Mac 安装脚本退出码') },
    close: async () => {
      api.cancelDownload()
      for (const t of timers) clearTimeout(t)
      for (const t of intervals) clearInterval(t)
      for (const c of children) { if (c.child.exitCode === null) c.child.kill(); await c.done.catch(() => {}) }
    }
  }
}
