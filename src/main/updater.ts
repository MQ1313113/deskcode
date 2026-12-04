import { app, net, session, shell, type BrowserWindow } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { isNewer } from '@shared/version'
import { DEFAULT_UPDATE_REPO } from '@shared/update-config'
import { assertStableRelease, isStableUpdateVersion, stableUpdateAsset } from '@shared/stableUpdates'
import type { UpdateInfo, UpdateState } from '@shared/types'
import { BUILTIN_MIRRORS, download, isTransient, mirrorLabel, sha256File, type DlSource } from './download'
import { notify, refreshBadge } from './notify'
import { oplog } from './oplog'
import * as store from './store'
import { validateZip } from './stableUpdateZip'
import { WINDOWS_HELPER_BASE64, WINDOWS_HELPER_SHA256 } from './windows-updater/helper-resource'

const execFileP = promisify(execFile)
type Emit = (channel: string, payload: any) => void

let emit: Emit = () => undefined
let timer: NodeJS.Timeout | null = null
let startupTimer: NodeJS.Timeout | null = null
let updaterInitialized = false
let dlAbort: AbortController | null = null
let proxyApplied = false
let readyDir = '' // 解压好的新版本所在目录
type WindowsKind = 'portable' | 'installed' | 'blocked'
let windowsKind: WindowsKind = 'portable'
let windowsPayload: { kind: WindowsKind; version: string; source: string; installerHash?: string; exeHash?: string; asarHash?: string } | null = null
let macPayload: { version: string; zip: string; zipHash: string; exeHash: string; asarHash: string } | null = null
let activeWinJob: { id: string; cancel: string; cancelled: boolean } | null = null
let notifiedFound = ''
let notifiedReady = ''
let apiBlockedUntil = 0 // 接口额度恢复时间；在此之前直接走备用通道，不再浪费请求
let lastRel: { rel: GhRelease; at: number; repo: string } | null = null // 最近一次查到的发布信息，下载时复用，少一次请求
/** 下载失败后的自动续传重试（已下载的部分会保留） */
let autoRetry: { version: string; n: number; timer: NodeJS.Timeout | null } = { version: '', n: 0, timer: null }
const MAX_AUTO_RETRY = 3
const RETRY_DELAY_MS = () => Number(process.env.DESKCODE_UPDATE_RETRY_MS) || 60_000
const clearAutoRetry = () => {
  if (autoRetry.timer) clearTimeout(autoRetry.timer)
  autoRetry.timer = null
}

const API_BASE = () => ((!app.isPackaged && process.env.DESKCODE_UPDATE_API) || 'https://api.github.com').replace(/\/+$/, '')
/**
 * 备用通道：github.com 的网页地址（发布页跳转、发布附件、源码原文件）不占 GitHub 接口的匿名额度。
 * 接口匿名额度按“网络出口 IP”计算，每小时 60 次；共用代理 / VPN 节点或公司网络里很容易被别人用完。
 */
const WEB_BASE = () => ((!app.isPackaged && process.env.DESKCODE_UPDATE_WEB) || 'https://github.com').replace(/\/+$/, '')
const RAW_BASE = () => ((!app.isPackaged && process.env.DESKCODE_UPDATE_RAW) || 'https://raw.githubusercontent.com').replace(/\/+$/, '')
/** 仅用于自动化测试：走完整流程，但不真正替换文件、不退出 */
const DRY_RUN = () => !app.isPackaged && !!process.env.DESKCODE_UPDATE_DRYRUN
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
const MIN_AUTO_GAP_MS = 60 * 60 * 1000

const updatesDir = () => {
  const d = join(app.getPath('userData'), 'updates')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}
const logFile = () => join(updatesDir(), 'install.log')
const pendingFile = () => join(updatesDir(), 'pending.json')

/** GUI 子系统 helper 嵌入 JS，随现有 app.asar 打包，无需额外资源钩子。
 * 固定内容哈希目录可避免在更新期间覆盖正在运行的 helper。 */
