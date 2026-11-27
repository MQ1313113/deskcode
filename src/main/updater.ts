import { app, net, session, shell, type BrowserWindow } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { isNewer } from '@shared/version'
import { DEFAULT_UPDATE_REPO } from '@shared/update-config'
import type { UpdateInfo, UpdateState } from '@shared/types'
import { notify, refreshBadge } from './notify'
import { oplog } from './oplog'
import * as store from './store'

const execFileP = promisify(execFile)
type Emit = (channel: string, payload: any) => void

let emit: Emit = () => undefined
let timer: NodeJS.Timeout | null = null
let dlAbort: AbortController | null = null
let proxyApplied = false
let readyDir = '' // 解压好的新版本所在目录
let notifiedFound = ''
let notifiedReady = ''

const API_BASE = () => (process.env.DESKCODE_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '')
/** 仅用于自动化测试：走完整流程，但不真正替换文件、不退出 */
const DRY_RUN = () => !!process.env.DESKCODE_UPDATE_DRYRUN
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
const MIN_AUTO_GAP_MS = 60 * 60 * 1000

const updatesDir = () => {
  const d = join(app.getPath('userData'), 'updates')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}
const logFile = () => join(updatesDir(), 'install.log')
const pendingFile = () => join(updatesDir(), 'pending.json')

// ---------- 状态 ----------
let state: UpdateState = { status: 'idle', current: '', repo: '', canAutoInstall: false }

/** 默认更新源：优先读打包进应用的 package.json 里的 repository（发布时只需改这一处），其次用 update-config.ts 里的常量 */
function packageRepo(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'))
    const r = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || ''
    const m = /(?:github\.com[/:]|^github:|^)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(String(r).trim())
    return m ? m[1] : ''
  } catch {
    return ''
  }
}
function repoOf(): string {
  return (store.getSettings().updateRepo || '').trim() || packageRepo() || DEFAULT_UPDATE_REPO
}
const validRepo = (r: string) => /^[\w.-]+\/[\w.-]+$/.test(r)

function setState(p: Partial<UpdateState>) {
  state = { ...state, ...p, current: app.getVersion(), repo: repoOf() }
  emit('update:state', state)
}
export const getUpdateState = (): UpdateState => ({ ...state, current: app.getVersion(), repo: repoOf() })

// ---------- 能否应用内安装 ----------
function macAppPath(): string {
  // .../DeskCode.app/Contents/MacOS/DeskCode
  return dirname(dirname(dirname(process.execPath)))
}
function installTarget(): string {
  if (DRY_RUN() && process.env.DESKCODE_UPDATE_TARGET) return process.env.DESKCODE_UPDATE_TARGET
  return process.platform === 'darwin' ? macAppPath() : dirname(process.execPath)
}
function computeInstallability(): { ok: boolean; reason?: string } {
  if (DRY_RUN()) return { ok: true }
  if (!app.isPackaged) return { ok: false, reason: '当前是从源码运行（开发模式）。请执行 git pull 后重新启动即可更新。' }
  if (process.platform === 'darwin') {
    const p = macAppPath()
    if (!p.endsWith('.app')) return { ok: false, reason: '无法定位应用位置，请手动下载安装。' }
    if (p.includes('/AppTranslocation/') || p.startsWith('/Volumes/')) return { ok: false, reason: '应用正在从下载目录或磁盘映像里运行。请先把 DeskCode.app 拖进“应用程序”，再用它启动，之后即可自动更新。' }
    try {
      accessSync(dirname(p), constants.W_OK)
    } catch {
      return { ok: false, reason: `没有权限替换 ${p}，请手动下载安装。` }
    }
    return { ok: true }
  }
  if (process.platform === 'win32') {
    try {
      accessSync(dirname(process.execPath), constants.W_OK)
    } catch {
      return { ok: false, reason: '安装目录没有写入权限（可能装在 Program Files），请手动下载安装。' }
    }
    return { ok: true }
  }
  return { ok: false, reason: '当前系统暂不支持应用内更新，请手动下载安装。' }
}

