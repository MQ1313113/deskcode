import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, CircleMinus, CircleAlert, CircleX, ExternalLink, LogIn, RefreshCw, ShieldAlert, SquareTerminal, Wand2, BellRing } from 'lucide-react'
import { MODE_OPTIONS, type EnvCheckItem, type PermissionMode } from '@shared/types'
import { api } from '../api'
import { useStore } from '../store'
import { baseName, cx, homeShort, isBroadDir } from '../utils'
import { Modal, Segmented, Select, Spinner, Toggle } from './ui'
import { ModelSelect } from './ModelSelect'
import { UpdateSettings } from './Update'
import { ConnectionTest } from './ConnectionTest'

// ---------------- 设置 ----------------
export function SettingsDialog() {
  const settings = useStore((s) => s.settings)
  const save = useStore((s) => s.saveSettings)
  const toast = useStore((s) => s.toast)
  const [keyDraft, setKeyDraft] = useState('')
  const [connectionMode, setConnectionMode] = useState<'follow' | 'custom'>(settings.connectionMode ?? 'follow')
  const [keyKind, setKeyKind] = useState(settings.apiKeyKind)
  const [proxy, setProxy] = useState(settings.proxy)
  const [base, setBase] = useState(settings.apiBaseUrl)
  const [extra, setExtra] = useState(settings.extraEnv)
  const [cpath, setCpath] = useState(settings.claudePath)
  const close = () => useStore.setState({ settingsOpen: false, settingsSection: null })
  const section = useStore((s) => s.settingsSection)
  useEffect(() => {
    if (!section) return
    const t = setTimeout(() => {
      const el = document.getElementById(`settings-${section}`)
      el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      el?.classList.add('flash')
      setTimeout(() => el?.classList.remove('flash'), 1600)
    }, 60)
    return () => clearTimeout(t)
  }, [section])

  const saveNet = async () => {
    await save({
      connectionMode,
      proxy: proxy.trim(),
      claudePath: cpath.trim(),
      ...(connectionMode === 'custom' ? { apiBaseUrl: base.trim(), extraEnv: extra, apiKeyKind: keyKind, ...(keyDraft ? { apiKeyPlain: keyDraft } : {}) } : {})
    })
    if (connectionMode === 'custom') setKeyDraft('')
    toast('已保存，空闲任务下次发送时更新；忙碌任务不会中断')
  }

  return (
    <Modal title="设置" width={640} onClose={close}>
      <div className="form">
        <section>
          <h4>外观与默认值</h4>
          <div className="field">
            <label>主题</label>
            <Segmented value={settings.theme} onChange={(theme) => void save({ theme })} options={[{ value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }]} />
          </div>
          <div className="field">
            <label>新任务默认权限</label>
            <Select value={settings.defaultPermissionMode} tip="设置以后新建任务默认使用的权限，不改变已有任务" items={MODE_OPTIONS.filter((m) => !m.danger).map((m) => ({ value: m.value, label: m.label, hint: m.hint }))} onChange={(v) => void save({ defaultPermissionMode: v as PermissionMode })} width={260} />
          </div>
          <div className="field">
            <label>新任务默认模型</label>
            <ModelSelect value={settings.defaultModel} onChange={(v) => void save({ defaultModel: v })} />
          </div>
        </section>

        <section>
          <h4>提醒</h4>
          <div className="field row">
            <div>
              <label>系统通知</label>
              <small>需要你确认、完成或出错时弹出系统通知，并让 Dock / 任务栏图标提醒</small>
            </div>
            <Toggle on={settings.notifyOS} label="系统通知" tip={settings.notifyOS ? '已开启：任务待确认、完成或出错时发送系统通知' : '已关闭：不发送系统通知，站内提醒仍保留'} onChange={(v) => void save({ notifyOS: v })} />
          </div>
          <div className="field row">
            <div>
              <label>提示音</label>
              <small>强提醒事项出现时播放短促的提示音</small>
            </div>
            <Toggle on={settings.notifySound} label="提示音" tip={settings.notifySound ? '已开启：强提醒出现时播放提示音' : '已关闭：强提醒出现时保持静音'} onChange={(v) => void save({ notifySound: v })} />
          </div>
        </section>

        <section>
          <h4>服务</h4>
          <div className="field">
            <label>退出 DeskCode 时还有服务在运行</label>
            <Segmented
              value={settings.servicesOnQuit ?? 'ask'}
              onChange={(servicesOnQuit) => void save({ servicesOnQuit })}
              options={[
                { value: 'ask', label: '每次询问' },
                { value: 'stop', label: '停止所有服务' },
                { value: 'keep', label: '保持运行' }
              ]}
            />
            <small>选“保持运行”时，服务会在 DeskCode 退出后继续运行，下次打开时自动重新接管，可以继续查看输出和停止。</small>
          </div>
        </section>

        <section>
          <h4>Claude Code 与网络</h4>
          <div className="field">
            <label>连接方式</label>
            <Segmented value={connectionMode} onChange={setConnectionMode} options={[{ value: 'follow', label: '跟随本机 Claude / CC Switch' }, { value: 'custom', label: '自定义连接' }]} />
            <small>{connectionMode === 'follow' ? '沿用本机终端环境与 Claude Code 配置，无需重新填 Key 或登录。DeskCode 已保存的自定义地址、凭据和额外环境变量会保留，但不参与当前连接。' : '使用 DeskCode 自定义地址、凭据和额外环境变量；必须能解析到有效网关，不会偷偷回退官方地址。'}</small>
          </div>
          <div className="field">
            <label>claude 路径</label>
            <input className="input" placeholder="留空 = 自动检测（推荐）" value={cpath} onChange={(e) => setCpath(e.target.value)} />
          </div>
          <div className="field">
            <label>网络代理</label>
            <input className="input" placeholder="例如 http://127.0.0.1:7890（留空则沿用终端环境）" value={proxy} onChange={(e) => setProxy(e.target.value)} />
          </div>
          {connectionMode === 'custom' && <>
          <div className="field">
            <label>自定义 API 地址</label>
            <input className="input" placeholder="有效的 http(s) 网关地址（或由本机配置提供）" value={base} onChange={(e) => setBase(e.target.value)} />
          </div>
          <div className="field">
            <label>API Key / Token</label>
            <div className="row gap">
              <Select value={keyKind} tip={`选择凭据类型；保存后通过 ${keyKind === 'authToken' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'} 传给 Claude Code`} items={[{ value: 'apiKey', label: 'API Key' }, { value: 'authToken', label: 'Auth Token' }]} onChange={(v) => setKeyKind(v as 'apiKey' | 'authToken')} />
              <input className="input grow" type="password" placeholder={settings.apiKeyEnc ? '已加密保存，留空则不修改' : '可选；已用 claude 登录时无需填写'} value={keyDraft} onChange={(e) => setKeyDraft(e.target.value)} />
              {settings.apiKeyEnc && (
                <button className="btn sm ghost" data-tip="立即清除 DeskCode 保存的 API 凭据，不退出 Claude Code 账号" onClick={() => void save({ apiKeyPlain: '' }).then(() => toast('已清除'))}>清除</button>
              )}
            </div>
          </div>
          <div className="field">
            <label>额外环境变量</label>
            <textarea className="input mono" rows={3} placeholder={'每行一项，例如：\nANTHROPIC_MODEL=claude-sonnet-4-5'} value={extra} onChange={(e) => setExtra(e.target.value)} />
          </div>
          </>}
          <small>保存后，空闲任务下次发送时更新配置；忙碌任务不会中断。环境检测仅在本地读取配置，不访问接口。</small>
          <div className="row gap">
            <button className="btn primary" data-tip="保存连接方式；空闲任务下次发送时更新，忙碌任务不中断" onClick={() => void saveNet()}>保存</button>
            <button className="btn" onClick={() => (close(), useStore.setState({ envOpen: true }), void useStore.getState().checkEnv())}>打开环境检测</button>
          </div>
        </section>
        <UpdateSettings />
      </div>
    </Modal>
  )
}