function windowsHelper(): string {
  const dir = join(updatesDir(), 'windows-helper', WINDOWS_HELPER_SHA256)
  const exe = join(dir, 'helper.exe')
  const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex')
  if (existsSync(exe) && hash(readFileSync(exe)) === WINDOWS_HELPER_SHA256) return exe
  const bytes = Buffer.from(WINDOWS_HELPER_BASE64, 'base64')
  if (hash(bytes) !== WINDOWS_HELPER_SHA256) throw new Error('更新助手资源校验失败，请到发布页手动下载安装。')
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `helper-${randomUUID()}.tmp`)
  try { writeFileSync(tmp, bytes); renameSync(tmp, exe) } finally { rmSync(tmp, { force: true }) }
  return exe
}
async function detectWindowsKind(): Promise<WindowsKind> {
  if (process.platform !== 'win32' || DRY_RUN()) return windowsKind
  // 非 detached 的 GUI 程序可直接获取 stdout；不会启动任何控制台。
  const r = await execFileP(windowsHelper(), ['--probe', process.execPath], { timeout: 5000, windowsHide: true, encoding: 'utf8' })
  const k = r.stdout.trim()
  if (!['portable', 'installed', 'blocked'].includes(k)) throw new Error('无法识别 Windows 安装位置，请到发布页手动下载安装。')
  windowsKind = k as WindowsKind
  return windowsKind
}
function readHelperResult(path: string): { phase?: string; reason?: string; win32?: number } | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
function helperFailure(reason?: string): string {
  if (reason === 'parent-exit-timeout-no-files-changed') return '应用在 60 秒内没有退出，更新已安全停止，没有替换任何文件。请先结束任务与服务后重试。'
  if (reason?.startsWith('cancelled')) return '更新已取消，没有继续安装。'
  if (reason === 'nsis-single-quote-path-unsupported') return '当前 NSIS 安装器无法安全处理安装目录中的单引号，更新已停止，应用不会退出。请从发布页手动安装到合适目录；免安装 ZIP 更新不受此限制。'
  if (reason === 'helper-interrupted') return '上次更新助手意外中断，无法确认安装完成。请保留安装包、恢复备份与日志，核对原安装目录后手动处理。'
  if (reason === 'installer-nonzero-exit') return '安装器报告失败，未自动重启。请保留安装包与日志，关闭应用后到发布页手动安装。'
  if (reason === 'installation-timeout') return '安装超过 10 分钟，更新已停止，未自动重启。请查看日志并手动处理，勿直接删除恢复备份。'
  if (reason === 'old-file-locked') return '安装文件仍被占用，更新已停止并尝试回滚。请关闭相关进程后重试；恢复备份与日志已保留。'
  if (reason === 'restart-launch-failed') return '新版本已核验，但自动启动失败。请从原安装目录手动打开 DeskCode.exe。'
  return `更新助手未完成安装${reason ? `（${reason}）` : ''}，未自动重启。请查看日志，必要时到发布页手动下载安装。`
}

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
    if (windowsKind === 'blocked') return { ok: false, reason: '此安装为系统级安装，或卸载登记与当前目录不一致。为避免更新到错误位置，请从发布页手动下载安装；免安装版不会自动转为安装版。' }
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
  if (/ERR_NETWORK_CHANGED/i.test(m)) return '网络发生了切换（Wi-Fi、VPN 或代理重新连接），连接被中断。'
  if (/ERR_NETWORK_IO_SUSPENDED/i.test(m)) return '电脑休眠导致连接中断。'
  if (/^stall$/i.test(m)) return '连接长时间没有收到数据。'
  if (/timeout|aborted/i.test(m)) return '连接 GitHub 超时。网络不通时可在设置里填写代理，或使用“下载加速前缀”。'
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_INTERNET_DISCONNECTED/i.test(m)) return '网络不可用，无法连接 GitHub。'
  if (/ERR_CONNECTION_(REFUSED|RESET|CLOSED|TIMED_OUT|FAILED|ABORTED)|ERR_EMPTY_RESPONSE|ERR_HTTP2|ERR_QUIC|ERR_SSL|ERR_CERT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed/i.test(m)) return '无法连接到 GitHub（连接被拒绝或中途断开）。请检查网络；访问不稳定时可在设置里填写代理或下载加速前缀。'
  if (/ERR_PROXY|ERR_TUNNEL/i.test(m)) return '代理连接失败，请检查设置里的代理地址。'
  return m
}

/** 检查更新的请求碰上网络波动（如 ERR_NETWORK_CHANGED）时自动再试两次 */
async function retryNet<T>(fn: () => Promise<T>, signal?: AbortSignal, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (signal?.aborted || i >= tries || e instanceof ApiUnavailable || !isTransient(e)) throw e
      await new Promise((r) => setTimeout(r, 1200 * i))
    }
  }
}

interface GhAsset {
  name: string
  size: number
  url: string
  browser_download_url: string
  digest?: string | null
  state?: string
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
  if (process.platform === 'win32' && windowsKind === 'installed' && !DRY_RUN()) return `win-${process.arch}-setup.exe`
  return `${plat}-${process.arch}.zip`
}
const pickAsset = (r: GhRelease) => stableUpdateAsset(r, assetKey())

/** 接口暂时用不了（额度用完 / 服务异常），可以改走备用通道 */
class ApiUnavailable extends Error {
  constructor(
    public resetAt: number, // 额度恢复时间（毫秒）；0 = 不是额度问题
    public detail: string
  ) {
    super(detail || 'api unavailable')
  }
}
const hhmm = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })

async function fetchLatestApi(repo: string, signal?: AbortSignal): Promise<GhRelease> {
  const t = withTimeout(15000, signal)
  try {
    const res = await net.fetch(`${API_BASE()}/repos/${repo}/releases/latest`, { headers: headers({ Accept: 'application/vnd.github+json' }), signal: t.signal })
    if (res.status === 404) throw new Error(token() ? '没有找到已发布的版本（仓库名不对，或还没有发布 Release，或 Token 没有读取权限）。' : '没有找到已发布的版本（仓库名不对、还没有发布 Release，或是私有仓库——私有仓库需要在设置里填写只读 Token）。')
    if (res.status === 401) throw new Error('更新用的 Token 无效或已过期，请在设置里重新填写。')
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining')
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000
      const retry = Number(res.headers.get('retry-after')) * 1000
      let msg = ''
      try {
        msg = String(((await res.json()) as any)?.message || '')
      } catch {
        /* 忽略 */
      }
      if (token() && remaining !== '0' && res.status === 403 && !/rate limit/i.test(msg)) throw new Error('Token 没有读取这个仓库发布内容的权限（需要 Contents 只读），请在设置里检查。')
      const resetAt = reset > Date.now() ? reset : retry > 0 ? Date.now() + retry : Date.now() + 10 * 60 * 1000
      throw new ApiUnavailable(resetAt, msg)
    }
    if (res.status >= 500) throw new ApiUnavailable(0, `GitHub 接口返回了 ${res.status}`)
    if (!res.ok) throw new Error(`GitHub 返回了 ${res.status}`)
    return (await res.json()) as GhRelease
  } finally {
    t.done()
  }
}

/** CHANGELOG.md 里某个版本的小节（与 scripts/release.mjs 生成 Release 说明的规则一致） */
function changelogSection(md: string, ver: string): string {
  const lines = md.split(/\r?\n/)
  const esc = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const start = lines.findIndex((l) => new RegExp(`^##\\s+\\[?v?${esc}\\]?(\\s|$|-)`).test(l))
  if (start < 0) return ''
  let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l))
  if (end < 0) end = lines.length
  return lines.slice(start + 1, end).join('\n').trim()
}