// ---------- 网络 ----------
async function prepareNet() {
  const proxy = (store.getSettings().proxy || '').trim()
  try {
    if (proxy) {
      await session.defaultSession.setProxy({ proxyRules: proxy })
      proxyApplied = true
    } else if (proxyApplied) {
      await session.defaultSession.setProxy({ mode: 'system' })
      proxyApplied = false
    }
  } catch (e) {
    console.warn('[update] 设置代理失败', e)
  }
}
const token = () => {
  const enc = store.getSettings().updateTokenEnc
  return enc ? store.decryptSecret(enc) : ''
}
function headers(extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { 'User-Agent': `DeskCode/${app.getVersion()}`, 'X-GitHub-Api-Version': '2022-11-28', ...extra }
  const t = token()
  if (t) h.Authorization = `Bearer ${t}`
  return h
}
function withTimeout(ms: number, outer?: AbortSignal) {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(new Error('timeout')), ms)
  outer?.addEventListener('abort', () => c.abort(outer.reason))
  return { signal: c.signal, done: () => clearTimeout(t) }
}
function explain(e: any): string {
  const m = String(e?.message || e)
  if (/timeout|aborted/i.test(m)) return '连接 GitHub 超时。网络不通时可在设置里填写代理，或使用“下载加速前缀”。'
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_INTERNET_DISCONNECTED/i.test(m)) return '网络不可用，无法连接 GitHub。'
  if (/ERR_CONNECTION_(REFUSED|RESET|CLOSED|TIMED_OUT|FAILED)|ERR_SSL|ERR_CERT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed/i.test(m)) return '无法连接到 GitHub（连接被拒绝或中途断开）。请检查网络；访问不稳定时可在设置里填写代理或下载加速前缀。'
  if (/ERR_PROXY|ERR_TUNNEL/i.test(m)) return '代理连接失败，请检查设置里的代理地址。'
  return m
}

interface GhAsset {
  name: string
  size: number
  url: string
  browser_download_url: string
  digest?: string | null
}
interface GhRelease {
  tag_name: string
  name?: string
  body?: string
  html_url: string
  published_at?: string
  prerelease?: boolean
  draft?: boolean
  assets: GhAsset[]
}

function assetKey(): string {
  const plat = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
  return `${plat}-${process.arch}.zip`
}
const pickAsset = (r: GhRelease) => (r.assets || []).find((a) => a.name.toLowerCase().endsWith(assetKey().toLowerCase()))

async function fetchLatest(repo: string, signal?: AbortSignal): Promise<GhRelease> {
  await prepareNet()
  const t = withTimeout(15000, signal)
  try {
    const res = await net.fetch(`${API_BASE()}/repos/${repo}/releases/latest`, { headers: headers({ Accept: 'application/vnd.github+json' }), signal: t.signal })
    if (res.status === 404) throw new Error(token() ? '没有找到已发布的版本（仓库名不对，或还没有发布 Release，或 Token 没有读取权限）。' : '没有找到已发布的版本（仓库名不对、还没有发布 Release，或是私有仓库——私有仓库需要在设置里填写只读 Token）。')
    if (res.status === 401) throw new Error('更新用的 Token 无效或已过期，请在设置里重新填写。')
    if (res.status === 403 || res.status === 429) throw new Error('GitHub 访问过于频繁，请稍后再试（填写 Token 可提高额度）。')
    if (!res.ok) throw new Error(`GitHub 返回了 ${res.status}`)
    return (await res.json()) as GhRelease
  } finally {
    t.done()
  }
}

