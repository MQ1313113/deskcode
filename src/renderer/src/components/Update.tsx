import { useRef, useState } from 'react'
import { ArrowUpCircle, CircleAlert, ExternalLink, RefreshCw } from 'lucide-react'
import changelog from '../../../../CHANGELOG.md?raw'
import { api } from '../api'
import { useStore } from '../store'
import { cx } from '../utils'
import { Markdown } from './Markdown'
import { Modal, Segmented, Spinner, Toggle, useOutside } from './ui'

const mb = (n?: number) => (n ? `${(n / 1048576).toFixed(n > 10485760 ? 0 : 1)} MB` : '')
const spd = (n?: number) => (!n ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB/s` : `${Math.max(1, Math.round(n / 1024))} KB/s`)
const pct = (p?: { received: number; total: number }) => (p && p.total ? Math.min(100, Math.floor((p.received / p.total) * 100)) : 0)
const closeDialog = () => useStore.setState({ updateOpen: false })

// ---------------- 更新弹窗 ----------------
export function UpdateDialog() {
  const u = useStore((s) => s.update)
  const running = useStore((s) => s.tasks.filter((t) => t.state === 'running' || t.state === 'waiting').length)
  const toast = useStore((s) => s.toast)
  const [busy, setBusy] = useState(false)
  const installLock = useRef(false)
  const [installError, setInstallError] = useState('')
  if (!u) return null
  const info = u.info
  const asset = !!info?.assetName
  const installing = busy || !!u.installPending || u.status === 'installing'

  const doInstall = async () => {
    if (installLock.current || installing) return
    installLock.current = true
    setBusy(true)
    setInstallError('')
    try {
      const r = await api.update.install()
      if (!r.ok && !r.canceled) {
        const error = r.error || '更新失败'
        setInstallError(error)
        toast(error)
      }
    } catch (e: any) {
      const error = String(e?.message || e || '更新请求失败')
      setInstallError(error)
      toast(error)
    } finally {
      installLock.current = false
      setBusy(false)
    }
  }

  let body: React.ReactNode
  let footer: React.ReactNode
  if (u.status === 'checking') {
    body = (
      <div className="upd-line">
        <Spinner size={16} /> 正在检查新版本…
      </div>
    )
  } else if (u.status === 'downloading') {
    const p = pct(u.progress)
    body = (
      <>
        <div className="upd-head">正在下载 v{info?.version}</div>
        <div className="bar big"><span style={{ width: `${p}%` }} /></div>
        <div className="upd-sub upd-stat">
          <span>{[`${mb(u.progress?.received) || '0 MB'} / ${mb(u.progress?.total || info?.assetSize)}`, `${p}%`, spd(u.progress?.speed)].filter(Boolean).join(' · ')}</span>
          {u.progress?.via && <span className="upd-via">{u.progress.via}{u.progress.conns && u.progress.conns > 1 ? ` · ${u.progress.conns} 条连接` : ''}</span>}
        </div>
        {u.progress?.note && (
          <div className="upd-note">
            <Spinner size={12} /> {u.progress.note}
          </div>
        )}
        <div className="upd-sub muted">多条连接并行下载；网络切换或中断会自动重连并从断点继续，关掉这个窗口也会在后台接着下。下载完成后会用 GitHub 官方的 SHA-256 校验。</div>
      </>
    )
    footer = (
      <>
        <button className="btn" onClick={() => void api.update.cancel()}>取消下载</button>
        <button className="btn ghost" data-tip="关闭更新窗口，安装包继续在后台下载" onClick={closeDialog}>后台继续</button>
      </>
    )
  } else if (u.status === 'ready' && info) {
    body = (
      <>
        <div className="upd-head">v{info.version} 已下载并校验通过</div>
        <div className="upd-sub">点击“重启并更新”，会先询问正在运行的任务和服务是否退出；确认后启动更新程序，自动替换文件并重新打开。沿用原 DeskCode 数据目录；更新不会删除任务历史、设置或本机 CLI 配置。</div>
        {(installError || u.error) && (
          <div className="upd-warn bad" role="alert"><CircleAlert size={14} /> {installError || u.error}</div>
        )}
        {installing && <div className="upd-line"><Spinner size={14} /> 正在确认退出并准备更新…</div>}
        {running > 0 && (
          <div className="upd-warn">
            <CircleAlert size={14} /> 现在有 {running} 个任务正在运行，重启会中断它们。建议等任务结束后再更新。
          </div>
        )}
        {info.notes && <Notes text={info.notes} />}
      </>
    )
    footer = (
      <>
        <button className="btn ghost" disabled={installing} onClick={closeDialog}>稍后</button>
        <button className={cx('btn', running > 0 ? 'warn' : 'primary')} disabled={installing} data-tip={installing ? '正在确认退出并准备更新，请稍候' : running > 0 ? `先确认退出任务与服务，再重启更新；会中断 ${running} 个运行或待确认任务` : '先确认退出任务与服务，再重启安装更新；保留历史与设置'} onClick={() => void doInstall()}>
          {installing ? '正在准备更新…' : running > 0 ? '仍然重启并更新' : '重启并更新'}
        </button>
      </>
    )
  } else if (u.status === 'installing') {
    body = (
      <div className="upd-line">
        <Spinner size={16} /> 正在重启并更新，请稍候…
      </div>
    )
  } else if ((u.status === 'available' || (u.status === 'error' && info)) && info) {
    body = (
      <>
        <div className="upd-head">
          发现新版本 v{info.version}
          <span className="upd-from">当前 v{u.current}</span>
        </div>
        <div className="upd-sub">
          {[info.publishedAt && new Date(info.publishedAt).toLocaleDateString('zh-CN'), asset && `安装包 ${mb(info.assetSize)}`].filter(Boolean).join(' · ')}
        </div>
        {u.status === 'error' && u.error && (
          <div className="upd-warn bad">
            <CircleAlert size={14} /> {u.error}
          </div>
        )}
        {!u.canAutoInstall && u.manualReason && <div className="upd-warn"><CircleAlert size={14} /> {u.manualReason}</div>}
        {!asset && <div className="upd-warn"><CircleAlert size={14} /> 这个版本里没有适合这台电脑的安装包，请到发布页查看。</div>}
        {info.notes && <Notes text={info.notes} />}
      </>
    )
    footer = (
      <>
        <button className="btn ghost" data-tip="自动检查不再提醒此版本，仍可手动检查；以后新版本不受影响" onClick={() => (void api.update.skip(), closeDialog())}>跳过此版本</button>
        <button className="btn ghost" onClick={closeDialog}>稍后</button>
        <button className="btn" data-tip="在浏览器中打开 GitHub 发布页，查看说明或手动下载安装包" onClick={() => void api.update.openPage()}>
          <ExternalLink size={13} /> 发布页
        </button>
        {u.canAutoInstall && asset && (
          <button className="btn primary" data-tip={u.status === 'error' ? '重试下载安装包并校验，完成后由你确认重启' : '下载安装包并校验，完成后由你确认重启，不会立即安装'} onClick={() => void api.update.download()}>
            {u.status === 'error' ? '重试下载' : '下载并更新'}
          </button>
        )}
      </>
    )
  } else if (u.status === 'error') {
    body = (
      <div className="upd-warn bad">
        <CircleAlert size={14} /> {u.error || '检查更新失败'}
      </div>
    )
    footer = (
      <>
        <button className="btn ghost" onClick={closeDialog}>关闭</button>
        <button className="btn" data-tip="在浏览器中打开 GitHub 发布页，查看说明或手动下载安装包" onClick={() => void api.update.openPage()}>
          <ExternalLink size={13} /> 发布页
        </button>
        <button className="btn primary" onClick={() => void api.update.check()}>重新检查</button>
      </>
    )
  } else if (u.status === 'idle') {
    body = (
      <>
        <div className="upd-head">尚未检查更新</div>
        <div className="upd-sub">当前 v{u.current}。{u.repo ? `更新源：${u.repo}` : '还没有配置更新源，请在“设置 → 关于与更新 → 高级”里填写 GitHub 仓库。'}</div>
      </>
    )
    footer = (
      <>
        <button className="btn ghost" onClick={closeDialog}>关闭</button>
        <button className="btn primary" onClick={() => void api.update.check()}>检查更新</button>
      </>
    )
  } else {
    body = (
      <>
        <div className="upd-head">已是最新版本</div>
        <div className="upd-sub">当前 v{u.current}{u.lastCheck ? ` · 刚刚检查过（${new Date(u.lastCheck).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}）` : ''}</div>
      </>
    )
    footer = (
      <>
        <button className="btn ghost" onClick={closeDialog}>关闭</button>
        <button className="btn" onClick={() => void api.update.check()}>
          <RefreshCw size={13} /> 重新检查
        </button>
      </>
    )
  }
  return (
    <Modal title="版本更新" width={520} onClose={closeDialog} closable={!installing} footer={footer}>
      <div className="upd">{body}</div>
    </Modal>
  )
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
  const settings = useStore((s) => s.settings)
  const save = useStore((s) => s.saveSettings)
  const u = useStore((s) => s.update)
  const toast = useStore((s) => s.toast)
  const [repo, setRepo] = useState(settings.updateRepo)
  const [mirror, setMirror] = useState(settings.updateMirror)
  const [tok, setTok] = useState('')
  const checking = u?.status === 'checking'
  const hasNew = !!u?.info && ['available', 'downloading', 'ready', 'error'].includes(u.status)

  let line = '尚未检查'
  if (checking) line = '正在检查…'
  else if (u?.status === 'uptodate') line = '已是最新版本'
  else if (hasNew && u?.info) line = u.status === 'ready' ? `v${u.info.version} 已下载好，等你重启更新` : u.status === 'downloading' ? `正在下载 v${u.info.version}（${[`${pct(u.progress)}%`, spd(u.progress?.speed)].filter(Boolean).join(' · ')}）` : `发现新版本 v${u.info.version}`
  else if (u?.status === 'error') line = u.error || '检查失败'

  return (
    <section id="settings-update">
      <h4>关于与更新</h4>
      <div className="field row">
        <div>
          <label>DeskCode · v{u?.current ?? ''} · 正式稳定版</label>
          <small className={cx(u?.status === 'error' && !hasNew && 'bad-text')}>
            {line}
            {u?.lastCheck ? ` · 上次检查 ${new Date(u.lastCheck).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''}
          </small>
        </div>
        <div className="row gap">
          {hasNew && (
            <button className="btn primary" data-tip={u?.status === 'ready' ? '查看更新内容与重启确认，不会立即重启' : u?.status === 'downloading' ? '查看安装包的下载进度' : '查看新版本内容和下载选项'} onClick={() => useStore.setState({ updateOpen: true, settingsOpen: false })}>
              <ArrowUpCircle size={14} /> 查看新版本
            </button>
          )}
          {u?.status === 'error' && !hasNew && (
            <button className="btn" data-tip="在浏览器中打开 GitHub 发布页，查看说明或手动下载安装包" onClick={() => void api.update.openPage()}>
              <ExternalLink size={13} /> 发布页
            </button>
          )}
          <button className="btn" disabled={checking} onClick={() => void api.update.check()}>
            {checking ? <Spinner size={13} /> : <RefreshCw size={13} />} 检查更新
          </button>
        </div>
      </div>
      <div className="field row">
        <div>
          <label>自动检查更新</label>
          <small>启动时和之后每隔几小时检查 GitHub 正式稳定版；不接收预览版</small>
        </div>
        <Toggle on={settings.autoCheckUpdate} label="自动检查更新" tip={settings.autoCheckUpdate ? '已开启：启动时及之后定期检查新版本' : '已关闭：只在你点击检查更新时检查'} onChange={(v) => void save({ autoCheckUpdate: v })} />
      </div>
      <div className="field row">
        <div>
          <label>发现新版本后</label>
          <small>{settings.updateMode === 'auto' ? '自动在后台下载并校验，下载好后提醒你重启更新（不会擅自重启）' : '只提醒，由你点“下载并更新”后才开始下载'}</small>
        </div>
        <Segmented value={settings.updateMode} onChange={(v) => void save({ updateMode: v })} options={[{ value: 'auto', label: '自动下载' }, { value: 'manual', label: '手动' }]} />
      </div>
      {u && !u.canAutoInstall && u.manualReason && <div className="upd-warn"><CircleAlert size={14} /> {u.manualReason}</div>}
      <details className="upd-adv">
        <summary data-tip="设置 GitHub 更新仓库、只读 Token 与下载加速线路">高级：更新源 / 私有仓库 / 下载加速</summary>
        <div className="field">
          <label>更新源（GitHub 仓库）</label>
          <input className="input" placeholder={u?.repo ? `默认 ${u.repo}` : '用户名/仓库名，例如 yourname/deskcode'} value={repo} onChange={(e) => setRepo(e.target.value)} />
        </div>
        <div className="field">
          <label>只读 Token（私有仓库需要；公开仓库一般不用填）</label>
          <input className="input" type="password" placeholder={settings.updateTokenEnc ? '已加密保存，留空则不修改' : '可选：GitHub Fine-grained token，仅需 Contents 只读'} value={tok} onChange={(e) => setTok(e.target.value)} />
        </div>
        <div className="field row">
          <div>
            <label>自动选择下载线路</label>
            <small>直连 GitHub 很慢或连不上时，自动测试并改用更快的公共加速线路（ghfast.top、gh-proxy.com 等）。无论走哪条线路，安装包都会用 GitHub 官方的 SHA-256 校验，被篡改会自动丢弃并改为直连重下。</small>
          </div>
          <Toggle on={settings.updateAutoMirror !== false} label="自动选择下载线路" tip={settings.updateAutoMirror !== false ? '已开启：直连缓慢时可自动使用公共加速线路，仍校验安装包' : '已关闭：不自动切换公共线路；固定加速前缀仍可使用'} onChange={(v) => void save({ updateAutoMirror: v })} />
        </div>
        <div className="field">
          <label>固定加速前缀</label>
          <input className="input" placeholder="可选。想固定使用某个你信任的加速地址时填写（以 / 结尾），例如 https://ghfast.top/" value={mirror} onChange={(e) => setMirror(e.target.value)} />
        </div>
        <div className="row gap">
          <button
            className="btn primary"
            data-tip="保存更新仓库、固定加速前缀及新填写的 Token"
            onClick={() => {
              void save({ updateRepo: repo.trim(), updateMirror: mirror.trim(), ...(tok ? { updateTokenPlain: tok } : {}) }).then(() => {
                setTok('')
                toast('更新设置已保存')
              })
            }}
          >
            保存
          </button>
          {settings.updateTokenEnc && (
            <button className="btn ghost" data-tip="立即清除已保存的 GitHub 更新 Token，私有仓库可能无法再检查或下载" onClick={() => void save({ updateTokenPlain: '' }).then(() => toast('已清除 Token'))}>清除 Token</button>
          )}
        </div>
      </details>
    </section>
  )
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
