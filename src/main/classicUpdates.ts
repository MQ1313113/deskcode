import { app, net, shell, type BrowserWindow } from 'electron'
import type { UpdateInfo, UpdateState } from '../shared/types'
import { cmpVersion } from '../shared/version'
import { oplog } from './oplog'

const repo = 'MQ1313113/deskcode'
const releases = `https://github.com/${repo}/releases`
const reason = '经典预览版独立安装。请从对应发布页下载安装包，不会自动替换正式版或其他预览版。'
const idle = (): UpdateState => ({ current: app.getVersion(), status: 'idle', repo, canAutoInstall: false, manualReason: reason })
let state: UpdateState | undefined
let notify: (ch: string, payload: UpdateState) => void = () => {}
let checking: Promise<void> | undefined
const publish = (patch: Partial<UpdateState>) => { state = { ...idle(), ...patch }; notify('update:state', state) }
export function getUpdateState() { return { ...(state ?? idle()) } }
export function initUpdater(opts: { emit: (ch: string, p: UpdateState) => void; getWin: () => BrowserWindow | null }) { notify = opts.emit; state = idle() }

// 公开仓库的只读请求；不发送 GitHub/模型凭据，不接受自定义仓库、镜像或附件 URL。
export function classicUpdates(rows: unknown, current: string): UpdateInfo | undefined {
  if (!Array.isArray(rows)) throw new Error('发布列表格式无效。')
  const candidates: UpdateInfo[] = []
  for (const r of rows) {
    if (!r || r.draft || r.prerelease !== true || typeof r.tag_name !== 'string' || !/^v\d+\.\d+\.\d+-preview\.\d+$/.test(r.tag_name) || !Array.isArray(r.assets)) continue
    const version = r.tag_name.slice(1), prefix = `DeskCodeClassicPreview-${version}-`
    const available = r.assets.filter((a: any) => a?.state === 'uploaded' && [prefix+'mac-arm64.dmg', prefix+'win-x64-setup.exe'].includes(a.name))
    if (!available.length || !(cmpVersion(version, current) > 0)) continue
    const wanted = process.platform === 'darwin' ? 'mac-arm64.dmg' : process.platform === 'win32' ? 'win-x64-setup.exe' : null
    const asset = available.find((a: any) => wanted && a.name === prefix+wanted)
    candidates.push({ version, name: typeof r.name === 'string' ? r.name.slice(0,160) : r.tag_name, notes: typeof r.body === 'string' ? r.body.slice(0,12000) : '', publishedAt: typeof r.published_at === 'string' ? r.published_at : '', pageUrl: `${releases}/tag/${r.tag_name}`, assetName: asset?.name, assetSize: asset?.size })
  }
  return candidates.sort((a,b) => cmpVersion(b.version,a.version))[0]
}
export function checkForUpdate(_opts: {manual: boolean}): Promise<void> {
  if (checking) return checking
  publish({ status: 'checking' })
  checking = (async () => {
    try {
      const res = await net.fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000), headers: { Accept: 'application/vnd.github+json' } })
      if (!res.ok) throw new Error(`GitHub 返回 ${res.status}。`)
      const info = classicUpdates(await res.json(),app.getVersion())
      publish({ status: info ? 'available' : 'uptodate', info, lastCheck: Date.now() }); oplog('user','update.classic.check',{detail:info ? `发现经典版 ${info.version}` : '未发现更新的经典版'})
    } catch { publish({ status: 'error', lastCheck: Date.now(), error: '未能读取 GitHub 公开发布列表。请稍后重试，或打开发布页手动查看经典版。' }) }
  })().finally(() => { checking = undefined })
  return checking
}
export async function downloadUpdate(_opts: {manual: boolean}) { throw new Error(reason) }
export async function installUpdate(): Promise<{ok:boolean;error?:string}> { return { ok: false, error: reason } }
export function cancelDownload() { /* 本渠道没有后台下载。 */ }
export function skipVersion() { publish({status:'idle'}) }
export function resolveUpdateNotifs() { /* 单次手动查询不生成待处理流程。 */ }
export function openReleasePage() { return shell.openExternal(state?.info?.pageUrl ?? `${releases}/tag/v${app.getVersion()}`) }