// ---------- 检查 ----------
export async function checkForUpdate(opts: { manual: boolean }): Promise<UpdateState> {
  if (['checking', 'downloading', 'installing'].includes(state.status)) return getUpdateState()
  // 已经下载好了新版本，后台定时检查不要把状态冲掉
  if (state.status === 'ready' && !opts.manual) return getUpdateState()
  const repo = repoOf()
  const inst = computeInstallability()
  setState({ canAutoInstall: inst.ok, manualReason: inst.reason })
  if (!validRepo(repo)) {
    if (opts.manual) setState({ status: 'error', error: '还没有配置更新源。请在“设置 → 关于与更新”里填写 GitHub 仓库（格式：用户名/仓库名）。' })
    return getUpdateState()
  }
  oplog(opts.manual ? 'user' : 'system', 'update.check', { detail: `${repo} · 当前 v${app.getVersion()}` })
  const prev = state
  setState({ status: 'checking', error: undefined })
  try {
    const rel = await fetchLatest(repo)
    if (rel.draft) throw new Error('最新的发布还是草稿。')
    const version = String(rel.tag_name || '').replace(/^v/i, '')
    const asset = pickAsset(rel)
    const info: UpdateInfo = {
      version,
      name: rel.name || `v${version}`,
      notes: rel.body || '',
      publishedAt: rel.published_at || '',
      pageUrl: rel.html_url,
      assetName: asset?.name,
      assetSize: asset?.size
    }
    const lastCheck = Date.now()
    if (!isNewer(version, app.getVersion())) {
      setState({ status: 'uptodate', info: undefined, lastCheck, error: undefined })
      resolveUpdateNotifs()
      oplog('system', 'update.uptodate', { detail: `最新 v${version}，当前 v${app.getVersion()}` })
      return getUpdateState()
    }
    if (!opts.manual && store.getSettings().skippedVersion === version) {
      setState({ status: 'uptodate', info: undefined, lastCheck })
      return getUpdateState()
    }
    // 这个版本已经下载并校验好了：保持“待重启”状态，不要重复下载
    if (prev.status === 'ready' && prev.info?.version === version && readyDir) {
      setState({ status: 'ready', info: prev.info, lastCheck, error: undefined })
      return getUpdateState()
    }
    oplog('system', 'update.found', { detail: `v${app.getVersion()} → v${version}${asset ? '' : '（没有适合本机的安装包）'}` })
    setState({ status: 'available', info, lastCheck, error: undefined })
    const auto = store.getSettings().updateMode === 'auto' && inst.ok && !!asset
    if (notifiedFound !== version) {
      notifiedFound = version
      notify({
        kind: 'system',
        level: auto ? 'normal' : 'strong',
        title: `发现新版本 v${version}`,
        body: auto ? `当前 v${app.getVersion()}，正在后台下载，完成后会再提醒你重启更新。` : `当前 v${app.getVersion()}。点击查看更新内容，并选择“下载并更新”。`,
        ref: `update:${version}`
      })
    }
    if (auto) void downloadUpdate({ manual: false })
    return getUpdateState()
  } catch (e: any) {
    const msg = explain(e)
    oplog('system', 'update.check.fail', { detail: msg })
    setState({ status: opts.manual ? 'error' : state.status === 'checking' ? 'idle' : state.status, error: opts.manual ? msg : undefined, lastCheck: Date.now() })
    return getUpdateState()
  }
}