/**
 * 只看跳转去向、不跟过去。Electron 的 net.fetch 跟随跳转后拿不到最终地址（url 为空），
 * redirect: 'manual' 又会直接报错，所以这里用 net.request 的 redirect 事件（同样走设置里的代理）。
 */
function peekRedirect(url: string, hdrs: Record<string, string>, signal: AbortSignal): Promise<{ status: number; location: string }> {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, method: 'HEAD', redirect: 'manual' })
    for (const [k, v] of Object.entries(hdrs)) req.setHeader(k, v)
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () =>
      finish(() => {
        req.abort()
        reject(new Error(String((signal.reason as any)?.message || 'aborted')))
      })
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort)
    req.on('redirect', (status, _method, redirectUrl) =>
      finish(() => {
        resolve({ status, location: redirectUrl })
        req.abort()
      })
    )
    req.on('response', (res) =>
      finish(() => {
        resolve({ status: res.statusCode, location: '' })
        res.on('data', () => undefined)
        res.on('error', () => undefined)
      })
    )
    req.on('error', (e) => finish(() => reject(e)))
    req.end()
  })
}

/**
 * 备用通道：不调用接口，直接用网页地址拼出和接口一样的发布信息。
 * - 最新版本：/releases/latest 会跳转到 /releases/tag/vX.Y.Z
 * - 安装包与校验值：发布附件 SHA256SUMS.txt（直接从 GitHub 取，不经过下载加速前缀）
 * - 更新内容：该版本标签下的 CHANGELOG.md
 */
