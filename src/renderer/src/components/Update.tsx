import { useRef, useState } from 'react'
import { ArrowUpCircle, CircleAlert, ExternalLink, RefreshCw } from 'lucide-react'
import changelog from '../../../../CHANGELOG.md?raw'
import { api } from '../api'
import { useStore } from '../store'
import { cx } from '../utils'
import { Markdown } from './Markdown'
import { Modal, Spinner, useOutside } from './ui'

const mb = (n?: number) => (n ? `${(n / 1048576).toFixed(n > 10485760 ? 0 : 1)} MB` : '')
const pct = (p?: { received: number; total: number }) => (p && p.total ? Math.min(100, Math.floor((p.received / p.total) * 100)) : 0)
const closeDialog = () => useStore.setState({ updateOpen: false })

// ---------------- 手动检查同渠道，不下载、不替换应用 ----------------
export function UpdateDialog() {
  const u = useStore(s => s.update)
  if (!u) return null
  const checking = u.status === 'checking'
  const available = u.status === 'available' && u.info
  return <Modal title="经典预览版更新" width={520} onClose={closeDialog} footer={<>
    <button className="btn ghost" onClick={closeDialog}>关闭</button>
    <button className="btn" data-tip="在默认浏览器中查看经典版说明及安装包" onClick={() => void api.update.openPage()}><ExternalLink size={13} /> 打开发布页</button>
    <button className="btn primary" disabled={checking} onClick={() => void api.update.check()}>{checking ? '检查中…' : '检查经典版更新'}</button>
  </>}><div className="upd">
    <div className="upd-head">{checking ? '正在检查经典版…' : available ? `发现经典预览版 v${available.version}` : u.status === 'uptodate' ? '目前没有更新的经典预览版' : u.status === 'error' ? '检查更新失败' : '还没有检查更新'}</div>
    <div className="upd-sub">当前 v{u.current}。只查询公开的经典预发布，不会后台下载、重启或替换应用。</div>
    {u.error && <div className="upd-warn bad"><CircleAlert size={14} />{u.error}</div>}
    {available && <>{available.assetSize ? <p>安装包：{mb(available.assetSize)}</p> : null}{available.notes && <Notes text={available.notes} />}</>}
  </div></Modal>
}

function Notes({ text }: { text: string }) {
  return (
    <div className="upd-notes">
      <div className="upd-notes-h">更新内容</div>
      <div className="upd-notes-b"><Markdown text={text} /></div>
    </div>
  )
}

// ---------------- 设置里的“关于与更新” ----------------
export function UpdateSettings() {
  const u = useStore(s => s.update)
  const version = useStore(s => s.app.version)
  return <div className="set-section" id="settings-update"><h3>关于与更新</h3><div className="set-row"><div><b>DeskCode 经典预览版 · v{u?.current || version}</b><small>采用 0.3.7 工作台与自研本机命令适配器。只查询经典预览版，不自动下载，也不会覆盖旧版。</small></div></div>
    <div className="set-row"><button className="btn" disabled={u?.status === 'checking'} onClick={() => { useStore.setState({ updateOpen: true }); void api.update.check() }}><RefreshCw size={14} /> 检查经典版更新</button><button className="btn ghost" onClick={() => void api.update.openPage()}><ExternalLink size={14} /> 发布页</button><button className="btn ghost" onClick={() => useStore.setState({changelogOpen:true})}>更新记录</button></div></div>
}

// ---------------- 侧栏底部常驻的版本号 ----------------
const hm = (ts?: number) => (ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '')