// ---------------- 环境向导 ----------------
function StatusIcon({ s }: { s: EnvCheckItem['status'] }) {
  if (s === 'neutral') return <CircleMinus size={18} className="ico neutral" aria-label="中性状态，未联网验证" />
  if (s === 'ok') return <CheckCircle2 size={18} className="ico ok" />
  if (s === 'checking') return <Spinner size={18} />
  if (s === 'warn') return <CircleAlert size={18} className="ico warn" />
  return <CircleX size={18} className="ico bad" />
}

export function EnvWizard() {
  const { env, envBusy, envLogs, settings, app } = useStore()
  const check = useStore((s) => s.checkEnv)
  const autoFix = useStore((s) => s.runAutoFix)
  const save = useStore((s) => s.saveSettings)
  const [busyItem, setBusyItem] = useState<string | null>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const close = () => {
    useStore.setState({ envOpen: false })
    if (!settings.setupDone && env?.ready) void save({ setupDone: true })
  }
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [envLogs])

  const url = [...envLogs].reverse().find((l) => l.text.startsWith('__URL__'))?.text.slice(7)
  const shown = envLogs.filter((l) => !l.text.startsWith('__'))
  const busy = envBusy || !!busyItem

  const one = async (id: string, fn: () => Promise<unknown>) => {
    setBusyItem(id)
    try {
      await fn()
      await check()
    } finally {
      setBusyItem(null)
    }
  }
  const installCmd = app.platform === 'win32' ? 'powershell -NoProfile -Command "irm https://claude.ai/install.ps1 | iex"' : 'curl -fsSL https://claude.ai/install.sh | bash'

  const action = (it: EnvCheckItem) => {
    if (it.status === 'ok' || busy) return null
    if (it.id === 'claude') return <button className="btn sm primary" data-tip="安装或修复本机 Claude Code，完成后重新检测环境" onClick={() => void one('claude', () => api.env.installClaude())}>{it.fixLabel ?? '安装'}</button>
    if (it.id === 'git' && it.fixable) return <button className="btn sm" data-tip={app.platform === 'darwin' ? '安装 Git，必要时弹出 macOS 命令行工具安装窗口' : '安装 Git；自动安装失败时打开官方下载页'} onClick={() => void one('git', () => api.env.installGit())}>{it.fixLabel ?? '安装'}</button>
    if (it.id === 'auth')
      return (
        <div className="row gap">
          {it.fixable && env?.claudePath && <button className="btn sm" data-tip="仅在你明确点击后启动账号登录；已在本机登录则无需重复操作" onClick={() => void api.env.login()}><LogIn size={13} /> 自行登录</button>}
          <button className="btn sm" data-tip="查看跟随本机或自定义连接设置；不要求填写新凭据" onClick={() => useStore.setState({ settingsOpen: true })}>连接设置</button>
        </div>
      )
    return null
  }

  const ready = !!env?.ready
  return (
    <Modal
      title={<span className="row gap"><Wand2 size={16} /> 环境检测</span>}
      width={700}
      onClose={close}
      footer={
        <>
          <button className="btn ghost" data-tip="打开系统终端并运行 Claude Code 官方安装命令" onClick={() => void api.env.openTerminal(installCmd)}><SquareTerminal size={14} /> 在终端中安装</button>
          <span className="grow" />
          <button className="btn" disabled={busy} onClick={() => void check()}><RefreshCw size={14} className={cx(envBusy && 'spin')} /> 重新检测</button>
          {ready ? (
            <button className="btn primary" onClick={close}>开始使用</button>
          ) : (
            <button className="btn primary" disabled={busy} data-tip={busy ? '正在检测或安装组件，请稍候' : '明确点击后安装缺少的 Claude Code 与 Git（安装需要联网）；不会自动登录或验证接口'} onClick={() => void autoFix()}>
              {busy ? <Spinner size={14} /> : <Wand2 size={14} />} 一键检测并安装
            </button>
          )}
        </>
      }
    >
      <p className="wiz-intro">DeskCode 复用本机 Claude Code，<b>无需重复登录</b>。自动检测仅做本地检查，不访问接口、不验证凭据或服务可用性。只有点击“测试连接”才发送 hi；安装或登录也只会在你明确点击后启动。</p>
      <div className="env-list">
        {(env?.items ?? []).map((it) => (
          <div className={cx('env-item', it.status)} key={it.id}>
            <StatusIcon s={busyItem === it.id ? 'checking' : it.status} />
            <div className="env-main">
              <div className="env-title">
                {it.title}
                {it.required && <span className="tag">必需</span>}
              </div>
              <div className="env-detail">{it.detail}</div>
            </div>
            <div className="env-act">{action(it)}</div>
          </div>
        ))}
        {!env && <div className="loading-hist"><Spinner size={16} /> 正在检测…</div>}
      </div>
      <ConnectionTest />
      {env && !env.supported && (
        <div className="inline-warn"><AlertTriangle size={14} /> 当前系统不在支持范围内（仅支持 Apple Silicon Mac 与 Windows），部分功能可能无法使用。</div>
      )}
      {url && (
        <div className="login-url">
          <LogIn size={14} /> 请在浏览器中完成授权：
          <a href={url} onClick={(e) => (e.preventDefault(), void api.app.openExternal(url))}>打开授权页面 <ExternalLink size={12} /></a>
        </div>
      )}
      {shown.length > 0 && (
        <div className="env-log" ref={logRef}>
          {shown.map((l, i) => (
            <div key={i} className={cx('log-line', l.stream)}>{l.text}</div>
          ))}
        </div>
      )}
      {env?.claudePath && (
        <p className="wiz-note">“已配置”不代表“已验证”。本机已能使用 Claude Code 时可直接尝试发送消息，无需因此重新登录。需要覆盖连接时再到设置中选择“自定义连接”。</p>
      )}
    </Modal>
  )
}