async function fetchLatestWeb(repo: string, signal?: AbortSignal): Promise<GhRelease> {
  const web = WEB_BASE()
  const h = { 'User-Agent': `DeskCode/${app.getVersion()}` }
  const t = withTimeout(25000, signal)
  try {
    const r = await peekRedirect(`${web}/${repo}/releases/latest`, h, t.signal)
    const m = /\/releases\/tag\/([^/?#]+)\/?(?:[?#].*)?$/.exec(r.location)
    if (r.status === 404 || (r.status < 400 && !m)) throw new Error('没有找到已发布的版本（仓库名不对、还没有发布 Release，或是私有仓库——私有仓库需要在设置里填写只读 Token）。')
    if (!m) throw new Error(`GitHub 网页返回了 ${r.status}`)
    const tag = decodeURIComponent(m[1])
    assertStableRelease({ tag_name: tag })
    const version = tag.replace(/^v/i, '')
    const dl = (name: string) => `${web}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
    const assets: GhAsset[] = []
    const sums = await net.fetch(dl('SHA256SUMS.txt'), { headers: h, signal: t.signal })
    if (sums.ok) {
      for (const line of (await sums.text()).split(/\r?\n/)) {
        const mm = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
        if (mm) assets.push({ name: mm[2], size: 0, url: '', browser_download_url: dl(mm[2]), digest: `sha256:${mm[1].toLowerCase()}` })
      }
    }
    const mine = pickAsset({ tag_name: tag, assets } as GhRelease)
    if (mine) {
      try {
        const hr = await net.fetch(mine.browser_download_url, { method: 'HEAD', headers: h, signal: t.signal })
        mine.size = Number(hr.headers.get('content-length')) || 0
      } catch {
        /* 大小拿不到不影响更新 */
      }
    }
    let notes = ''
    try {
      const cr = await net.fetch(`${RAW_BASE()}/${repo}/${encodeURIComponent(tag)}/CHANGELOG.md`, { headers: h, signal: t.signal })
      if (cr.ok) notes = changelogSection(await cr.text(), version)
    } catch {
      /* 更新内容拿不到不影响更新 */
    }
    return { tag_name: tag, name: `v${version}`, body: notes, html_url: r.location, published_at: '', assets }
  } finally {
    t.done()
  }
}

/**
 * 一次跨了好几个版本时（比如从 v0.1.1 直接更新到 v0.1.5），把中间每个版本的更新内容都列出来，从新到旧。
 * 读取最新版本标签下的 CHANGELOG.md（网页地址，不占接口额度）；读不到就只显示最新版本的说明。
 */
async function cumulativeNotes(repo: string, tag: string, latest: string, current: string): Promise<string | null> {
  if (token()) return null // 私有仓库的原文件需要登录才能读，保持只显示最新版本的说明
  const t = withTimeout(10000)
  try {
    const r = await net.fetch(`${RAW_BASE()}/${repo}/${encodeURIComponent(tag)}/CHANGELOG.md`, { headers: { 'User-Agent': `DeskCode/${app.getVersion()}` }, signal: t.signal })
    if (!r.ok) return null
    const secs: { ver: string; lines: string[] }[] = []
    for (const l of (await r.text()).split(/\r?\n/)) {
      const m = /^##\s+\[?v?(\d+\.\d+\.\d+[\w.-]*)\]?/.exec(l)
      if (m) secs.push({ ver: m[1], lines: [] })
      else if (/^##\s/.test(l)) secs.push({ ver: '', lines: [] })
      else secs[secs.length - 1]?.lines.push(l)
    }
    const pick = secs.filter((x) => isStableUpdateVersion(x.ver) && isNewer(x.ver, current) && !isNewer(x.ver, latest))
    if (pick.length < 2) return null
    return [`从 v${current} 到 v${latest} 共有 ${pick.length} 个版本的更新（从新到旧）：`, ...pick.map((x) => `### v${x.ver}\n${x.lines.join('\n').trim()}`)].join('\n\n')
  } catch {
    return null
  } finally {
    t.done()
  }
}

async function fetchLatest(repo: string, signal?: AbortSignal): Promise<GhRelease> {
  await prepareNet()
  // 填了 Token：只走接口（私有仓库只能这样读；带 Token 的额度是每小时 5000 次）
  if (token()) {
    try {
      return await retryNet(() => fetchLatestApi(repo, signal), signal)
    } catch (e) {
      if (e instanceof ApiUnavailable) throw new Error(e.resetAt ? `GitHub 访问过于频繁（这个 Token 的额度也用完了），约 ${hhmm(e.resetAt)} 恢复。` : `${e.detail}，请稍后再试。`)
      throw e
    }
  }
  if (Date.now() >= apiBlockedUntil) {
    try {
      return await retryNet(() => fetchLatestApi(repo, signal), signal)
    } catch (e) {
      if (!(e instanceof ApiUnavailable)) throw e
      if (e.resetAt) apiBlockedUntil = e.resetAt
      oplog('system', 'update.api.unavailable', {
        detail: e.resetAt ? `GitHub 接口匿名额度已用完（约 ${hhmm(e.resetAt)} 恢复），改走备用通道${e.detail ? `｜${e.detail.slice(0, 160)}` : ''}` : `${e.detail}，改走备用通道`
      })
    }
  }
  try {
    const rel = await retryNet(() => fetchLatestWeb(repo, signal), signal)
    oplog('system', 'update.check.web', { detail: `通过备用通道（github.com 网页地址）获取到 ${rel.tag_name}` })
    return rel
  } catch (e: any) {
    if (signal?.aborted) throw e
    const why = explain(e)
    if (Date.now() < apiBlockedUntil)
      throw new Error(`GitHub 访问过于频繁：同一网络每小时只能匿名查询 60 次，共用的代理 / VPN 节点或公司网络很容易被别人用完，约 ${hhmm(apiBlockedUntil)} 恢复。备用通道也没连上（${why.replace(/[。.]$/, '')}）。可以稍后再试、换个代理节点，或点“发布页”手动下载。`)
    throw new Error(`GitHub 接口暂时不可用，备用通道也没连上（${why.replace(/[。.]$/, '')}）。请稍后再试，或点“发布页”手动下载。`)
  }
}

// ---------- 检查 ----------
export async function checkForUpdate(opts: { manual: boolean }): Promise<UpdateState> {
  if (['checking', 'downloading', 'installing'].includes(state.status)) return getUpdateState()
  // 已经下载好了新版本，后台定时检查不要把状态冲掉
  if (state.status === 'ready' && !opts.manual) return getUpdateState()
  const repo = repoOf()
  try { await detectWindowsKind() } catch (e: any) {
    setState({ status: opts.manual ? 'error' : 'idle', canAutoInstall: false, manualReason: String(e?.message || e), error: opts.manual ? String(e?.message || e) : undefined })
    return getUpdateState()
  }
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
    assertStableRelease(rel)
    lastRel = { rel, at: Date.now(), repo }
    const version = String(rel.tag_name || '').replace(/^v/i, '')
    const asset = pickAsset(rel)
    const info: UpdateInfo = {
      version,
      name: rel.name || `v${version}`,
      // 发布页正文后半部分是安装指南（标记之后），客户端里只显示更新说明
      notes: (rel.body || '').split('<!-- deskcode:install -->')[0].replace(/\s*-{3,}\s*$/, '').trim(),
      publishedAt: rel.published_at || '',
      pageUrl: `https://github.com/${repo}/releases/tag/${encodeURIComponent(rel.tag_name)}`,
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
    const cum = await cumulativeNotes(repo, rel.tag_name, version, app.getVersion())
    if (cum) info.notes = cum
    oplog('system', 'update.found', { detail: `v${app.getVersion()} → v${version}${asset ? '' : '（没有适合本机的安装包）'}${cum ? '（跨多个版本，已汇总中间各版本的更新内容）' : ''}` })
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
  const priv = !!token()
  try {
    return await retryNet(async () => {
      const t = withTimeout(20000, signal)
      try {
        // 校验值必须直接从 GitHub 取，不能经过加速线路——否则镜像可以同时篡改文件和校验值
        const res = await net.fetch(priv ? sums.url : sums.browser_download_url, { headers: headers(priv ? { Accept: 'application/octet-stream' } : {}), signal: t.signal })
        if (!res.ok) return null
        for (const line of (await res.text()).split(/\r?\n/)) {
          const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
          if (m && m[2] === asset.name) return m[1].toLowerCase()
        }
        return null
      } finally {
        t.done()
      }
    }, signal)
  } catch {
    return null
  }
}

/** 内置加速线路（测试时可用 DESKCODE_UPDATE_MIRRORS 覆盖，逗号分隔） */
const mirrorList = () =>
  ((!app.isPackaged && process.env.DESKCODE_UPDATE_MIRRORS) || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .concat(!app.isPackaged && process.env.DESKCODE_UPDATE_MIRRORS ? [] : BUILTIN_MIRRORS)

async function extract(zip: string, out: string) {
  await validateZip(readFileSync(zip), { entries: 20000, total: 2 * 1024 * 1024 * 1024, entry: 512 * 1024 * 1024, symlinks: process.platform === 'darwin' })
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

export async function downloadUpdate(opts: { manual: boolean; retry?: boolean }): Promise<UpdateState> {
  const info = state.info
  if (!info || state.status === 'downloading') return getUpdateState()
  if (state.status !== 'available' && state.status !== 'error') return getUpdateState()
  if (!isStableUpdateVersion(info.version) || info.version.length > 100) {
    setState({ status: 'error', error: '发布版本号不符合安全格式，请到发布页手动下载安装。' })
    return getUpdateState()
  }
  clearAutoRetry()
  if (!opts.retry || autoRetry.version !== info.version) autoRetry = { version: info.version, n: 0, timer: null }
  const repo = repoOf()
  dlAbort = new AbortController()
  const signal = dlAbort.signal
  if (opts.manual) resolveUpdateNotifs() // 用户已经做出决定
  oplog(opts.manual ? 'user' : 'system', 'update.download.start', { detail: `v${info.version}${opts.retry ? `（自动重试第 ${autoRetry.n} 次）` : ''}` })
  setState({ status: 'downloading', progress: { received: 0, total: info.assetSize || 0 }, error: undefined, retryAt: undefined })
  try {
    await detectWindowsKind()
    windowsPayload = null
    macPayload = null
    const fresh = lastRel && lastRel.repo === repo && Date.now() - lastRel.at < 30 * 60 * 1000 && String(lastRel.rel.tag_name).replace(/^v/i, '') === info.version
    const rel = fresh && lastRel ? lastRel.rel : await fetchLatest(repo, signal)
    assertStableRelease(rel)
    if (String(rel.tag_name).replace(/^v/i, '') !== info.version) throw new Error('发布页刚刚又有了更新的版本，请重新检查更新。')
    const asset = pickAsset(rel)
    if (!asset) throw new Error(`新版本里没有适合这台电脑（${assetKey().replace('.zip', '')}）的安装包，请到发布页手动下载。`)
    // 以前没下完的其他版本：断点已经没用了，清掉
    for (const d of readdirSync(updatesDir())) if (/^\d+\.\d+\.\d+/.test(d) && d !== info.version) rmSync(join(updatesDir(), d), { recursive: true, force: true })
    const dir = join(updatesDir(), info.version)
    mkdirSync(dir, { recursive: true })
    const zip = join(dir, asset.name)
    const priv = !!token()
    const settings = store.getSettings()
    const ua = `DeskCode/${app.getVersion()}`
    // 先拿校验值再下载：只有拿到了 GitHub 官方的校验值，才允许经过加速线路
    const want = await expectedSha256(rel, asset, signal)
    if (!want) throw new Error('发布里没有可从 GitHub 官方获取的 SHA-256 校验值，无法安全自动安装。请到发布页手动下载安装。')
    if (basename(asset.name) !== asset.name || /[\\/\x00]/.test(asset.name)) throw new Error('发布附件文件名无效，已放弃更新。')
    const direct: DlSource = priv
      ? { id: 'direct', label: 'GitHub 直连', url: asset.url, headers: headers({ Accept: 'application/octet-stream' }), resolve: true, mirror: false }
      : { id: 'direct', label: 'GitHub 直连', url: asset.browser_download_url, headers: { 'User-Agent': ua }, resolve: true, mirror: false }
    const custom = (settings.updateMirror || '').trim()
    let sources: DlSource[] = [direct]
    let candidates: DlSource[] = []
    if (!priv && want) {
      if (custom) sources = [{ id: 'custom', label: mirrorLabel(custom), url: mirror(asset.browser_download_url), headers: {}, resolve: false, mirror: true, base: 1e12 }, { ...direct, base: 1 }]
      else if (settings.updateAutoMirror !== false) candidates = mirrorList().map((m) => ({ id: `mirror:${m}`, label: mirrorLabel(m), url: m.replace(/\/*$/, '/') + asset.browser_download_url, headers: {}, resolve: false, mirror: true }))
    } else if (custom && !priv) {
      oplog('system', 'update.download.mirror.skip', { detail: '这个发布没有可直接从 GitHub 获取的校验值（SHA-256），为安全起见不使用下载加速前缀，改为直连' })
    }
    const run = (srcs: DlSource[], cands: DlSource[]) =>
      download({
        dest: zip,
        key: [info.version, asset.name, asset.size || '', want || ''].join('|'),
        size: asset.size || undefined,
        sources: srcs,
        candidates: cands,
        proxy: (settings.proxy || '').trim(),
        ua,
        signal,
        onProgress: (p) => state.status === 'downloading' && setState({ progress: p }),
        log: (m) => oplog('system', 'update.download.net', { detail: m })
      })
    let r = await run(sources, candidates)
    let got = await sha256File(zip)
    if (want && want !== got && r.viaMirror) {
      // 加速线路给的数据不对：丢掉，只用 GitHub 直连重新下载一次
      rmSync(zip, { force: true })
      oplog('system', 'update.download.mirror.bad', { detail: `经加速线路下载的文件校验不一致（${r.used.join('，')}），已丢弃，改为直连 GitHub 重新下载` })
      r = await run([direct], [])
      got = await sha256File(zip)
    }
    if (want && want !== got) {
      rmSync(zip, { force: true })
      throw new Error('下载的文件校验失败（SHA-256 不一致），已丢弃。请重试；如果反复出现，请到发布页手动下载。')
    }
    oplog('system', 'update.download.verified', {
      detail: `${want ? `sha256 ${got.slice(0, 12)}… 校验通过` : '发布里没有校验值，已跳过校验'}｜${r.used.join('，')}${r.retries ? `｜自动重连 ${r.retries} 次` : ''}${r.resumedFrom ? `｜从 ${(r.resumedFrom / 1048576).toFixed(1)} MB 处续传` : ''}`
    })
    setState({ progress: { received: r.size, total: r.size } })
    const unpacked = join(dir, 'unpacked')
    if (process.platform === 'win32' && windowsKind === 'installed' && !DRY_RUN()) {
      // 安装版让 NSIS 保持卸载项/快捷方式完整；不手工补写注册表。
      windowsPayload = { kind: 'installed', version: info.version, source: zip, installerHash: got }
      readyDir = dir // 保留已校验的安装器，失败时可人工使用。
    } else {
      await extract(zip, unpacked)
      const exe = process.platform === 'darwin' ? join(unpacked, 'DeskCode.app', 'Contents', 'MacOS', 'DeskCode') : process.platform === 'win32' ? join(unpacked, 'DeskCode.exe') : unpacked
      if (!existsSync(exe)) throw new Error('解压后的安装包不完整，已放弃更新。')
      if (process.platform === 'win32' && !DRY_RUN()) {
        const asar = join(unpacked, 'resources', 'app.asar')
        if (!existsSync(asar)) throw new Error('解压后的应用资源不完整，已放弃更新。')
        windowsPayload = { kind: 'portable', version: info.version, source: unpacked, exeHash: await sha256File(exe), asarHash: await sha256File(asar) }
      }
      if (process.platform === 'darwin') {
        const asar = join(unpacked, 'DeskCode.app', 'Contents', 'Resources', 'app.asar')
        if (!existsSync(asar)) throw new Error('解压后的应用资源不完整，已放弃更新。')
        macPayload = { version: info.version, zip, zipHash: got, exeHash: await sha256File(exe), asarHash: await sha256File(asar) }
      }
      readyDir = unpacked
      if (process.platform !== 'darwin') rmSync(zip, { force: true })
    }
    autoRetry = { version: '', n: 0, timer: null }
    setState({ status: 'ready', progress: undefined })
    oplog('system', 'update.download.done', { detail: `v${info.version} 已就绪` })
    if (notifiedReady !== info.version) {
      notifiedReady = info.version
      notify({ kind: 'system', level: 'strong', title: `新版本 v${info.version} 已下载好`, body: '点击“重启并更新”即可完成。正在运行的任务会被中断，建议等它们结束后再更新。', ref: `update:${info.version}` })
    }
  } catch (e: any) {
    if (signal.aborted) {
      setState({ status: 'available', progress: undefined, retryAt: undefined })
      oplog('user', 'update.download.cancel', { detail: `v${info.version}（已下载的部分会保留，下次接着下载）` })
    } else {
      const msg = explain(e)
      const netFail = isTransient(e) || /没有任何进展|所有下载线路/.test(String(e?.message || ''))
      if (netFail && autoRetry.n < MAX_AUTO_RETRY) {
        autoRetry.n++
        const delay = RETRY_DELAY_MS()
        const ver = info.version
        autoRetry.timer = setTimeout(() => {
          autoRetry.timer = null
          if (state.status === 'error' && state.info?.version === ver) void downloadUpdate({ manual: false, retry: true })
        }, delay)
        autoRetry.timer.unref?.()
        oplog('system', 'update.download.fail', { detail: `${msg}｜${Math.round(delay / 1000)} 秒后自动续传（第 ${autoRetry.n}/${MAX_AUTO_RETRY} 次）` })
        setState({ status: 'error', error: `${msg.replace(/[。.]$/, '')}。已下载的部分会保留，${Math.round(delay / 1000)} 秒后自动接着下载（第 ${autoRetry.n}/${MAX_AUTO_RETRY} 次），也可以点“重试下载”立即继续。`, progress: undefined, retryAt: Date.now() + delay })
      } else {
        oplog('system', 'update.download.fail', { detail: msg })
        setState({ status: 'error', error: netFail ? `${msg.replace(/[。.]$/, '')}。已下载的部分会保留，点“重试下载”可接着下载；网络一直不稳定时，也可以到发布页手动下载安装包。` : msg, progress: undefined, retryAt: undefined })
        if (!opts.manual) notify({ kind: 'error', level: 'normal', title: '新版本下载失败', body: `${msg} 可在“设置 → 关于与更新”里重试或手动下载。` })
      }
    }
  } finally {
    dlAbort = null
  }
  return getUpdateState()
}
export function cancelDownload() {
  clearAutoRetry()
  dlAbort?.abort(new Error('cancel'))
}

// ---------- 安装并重启 ----------
// 路径一律通过环境变量传给脚本，避免空格、中文路径引起的转义问题。
export function macScript(): string {
  return `#!/bin/bash
# DeskCode 更新脚本：等待旧进程退出 -> 备份旧版本 -> 拷入新版本 -> 清除隔离标记 -> 重新打开；失败则回滚。
exec >>"$DC_LOG" 2>&1
echo "[$(date '+%F %T')] 开始更新 pid=$DC_PID"
for i in $(seq 1 360); do kill -0 "$DC_PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$DC_PID" 2>/dev/null; then echo "原应用未退出，更新安全停止，未替换任何文件"; exit 1; fi
if [ -n "$DC_EXE_SHA256" ]; then
  GOT_EXE=$(/usr/bin/shasum -a 256 "$DC_NEW/Contents/MacOS/DeskCode" | awk '{print $1}')
  GOT_ASAR=$(/usr/bin/shasum -a 256 "$DC_NEW/Contents/Resources/app.asar" | awk '{print $1}')
  if [ "$GOT_EXE" != "$DC_EXE_SHA256" ] || [ "$GOT_ASAR" != "$DC_ASAR_SHA256" ]; then echo "待安装文件发生变化，更新安全停止"; exit 1; fi
fi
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

/** 退出确认被取消时调用；helper 看到标记后安全停止，不杀应用、不重启旧版。
 * 即使调用方不接此接口，60 秒父进程等待超时也不会继续安装。 */
export function cancelInstallUpdate(): void {
  if (!activeWinJob) return
  activeWinJob.cancelled = true
  try { writeFileSync(activeWinJob.cancel, 'cancelled\n', 'utf8') } catch (e) { console.warn('[update] 写取消标记失败，助手将在等待超时后停止', e) }
  const p = readHelperResult(pendingFile()) as ({ id?: string } | null)
  if (p?.id === activeWinJob.id) rmSync(pendingFile(), { force: true })
  setState({ status: 'ready', error: undefined })
  oplog('user', 'update.install.cancel', { detail: '退出已取消，Windows 更新助手将停止等待。' })
}

export async function installUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (state.status !== 'ready' || !state.info || !readyDir) return { ok: false, error: '新版本还没有准备好。' }
  const inst = computeInstallability()
  if (!inst.ok) return { ok: false, error: inst.reason }
  const target = installTarget()
  const newPath = process.platform === 'darwin' || DRY_RUN() ? join(readyDir, 'DeskCode.app') : readyDir
  oplog('user', 'update.install', { detail: `v${app.getVersion()} → v${state.info.version}` })
  setState({ status: 'installing' }) // 在异步预检前锁住重复点击。
  let failedJobResult = ''
  try {
    if (process.platform === 'darwin' && !DRY_RUN()) {
      if (!macPayload || macPayload.version !== state.info.version || await sha256File(macPayload.zip) !== macPayload.zipHash || await sha256File(join(newPath, 'Contents', 'MacOS', 'DeskCode')) !== macPayload.exeHash || await sha256File(join(newPath, 'Contents', 'Resources', 'app.asar')) !== macPayload.asarHash) throw new Error('待安装文件已变化，更新安全停止，请重新下载。')
    }
    writeFileSync(logFile(), `\n=== ${new Date().toISOString()} v${app.getVersion()} -> v${state.info.version}\n`, { flag: 'a' })
    if (process.platform === 'win32' && !DRY_RUN()) {
      const payload = windowsPayload
      if (!payload || payload.version !== state.info.version || payload.kind !== await detectWindowsKind()) throw new Error('应用安装形态或待安装包已经变化，请重新检查并下载更新。')
      const id = randomUUID()
      const dir = join(updatesDir(), state.info.version)
      const jobDir = join(dir, `job-${id}`)
      mkdirSync(jobDir, { recursive: true })
      const ready = join(jobDir, 'ready.json')
      const result = join(jobDir, 'result.json')
      failedJobResult = result
      const cancel = join(jobDir, 'cancel')
      const backup = payload.kind === 'portable' ? join(target, `.deskcode-update-${id}.backup`) : join(jobDir, 'unused-backup')
      const helper = windowsHelper()
      const job = { id, cancel, cancelled: false }
      activeWinJob = job
      writeFileSync(pendingFile(), JSON.stringify({ id, from: app.getVersion(), to: state.info.version, ts: Date.now(), target, backup: payload.kind === 'portable' ? backup : '', dir, result, installKind: payload.kind }), 'utf8')
      writeFileSync(logFile(), `Windows ${payload.kind}; target=${target}; payload=${payload.source}; backup=${backup}\n失败时不要删除恢复备份；请关闭应用后使用保留的安装器，或从发布页手动下载 ZIP 到新目录。\n`, { flag: 'a' })
      const child = spawn(helper, [], {
        // GUI 子系统本来就不创建控制台；刻意不用 detached + windowsHide。
        detached: true, stdio: 'ignore', env: {
          ...process.env, DC_MODE: payload.kind, DC_PID: String(process.pid), DC_PARENT_EXE: process.execPath,
          DC_SOURCE: payload.source, DC_TARGET: target, DC_LOG: logFile(), DC_VER: state.info.version,
          DC_READY: ready, DC_RESULT: result, DC_CANCEL: cancel, DC_BACKUP: backup,
          DC_INSTALLER_SHA256: payload.installerHash || '', DC_EXE_SHA256: payload.exeHash || '', DC_ASAR_SHA256: payload.asarHash || ''
        }
      })
      let accepted = false
      const onStopped = (spawnError?: Error) => {
        if (activeWinJob?.id !== id) return
        activeWinJob = null
        if (!accepted || job.cancelled || state.status !== 'installing') return
        const r = readHelperResult(result)
        const error = `${spawnError?.message || helperFailure(r?.reason)} 日志：${logFile()}`
        setState({ status: 'ready', error })
        oplog('system', 'update.install.fail', { detail: error })
        notify({ kind: 'error', level: 'strong', title: '更新没有完成', body: error, ref: `update:failed:${payload.version}` })
      }
      child.once('error', onStopped)
      child.once('exit', () => onStopped())
      child.unref()
      await new Promise<void>((ok, reject) => {
        let finished = false
        const finish = (error?: Error) => {
          if (finished) return
          finished = true
          clearInterval(poll); clearTimeout(limit)
          child.removeListener('error', failed); child.removeListener('exit', stopped)
          error ? reject(error) : ok()
        }
        const failed = (e: Error) => finish(e)
        const stopped = () => finish(new Error(helperFailure(readHelperResult(result)?.reason)))
        const poll = setInterval(() => {
          if (job.cancelled) return finish(new Error('更新已取消。'))
          if (readHelperResult(ready)?.phase === 'ready') { accepted = true; finish() }
        }, 100)
        const limit = setTimeout(() => {
          // 父进程仍存活，所以 helper 不可能已经开始覆盖安装文件。
          try { writeFileSync(cancel, 'ready-timeout\n', 'utf8') } catch (e) { console.warn('[update] 无法写取消标记', e) }
          child.kill()
          finish(new Error(`更新助手未在 15 秒内完成预检，已停止，应用不会退出。日志：${logFile()}`))
        }, 15000)
        child.once('error', failed); child.once('exit', stopped)
      })
      resolveUpdateNotifs()
      return { ok: true } // 由调用方协调退出；helper 已握住准确原进程句柄。
    }
    writeFileSync(pendingFile(), JSON.stringify({ from: app.getVersion(), to: state.info.version, ts: Date.now(), target, backup: process.platform === 'darwin' || DRY_RUN() ? `${target}.old` : '', dir: join(updatesDir(), state.info.version) }), 'utf8')
    const env = { ...process.env, DC_PID: String(process.pid), DC_NEW: newPath, DC_TARGET: target, DC_LOG: logFile(), DC_VER: state.info.version, DC_EXE_SHA256: macPayload?.exeHash || '', DC_ASAR_SHA256: macPayload?.asarHash || '', ...(DRY_RUN() ? { DC_NO_OPEN: '1' } : {}) }
    resolveUpdateNotifs()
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
    } else {
      setState({ status: 'ready' })
      return { ok: false, error: '当前系统暂不支持应用内更新。' }
    }
    return { ok: true }
  } catch (e: any) {
    if (activeWinJob) {
      activeWinJob.cancelled = true
      try { writeFileSync(activeWinJob.cancel, 'preflight-failed\n', 'utf8') } catch { /* helper 最多等待 60 秒，不会强行覆盖 */ }
    }
    if (failedJobResult && !readHelperResult(failedJobResult)) {
      try { writeFileSync(failedJobResult, JSON.stringify({ phase: 'failed', reason: 'helper-start-failed' }), 'utf8') } catch { /* 日志和 pending 留供人工核对 */ }
    }
    const error = String(e?.message || e)
    setState({ status: 'ready', error })
    oplog('system', 'update.install.fail', { detail: `${error}｜日志 ${logFile()}` })
    return { ok: false, error }
  }
}

export function skipVersion() {
  const v = state.info?.version
  if (!v) return
  clearAutoRetry()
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
async function afterRestartCheck() {
  try {
    if (!existsSync(pendingFile())) return
    const p = JSON.parse(readFileSync(pendingFile(), 'utf8')) as { from: string; to: string; backup?: string; dir?: string; result?: string; target?: string; installKind?: WindowsKind }
    // 待处理事务属于本地输入；不得读取任意 result 或删除任意 backup。
    if (!isStableUpdateVersion(p.to)) return
    const expectedDir = join(updatesDir(), p.to)
    const resultSafe = typeof p.result === 'string' && dirname(dirname(resolve(p.result))) === resolve(expectedDir) && /^job-[0-9a-f-]{36}$/.test(basename(dirname(p.result))) && basename(p.result) === 'result.json'
    let result = resultSafe ? readHelperResult(p.result!) : null
    // 原应用仍存活时被手工再次打开，不得把等待中的事务当成安装失败并删除。
    if (p.installKind && !result) {
      try {
        const r = await execFileP(windowsHelper(), ['--busy', p.target || dirname(process.execPath)], { timeout: 5000, windowsHide: true, encoding: 'utf8' })
        if (r.stdout.trim() === 'busy') return
      } catch { /* 事务无法确认存活时报告中断，而不是永久忽略 pending。 */ }
      result = { phase: 'failed', reason: 'helper-interrupted' }
    }
    const atTarget = !p.target || resolve(p.target).toLowerCase() === resolve(dirname(process.execPath)).toLowerCase()
    const helperVerified = !p.installKind || (atTarget && (result?.phase === 'installed' || result?.reason === 'restart-launch-failed'))
    rmSync(pendingFile(), { force: true })
    if (p.to === app.getVersion() && helperVerified) {
      oplog('system', 'update.installed', { detail: `v${p.from} → v${p.to}` })
      resolveUpdateNotifs() // 之前关于这次更新的强提醒都算处理完了
      notify({ kind: 'system', level: 'normal', title: `已更新到 v${p.to}`, body: `从 v${p.from} 更新成功。` })
      // Windows 仅删 helper 本次创建的备份，绝不递归删任意 pending 路径。
      const safeWindowsBackup = p.installKind === 'portable' && atTarget && p.target && p.backup && dirname(resolve(p.backup)) === resolve(p.target) && /^\.deskcode-update-[0-9a-f-]+\.backup$/.test(basename(p.backup))
      const safeMacBackup = process.platform === 'darwin' && p.target && p.backup && resolve(p.target) === resolve(macAppPath()) && resolve(p.backup) === resolve(macAppPath() + '.old')
      if (p.backup && (safeWindowsBackup || safeMacBackup)) {
        try { rmSync(p.backup, { recursive: true, force: true }) } catch (e) { console.warn('[update] 保留未能清理的备份', e) }
      }
      if (p.dir && dirname(resolve(p.dir)) === resolve(updatesDir()) && basename(p.dir) === p.to) {
        try { rmSync(p.dir, { recursive: true, force: true }) } catch (e) { console.warn('[update] 保留未能清理的安装包', e) }
      }
    } else {
      const why = p.installKind ? helperFailure(result?.reason) : `当前仍是 v${app.getVersion()}。`
      oplog('system', 'update.install.fail', { detail: `当前 v${app.getVersion()}，目标 v${p.to}；${result?.reason || ''}；日志 ${logFile()}` })
      notify({ kind: 'error', level: 'strong', title: '上次更新没有完成', body: `${why} 安装包和恢复备份已保留。排查日志：${logFile()}`, ref: `update:failed:${p.to}` })
    }
  } catch (e) {
    console.warn('[update] 检查上次更新结果失败', e)
  }
}

export function initUpdater(opts: { emit: Emit; getWin: () => BrowserWindow | null }) {
  emit = opts.emit
  if (updaterInitialized) return
  updaterInitialized = true
  const inst = computeInstallability()
  state = { status: 'idle', current: app.getVersion(), repo: repoOf(), canAutoInstall: inst.ok, manualReason: inst.reason }
  void afterRestartCheck()
  const schedule = () => {
    if (!store.getSettings().autoCheckUpdate) return
    if (state.lastCheck && Date.now() - state.lastCheck < MIN_AUTO_GAP_MS) return
    void checkForUpdate({ manual: false })
  }
  startupTimer = setTimeout(schedule, Number((!app.isPackaged && process.env.DESKCODE_UPDATE_DELAY_MS) || 8000))
  startupTimer.unref?.()
  timer = setInterval(schedule, CHECK_EVERY_MS)
  timer.unref?.()
}

export function shutdownUpdater() {
  cancelDownload()
  if (startupTimer) clearTimeout(startupTimer)
  if (timer) clearInterval(timer)
  startupTimer = null
  timer = null
}