export function VersionChip() {
  const u = useStore((s) => s.update)
  const version = useStore((s) => s.app.version)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useOutside(ref, () => setOpen(false), open)
  const hasNew = !!u?.info && ['available', 'downloading', 'ready', 'error'].includes(u.status)
  const checking = u?.status === 'checking'
  const label = !hasNew || !u?.info ? `v${u?.current || version}` : u.status === 'ready' ? '重启更新' : u.status === 'downloading' ? `下载中 ${pct(u.progress)}%` : `新版本 v${u.info.version}`
  let badge: React.ReactNode = <span className="vc-badge idle">未检查</span>
  if (checking) badge = <span className="vc-badge idle"><Spinner size={10} /> 检查中</span>
  else if (hasNew) badge = <span className="vc-badge new">有新版本</span>
  else if (u?.status === 'uptodate') badge = <span className="vc-badge ok">已是最新</span>
  else if (u?.status === 'error') badge = <span className="vc-badge bad">检查失败</span>
  return (
    <div className="vc-wrap" ref={ref}>
      <button className={cx('vchip', hasNew && 'new', u?.status === 'downloading' && 'dl')} onClick={() => setOpen((o) => !o)} aria-label="版本与更新菜单" aria-expanded={open} data-tip={open ? '收起版本与更新菜单' : checking ? '正在检查更新，打开菜单查看版本信息' : u?.status === 'ready' ? '新版本已下载，打开菜单查看重启更新选项' : u?.status === 'downloading' ? '后台下载中，打开菜单查看下载进度' : hasNew ? '发现新版本，打开菜单查看更新选项' : u?.status === 'error' ? '检查更新失败，打开菜单查看错误并重试' : '查看版本、更新记录与更新设置'}>
        {u?.status === 'downloading' ? <Spinner size={10} /> : <i className="vc-dot" />}
        {label}
      </button>
      {open && (
        <div className="vc-pop">
          <div className="vc-h">
            DeskCode v{u?.current || version} {badge}
          </div>
          <div className="vc-sub">
            {[u?.lastCheck ? `上次检查 ${hm(u.lastCheck)}` : '尚未检查', u?.repo ? `更新源 ${u.repo}` : '未配置更新源'].join(' · ')}
          </div>
          {hasNew && u?.info && (
            <button className="vc-new" data-tip={u.status === 'ready' ? '打开更新确认窗口，不会立即重启' : u.status === 'downloading' ? '查看下载进度，不中断后台下载' : u.status === 'error' ? '查看更新错误与重试选项' : '查看新版本内容与下载选项'} onClick={() => (setOpen(false), useStore.setState({ updateOpen: true }))}>
              <ArrowUpCircle size={14} />
              <span>{u.status === 'ready' ? `v${u.info.version} 已下载好，点此重启更新` : u.status === 'downloading' ? `正在下载 v${u.info.version}（${pct(u.progress)}%）` : u.status === 'error' ? `v${u.info.version} 更新出错，点此查看` : `发现新版本 v${u.info.version}，点此查看`}</span>
            </button>
          )}
          {!hasNew && u?.status === 'error' && u.error && <div className="vc-err">{u.error}</div>}
          <div className="vc-acts">
            <button className="btn sm primary" disabled={checking} onClick={() => void api.update.check()}>
              {checking ? <Spinner size={12} /> : <RefreshCw size={12} />} 检查更新
            </button>
            <button className="btn sm" onClick={() => (setOpen(false), useStore.setState({ changelogOpen: true }))}>更新记录</button>
            <button className="btn sm" onClick={() => (setOpen(false), useStore.getState().openSettings('update'))}>更新设置</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------- 更新记录 ----------------
export function ChangelogDialog() {
  const close = () => useStore.setState({ changelogOpen: false })
  const text = changelog.replace(/^#\s+[^\n]*\n+/, '')
  return (
    <Modal
      title="更新记录"
      width={620}
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={() => void api.update.openPage()}><ExternalLink size={13} /> 在 GitHub 查看</button>
          <button className="btn primary" onClick={close}>关闭</button>
        </>
      }
    >
      <div className="changelog"><Markdown text={text} /></div>
    </Modal>
  )
}

// ---------------- 顶部横幅里的更新行 ----------------
export function UpdateBanner() {
  const u = useStore((s) => s.update)
  const hidden = useStore((s) => s.updateBannerHidden)
  const manual = useStore((s) => s.settings.updateMode === 'manual')
  if (!u?.info || hidden === u.info.version) return null
  const need = u.status === 'ready' || (u.status === 'available' && (manual || !u.canAutoInstall))
  if (!need) return null
  return (
    <div className="alert-banner upd-banner" role="alert">
      <ArrowUpCircle size={16} />
      <span>{u.status === 'ready' ? `新版本 v${u.info.version} 已下载好，重启即可更新` : `发现新版本 v${u.info.version}（当前 v${u.current}）`}</span>
      <button className="btn sm" data-tip={u.status === 'ready' ? '查看更新内容与重启确认，不会立即重启' : '查看新版本内容与下载选项'} onClick={() => useStore.setState({ updateOpen: true })}>查看</button>
      <button className="btn sm ghost" data-tip="仅隐藏此版本的更新横幅，仍可从版本菜单查看" onClick={() => useStore.setState({ updateBannerHidden: u.info!.version })}>稍后</button>
    </div>
  )
}