// ---------- 下载 + 校验 + 解压 ----------
function mirror(url: string): string {
  const m = (store.getSettings().updateMirror || '').trim()
  return m ? m.replace(/\/*$/, '/') + url : url
}

async function expectedSha256(rel: GhRelease, asset: GhAsset, signal: AbortSignal): Promise<string | null> {
  const d = asset.digest?.match(/^sha256:([0-9a-f]{64})$/i)
  if (d) return d[1].toLowerCase()
  const sums = (rel.assets || []).find((a) => /^sha256sums(\.txt)?$/i.test(a.name))
  if (!sums) return null
  const t = withTimeout(20000, signal)
  try {
    const priv = !!token()
    // 校验值必须直接从 GitHub 取，不能经过“下载加速前缀”——否则镜像可以同时篡改文件和校验值
    const res = await net.fetch(priv ? sums.url : sums.browser_download_url, { headers: headers(priv ? { Accept: 'application/octet-stream' } : {}), signal: t.signal })
    if (!res.ok) return null
    const line = (await res.text()).split(/\r?\n/).find((l) => l.trim().endsWith(asset.name))
    const m = line?.match(/^([0-9a-f]{64})\s/i)
    return m ? m[1].toLowerCase() : null
  } catch {
    return null
  } finally {
    t.done()
  }
}

async function extract(zip: string, out: string) {
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  if (process.platform === 'darwin') {
    // ditto 能正确还原 .app 里的符号链接、权限和资源叉
    await execFileP('/usr/bin/ditto', ['-x', '-k', zip, out], { timeout: 300000 })
  } else if (process.platform === 'win32') {
    try {
      await execFileP('tar.exe', ['-xf', zip, '-C', out], { timeout: 300000, windowsHide: true })
    } catch {
      const q = (s: string) => s.replace(/'/g, "''")
      await execFileP('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${q(zip)}' -DestinationPath '${q(out)}' -Force`], { timeout: 300000, windowsHide: true })
    }
  } else {
    await execFileP('unzip', ['-q', '-o', zip, '-d', out], { timeout: 300000 })
  }
}

export async function downloadUpdate(opts: { manual: boolean }): Promise<UpdateState> {
  const info = state.info
  if (!info || state.status === 'downloading') return getUpdateState()
  if (state.status !== 'available' && state.status !== 'error') return getUpdateState()
  const repo = repoOf()
  dlAbort = new AbortController()
  const signal = dlAbort.signal
  if (opts.manual) resolveUpdateNotifs() // 用户已经做出决定
  oplog(opts.manual ? 'user' : 'system', 'update.download.start', { detail: `v${info.version}` })
  setState({ status: 'downloading', progress: { received: 0, total: info.assetSize || 0 }, error: undefined })
  try {
    const rel = await fetchLatest(repo, signal)
    if (String(rel.tag_name).replace(/^v/i, '') !== info.version) throw new Error('发布页刚刚又有了更新的版本，请重新检查更新。')
    const asset = pickAsset(rel)
    if (!asset) throw new Error(`新版本里没有适合这台电脑（${assetKey().replace('.zip', '')}）的安装包，请到发布页手动下载。`)
    const dir = join(updatesDir(), info.version)
    mkdirSync(dir, { recursive: true })
    const zip = join(dir, asset.name)
    const priv = !!token()
    const url = priv ? asset.url : mirror(asset.browser_download_url)
    // 先拿校验值再下载：走了加速前缀却没有可信校验值时，直接放弃，不浪费流量
    const want = await expectedSha256(rel, asset, signal)
    if (!want && url !== asset.browser_download_url && url !== asset.url) {
      throw new Error('已启用“下载加速前缀”，但这个发布里没有可直接从 GitHub 获取的校验值（SHA-256），为安全起见已放弃。请清空加速前缀后重试，或到发布页手动下载。')
    }
    const res = await net.fetch(url, { headers: headers(priv ? { Accept: 'application/octet-stream' } : {}), signal })
    if (!res.ok || !res.body) throw new Error(`下载失败（HTTP ${res.status}）`)
    const total = Number(res.headers.get('content-length')) || asset.size || 0
    const hash = createHash('sha256')
    const out = createWriteStream(zip)
    const reader = res.body.getReader()
    let received = 0
    let lastEmit = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      if (!out.write(value)) await once(out, 'drain')
      received += value.length
      const now = Date.now()
      if (now - lastEmit > 250) {
        lastEmit = now
        setState({ progress: { received, total } })
      }
    }
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())))
    const got = hash.digest('hex')
    if (want && want !== got) {
      rmSync(zip, { force: true })
      throw new Error('下载的文件校验失败（SHA-256 不一致），已丢弃。请重试；如果反复出现，请到发布页手动下载。')
    }
    oplog('system', 'update.download.verified', { detail: want ? `sha256 ${got.slice(0, 12)}… 校验通过` : '发布里没有校验值，已跳过校验' })
    setState({ progress: { received, total: total || received } })
    const unpacked = join(dir, 'unpacked')
    await extract(zip, unpacked)
    const exe = process.platform === 'darwin' ? join(unpacked, 'DeskCode.app', 'Contents', 'MacOS', 'DeskCode') : process.platform === 'win32' ? join(unpacked, 'DeskCode.exe') : unpacked
    if (!existsSync(exe)) throw new Error('解压后的安装包不完整，已放弃更新。')
    readyDir = unpacked
    rmSync(zip, { force: true })
    setState({ status: 'ready', progress: undefined })
    oplog('system', 'update.download.done', { detail: `v${info.version} 已就绪` })
    if (notifiedReady !== info.version) {
      notifiedReady = info.version
      notify({ kind: 'system', level: 'strong', title: `新版本 v${info.version} 已下载好`, body: '点击“重启并更新”即可完成。正在运行的任务会被中断，建议等它们结束后再更新。', ref: `update:${info.version}` })
    }
  } catch (e: any) {
    if (signal.aborted && String(signal.reason?.message || signal.reason) !== 'timeout') {
      setState({ status: 'available', progress: undefined })
      oplog('user', 'update.download.cancel', { detail: `v${info.version}` })
    } else {
      const msg = explain(e)
      oplog('system', 'update.download.fail', { detail: msg })
      setState({ status: 'error', error: msg, progress: undefined })
      if (!opts.manual) notify({ kind: 'error', level: 'normal', title: '新版本下载失败', body: `${msg} 可在“设置 → 关于与更新”里重试或手动下载。` })
    }
  } finally {
    dlAbort = null
  }
  return getUpdateState()
}
export function cancelDownload() {
  dlAbort?.abort(new Error('cancel'))
}

// ---------- 安装并重启 ----------
// 路径一律通过环境变量传给脚本，避免空格、中文路径引起的转义问题。
export function macScript(): string {
  return `#!/bin/bash
# DeskCode 更新脚本：等待旧进程退出 -> 备份旧版本 -> 拷入新版本 -> 清除隔离标记 -> 重新打开；失败则回滚。
exec >>"$DC_LOG" 2>&1
echo "[$(date '+%F %T')] 开始更新 pid=$DC_PID"
for i in $(seq 1 120); do kill -0 "$DC_PID" 2>/dev/null || break; sleep 0.5; done
BACKUP="$DC_TARGET.old"
rm -rf "$BACKUP"
if [ -d "$DC_TARGET" ]; then
  mv "$DC_TARGET" "$BACKUP" || { echo "备份旧版本失败，放弃更新"; [ -n "$DC_NO_OPEN" ] || open "$DC_TARGET"; exit 1; }
fi
if command -v ditto >/dev/null 2>&1; then ditto "$DC_NEW" "$DC_TARGET"; else cp -a "$DC_NEW" "$DC_TARGET"; fi
if [ ! -x "$DC_TARGET/Contents/MacOS/DeskCode" ]; then
  echo "拷贝新版本失败，回滚"
  rm -rf "$DC_TARGET"; mv "$BACKUP" "$DC_TARGET"; [ -n "$DC_NO_OPEN" ] || open "$DC_TARGET"; exit 1
fi
xattr -cr "$DC_TARGET" 2>/dev/null
echo "新版本已就位"
[ -n "$DC_NO_OPEN" ] || open "$DC_TARGET"
`
}
export function winScript(): string {
  // 只用 ASCII，避免 cmd 代码页问题
  return `@echo off
rem DeskCode updater: wait for the old process to exit, copy the new files over, restart.
set "N=0"
:wait
set /a N+=1
if %N% GTR 90 goto copy
tasklist /FI "PID eq %DC_PID%" 2>nul | find "%DC_PID%" >nul
if errorlevel 1 goto copy
timeout /t 1 /nobreak >nul
goto wait
:copy
echo [%date% %time%] copy start >> "%DC_LOG%"
robocopy "%DC_NEW%" "%DC_TARGET%" /E /IS /IT /R:10 /W:1 /NFL /NDL /NJH /NJS >> "%DC_LOG%" 2>&1
if errorlevel 8 echo robocopy failed >> "%DC_LOG%"
start "" "%DC_TARGET%\\DeskCode.exe"
`
}

export function installUpdate(): { ok: boolean; error?: string } {
  if (state.status !== 'ready' || !state.info || !readyDir) return { ok: false, error: '新版本还没有准备好。' }
  const inst = computeInstallability()
  if (!inst.ok) return { ok: false, error: inst.reason }
  const target = installTarget()
  const newPath = process.platform === 'darwin' || DRY_RUN() ? join(readyDir, 'DeskCode.app') : readyDir
  oplog('user', 'update.install', { detail: `v${app.getVersion()} → v${state.info.version}` })
  try {
    writeFileSync(pendingFile(), JSON.stringify({ from: app.getVersion(), to: state.info.version, ts: Date.now(), target, backup: process.platform === 'darwin' || DRY_RUN() ? `${target}.old` : '', dir: join(updatesDir(), state.info.version) }), 'utf8')
    writeFileSync(logFile(), `\n=== ${new Date().toISOString()} v${app.getVersion()} -> v${state.info.version}\n`, { flag: 'a' })
    const env = { ...process.env, DC_PID: String(process.pid), DC_NEW: newPath, DC_TARGET: target, DC_LOG: logFile(), ...(DRY_RUN() ? { DC_NO_OPEN: '1' } : {}) }
    resolveUpdateNotifs()
    setState({ status: 'installing' })
    if (DRY_RUN()) {
      // 测试模式：真实执行 macOS 脚本里的替换逻辑（在 Linux 上用 cp 代替 ditto），但不退出
      oplog('system', 'update.install.dryrun', { detail: `target=${target} new=${newPath}` })
      if (process.platform !== 'win32') {
        const sh = join(updatesDir(), 'install.sh')
        writeFileSync(sh, macScript(), { mode: 0o755 })
        spawn('/bin/bash', [sh], { detached: true, stdio: 'ignore', env: { ...env, DC_PID: '999999' } }).unref()
      }
      return { ok: true }
    }
    if (process.platform === 'darwin') {
      const sh = join(updatesDir(), 'install.sh')
      writeFileSync(sh, macScript(), { mode: 0o755 })
      spawn('/bin/bash', [sh], { detached: true, stdio: 'ignore', env }).unref()
    } else if (process.platform === 'win32') {
      const cmd = join(updatesDir(), 'install.cmd')
      writeFileSync(cmd, winScript().replace(/\r?\n/g, '\r\n'), 'utf8')
      spawn('cmd.exe', ['/c', cmd], { detached: true, stdio: 'ignore', env, windowsHide: true }).unref()
    } else {
      setState({ status: 'ready' })
      return { ok: false, error: '当前系统暂不支持应用内更新。' }
    }
    setTimeout(() => app.quit(), 300)
    return { ok: true }
  } catch (e: any) {
    setState({ status: 'ready' })
    return { ok: false, error: String(e?.message || e) }
  }
}

export function skipVersion() {
  const v = state.info?.version
  if (!v) return
  store.patchSettings({ skippedVersion: v })
  oplog('user', 'update.skip', { detail: `v${v}` })
  resolveUpdateNotifs()
  setState({ status: 'uptodate', info: undefined })
}
export function openReleasePage() {
  const url = state.info?.pageUrl || (validRepo(repoOf()) ? `https://github.com/${repoOf()}/releases` : '')
  if (url) void shell.openExternal(url)
  oplog('user', 'update.openPage', { detail: url })
}

/** 站内信里的“更新”类强提醒：用户做出决定后标记为已处理 */
export function resolveUpdateNotifs() {
  let changed = false
  for (const n of store.allNotifications()) {
    if (n.ref?.startsWith('update:') && !n.handled) {
      store.patchNotification(n.id, { handled: true, read: true })
      changed = true
    }
  }
  if (changed) {
    emit('notify:changed', null)
    refreshBadge()
  }
}

// ---------- 启动 ----------
function afterRestartCheck() {
  try {
    if (!existsSync(pendingFile())) return
    const p = JSON.parse(readFileSync(pendingFile(), 'utf8')) as { from: string; to: string; backup?: string; dir?: string }
    rmSync(pendingFile(), { force: true })
    if (p.to === app.getVersion()) {
      oplog('system', 'update.installed', { detail: `v${p.from} → v${p.to}` })
      resolveUpdateNotifs() // 之前关于这次更新的强提醒都算处理完了
      notify({ kind: 'system', level: 'normal', title: `已更新到 v${p.to}`, body: `从 v${p.from} 更新成功。` })
      if (p.backup) rmSync(p.backup, { recursive: true, force: true })
      if (p.dir) rmSync(p.dir, { recursive: true, force: true })
    } else if (p.from === app.getVersion()) {
      oplog('system', 'update.install.fail', { detail: `仍是 v${app.getVersion()}，目标 v${p.to}；日志 ${logFile()}` })
      notify({ kind: 'error', level: 'strong', title: '上次更新没有完成', body: `当前仍是 v${app.getVersion()}。请到发布页手动下载安装；排查日志：${logFile()}`, ref: `update:failed:${p.to}` })
    }
  } catch (e) {
    console.warn('[update] 检查上次更新结果失败', e)
  }
}

export function initUpdater(opts: { emit: Emit; getWin: () => BrowserWindow | null }) {
  emit = opts.emit
  const inst = computeInstallability()
  state = { status: 'idle', current: app.getVersion(), repo: repoOf(), canAutoInstall: inst.ok, manualReason: inst.reason }
  afterRestartCheck()
  const schedule = () => {
    if (!store.getSettings().autoCheckUpdate) return
    if (state.lastCheck && Date.now() - state.lastCheck < MIN_AUTO_GAP_MS) return
    void checkForUpdate({ manual: false })
  }
  setTimeout(schedule, Number(process.env.DESKCODE_UPDATE_DELAY_MS || 8000))
  timer = setInterval(schedule, CHECK_EVERY_MS)
  timer.unref?.()
}
