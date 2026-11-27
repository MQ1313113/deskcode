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
let apiBlockedUntil = 0 // 接口额度恢复时间；在此之前直接走备用通道，不再浪费请求
let lastRel: { rel: GhRelease; at: number; repo: string } | null = null // 最近一次查到的发布信息，下载时复用，少一次请求

const API_BASE = () => (process.env.DESKCODE_UPDATE_API || 'https://api.github.com').replace(/\/+$/, '')
/**
 * 备用通道：github.com 的网页地址（发布页跳转、发布附件、源码原文件）不占 GitHub 接口的匿名额度。
 * 接口匿名额度按“网络出口 IP”计算，每小时 60 次；共用代理 / VPN 节点或公司网络里很容易被别人用完。
 */
const WEB_BASE = () => (process.env.DESKCODE_UPDATE_WEB || 'https://github.com').replace(/\/+$/, '')
const RAW_BASE = () => (process.env.DESKCODE_UPDATE_RAW || 'https://raw.githubusercontent.com').replace(/\/+$/, '')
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
    const mine = pickAsset({ assets } as GhRelease)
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
    const pick = secs.filter((x) => x.ver && isNewer(x.ver, current) && !isNewer(x.ver, latest))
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
      return await fetchLatestApi(repo, signal)
    } catch (e) {
      if (e instanceof ApiUnavailable) throw new Error(e.resetAt ? `GitHub 访问过于频繁（这个 Token 的额度也用完了），约 ${hhmm(e.resetAt)} 恢复。` : `${e.detail}，请稍后再试。`)
      throw e
    }
  }
  if (Date.now() >= apiBlockedUntil) {
    try {
      return await fetchLatestApi(repo, signal)
    } catch (e) {
      if (!(e instanceof ApiUnavailable)) throw e
      if (e.resetAt) apiBlockedUntil = e.resetAt
      oplog('system', 'update.api.unavailable', {
        detail: e.resetAt ? `GitHub 接口匿名额度已用完（约 ${hhmm(e.resetAt)} 恢复），改走备用通道${e.detail ? `｜${e.detail.slice(0, 160)}` : ''}` : `${e.detail}，改走备用通道`
      })
    }
  }
  try {
    const rel = await fetchLatestWeb(repo, signal)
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
    lastRel = { rel, at: Date.now(), repo }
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
    const fresh = lastRel && lastRel.repo === repo && Date.now() - lastRel.at < 30 * 60 * 1000 && String(lastRel.rel.tag_name).replace(/^v/i, '') === info.version
    const rel = fresh && lastRel ? lastRel.rel : await fetchLatest(repo, signal)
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
for i in $(seq 1 360); do kill -0 "$DC_PID" 2>/dev/null || break; sleep 0.5; done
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
if %N% GTR 180 goto copy
tasklist /FI "PID eq %DC_PID%" 2>nul | find "%DC_PID%" >nul
if errorlevel 1 goto copy
timeout /t 1 /nobreak >nul
goto wait
:copy
echo [%date% %time%] copy start >> "%DC_LOG%"
robocopy "%DC_NEW%" "%DC_TARGET%" /E /IS /IT /R:10 /W:1 /NFL /NDL /NJH /NJS >> "%DC_LOG%" 2>&1
if errorlevel 8 echo robocopy failed >> "%DC_LOG%"
rem setup.exe installs register an uninstall entry; keep its version in sync (only if it exists)
set "DC_UNKEY=HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e"
reg query "%DC_UNKEY%" /v DisplayVersion >nul 2>&1
if not errorlevel 1 if not "%DC_VER%"=="" reg add "%DC_UNKEY%" /v DisplayVersion /t REG_SZ /d "%DC_VER%" /f >> "%DC_LOG%" 2>&1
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
    const env = { ...process.env, DC_PID: String(process.pid), DC_NEW: newPath, DC_TARGET: target, DC_LOG: logFile(), DC_VER: state.info.version, ...(DRY_RUN() ? { DC_NO_OPEN: '1' } : {}) }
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