// ---------------- 工作区信任 ----------------
export function TrustDialog() {
  const p = useStore((s) => s.trustPrompt)
  const home = useStore((s) => s.app.home)
  if (!p) return null
  const broad = isBroadDir(p.cwd, home)
  const close = () => {
    useStore.setState({ trustPrompt: null })
    p.onCancel?.()
  }
  return (
    <Modal
      title={<span className="row gap"><ShieldAlert size={16} /> 要信任这个文件夹吗？</span>}
      width={500}
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={close}>取消</button>
          <button
            className={cx('btn solid', broad ? 'danger' : 'primary')}
            data-tip={broad ? '信任整个大范围目录，允许 Claude 读取、修改文件并运行命令' : '记住对此文件夹的信任，允许 Claude 读取、修改文件并运行命令'}
            onClick={() => {
              const go = p.onOk
              useStore.setState({ trustPrompt: null })
              void api.projects.trust(p.cwd).then(() => {
                void useStore.getState().refreshProjects()
                go()
              }).catch(() => {
                useStore.getState().toast('未能保存文件夹信任，请重试。')
                p.onCancel?.()
              })
            }}
          >
            {broad ? '我了解风险，信任并继续' : '信任并继续'}
          </button>
        </>
      }
    >
      <div className="trust-path">{homeShort(p.cwd, home)}</div>
      <p>Claude 将可以读取、修改并运行此文件夹中的文件和命令。请只在你信任其内容时继续（与终端里 <code>claude</code> 首次进入目录时的「trust this folder」提示一致）。</p>
      {broad && (
        <div className="inline-warn danger">
          <AlertTriangle size={14} /> 「{baseName(p.cwd) || p.cwd}」是范围很大的目录，其中可能包含大量个人文件。建议取消后改选具体的项目文件夹。
        </div>
      )}
    </Modal>
  )
}

// ---------------- 全局强提醒横幅 ----------------
export function AlertBanner() {
  const perms = useStore((s) => s.perms)
  const tasks = useStore((s) => s.tasks)
  const activeId = useStore((s) => s.activeId)
  const view = useStore((s) => s.view)
  const openTask = useStore((s) => s.openTask)
  const outside = perms.filter((p) => !(view === 'task' && p.taskId === activeId))
  if (!outside.length) return null
  const first = outside[0]
  const t = tasks.find((x) => x.id === first.taskId)
  const n = new Set(outside.map((p) => p.taskId)).size
  return (
    <div className="alert-banner" role="alert">
      <BellRing size={16} className="ring" />
      <span>
        {n > 1 ? `有 ${n} 个任务` : `任务「${t?.title ?? '未命名'}」`}正在等你确认（共 {outside.length} 项）
      </span>
      <button className="btn sm" data-tip="打开首个待确认任务，查看请求后再决定是否允许" onClick={() => void openTask(first.taskId)}>立即处理</button>
    </div>
  )
}
