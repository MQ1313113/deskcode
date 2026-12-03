import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronRight, Download, FileText, FolderOpen, Maximize2, Play, Plus, RefreshCw, Server, ShieldCheck, Square, Trash2, X } from 'lucide-react'
import type { ExtraDirectory, ExtraFile, ExtraPreviewData, ExtrasApi, ExtraService, ExtraResult, UpdateState } from '@shared/extras'
import { fmtSize } from '@shared/files'
import './extras-panel.css'

const label = { idle: '未启动', starting: '启动中', running: '运行中', stopping: '停止中', exited: '已退出', failed: '异常退出' }
const live = (service: ExtraService) => ['starting', 'running', 'stopping'].includes(service.status)
const errorText = (error: unknown) => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error)

/** 不增加 window.desk 全局声明；与通用终端 API 使用独立 extras 字段。 */
export function ExtrasPanel({ projectPath, cwd }: { projectPath: string | null; cwd: string | null }) {
  const bridge = (window as unknown as { desk?: { extras?: ExtrasApi } }).desk?.extras
  const [section, setSection] = useState<'services' | 'preview' | 'update'>('services')
  const [serviceList, setServiceList] = useState<ExtraService[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [log, setLog] = useState('')
  const [showAdd, setShowAdd] = useState(false)
  const [directory, setDirectory] = useState<ExtraDirectory | null>(null)
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [file, setFile] = useState<ExtraFile | null>(null)
  const [fullPreview, setFullPreview] = useState(false)
  const [update, setUpdate] = useState<UpdateState | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const fileToken = useRef<string | null>(null)
  const busyRef = useRef(false)

  useEffect(() => {
    mounted.current = true
    if (!bridge) return () => { mounted.current = false }
    let alive = true
    void bridge.updateState().then(value => alive && setUpdate(value)).catch(failure => alive && setError(errorText(failure)))
    const off = bridge.onUpdate(value => { if (alive) setUpdate(value) })
    return () => { alive = false; mounted.current = false; off(); if (fileToken.current) void bridge.releaseFile(fileToken.current).catch(() => undefined) }
  }, [bridge])
  useEffect(() => { setDirectory(null); setSelectedId(null); setLog(''); setRemoveId(null) }, [projectPath, cwd])
  useEffect(() => {
    if (!bridge || section !== 'services') return
    let active = true
    let polling = false
    const refresh = async () => {
      if (polling || document.hidden) return
      polling = true
      try {
        const values = await bridge.services()
        if (active) setServiceList(values)
        if (selectedId) { const text = await bridge.serviceLogs(selectedId); if (active) setLog(text) }
      } catch (failure) { if (active) setError(errorText(failure)) }
      finally { polling = false }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 1800)
    return () => { active = false; clearInterval(timer) }
  }, [bridge, section, selectedId, projectPath, cwd, directory?.token])
  async function action(key: string, operation: () => Promise<unknown>) {
    if (busyRef.current || !bridge) return
    busyRef.current = true; setBusy(key); setError('')
    try {
      const value = await operation()
      if (value && typeof value === 'object' && 'ok' in value && !(value as ExtraResult).ok && !(value as ExtraResult).canceled) throw new Error((value as ExtraResult).error || '操作未完成')
    } catch (failure) { if (mounted.current) setError(errorText(failure)) }
    finally { busyRef.current = false; if (mounted.current) setBusy('') }
  }
  async function refreshServices() { if (bridge) setServiceList(await bridge.services()) }
  async function selectFile() {
    if (!bridge) return
    const value = await bridge.pickFile()
    if (!mounted.current) { if (value) await bridge.releaseFile(value.token); return }
    if (value) {
      if (fileToken.current) void bridge.releaseFile(fileToken.current).catch(() => undefined)
      fileToken.current = value.token; setFile(value)
    }
  }
  const selected = serviceList.find(service => service.id === selectedId)
  const header = (id: typeof section, title: string, icon: React.ReactNode, note: string) => <button className={`ex-section-head ${section === id ? 'active' : ''}`} aria-expanded={section === id} data-testid={`extras-tab-${id}`} onClick={() => { setSection(id); setError('') }}>{icon}<strong>{title}</strong><small>{note}</small>{section === id ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button>
  const closeFile = () => { if (bridge && fileToken.current) void bridge.releaseFile(fileToken.current).catch(() => undefined); fileToken.current = null; setFile(null); setFullPreview(false) }

  return <div className="ex-panel">
    <div className="ex-heading"><span>工作台工具</span><ShieldCheck size={13} /></div>
    {!bridge && <div className="ex-error" role="alert">附加功能接口未接入，请在桌面应用中使用。</div>}
    {header('services', '常驻服务', <Server size={14} />, serviceList.filter(live).length ? `${serviceList.filter(live).length} 运行中` : '手动启动')}
    {section === 'services' && <section className="ex-body" aria-label="手动服务">
      <p className="ex-note">你添加，你启动。切换任务不停止服务；退出时确认停止，不自动恢复旧配置。</p>
      <div className="ex-toolbar"><button className="btn sm" data-testid="extras-add-service" disabled={!bridge || !!busy} onClick={() => setShowAdd(value => !value)}><Plus size={12} />添加服务</button><button className="icon-btn sm" aria-label="刷新服务列表" data-tip="读取手动服务状态，不执行任何命令" disabled={!bridge || !!busy} onClick={() => void action('refresh', refreshServices)}><RefreshCw size={12} /></button></div>
      {showAdd && <form className="ex-add-form" onSubmit={event => { event.preventDefault(); void action('add', async () => {
        if (!bridge || !directory) throw new Error('请先主动选择服务运行目录')
        await bridge.addService({ name, command, cwd: directory.path, projectPath }, directory.token)
        setName(''); setCommand(''); setShowAdd(false); await refreshServices()
      }) }}>
        <label>服务名称<input className="input" data-testid="extras-service-name" value={name} maxLength={100} placeholder="例如：前端开发服务" disabled={!!busy} onChange={event => setName(event.target.value)} /></label>
        <label>运行目录<button className="ex-directory" type="button" data-testid="extras-service-directory" disabled={!!busy} title={directory?.path || cwd || projectPath || ''} onClick={() => void action('directory', async () => { const chosen = await bridge?.chooseServiceDirectory(); if (chosen) setDirectory(chosen) })}><FolderOpen size={13} /><span>{directory?.path || '主动选择目录…'}</span></button></label>
        <label>命令<textarea className="input ex-command-input" data-testid="extras-service-command" value={command} maxLength={8000} placeholder="例如：npm run dev" rows={3} disabled={!!busy} onChange={event => setCommand(event.target.value)} /></label>
        <p className="ex-note">仅保存定义，不执行。真正启动前还有本机确认；命令并非安全沙箱。</p>
        <div className="ex-form-actions"><button type="button" className="btn sm ghost" disabled={!!busy} onClick={() => setShowAdd(false)}>取消</button><button className="btn sm primary" data-testid="extras-save-service" disabled={!!busy || !directory || !name.trim() || !command.trim()}>保存定义</button></div>
      </form>}
      {!serviceList.length && !showAdd && <div className="ex-empty"><Server size={23} strokeWidth={1.3} /><span>没有手动服务</span><small>先添加一个服务，或主动选择它的目录查看已保存定义。</small><button className="btn sm ghost" disabled={!bridge || !!busy} onClick={() => void action('directory', async () => { const chosen = await bridge?.chooseServiceDirectory(); if (chosen) setDirectory(chosen); await refreshServices() })}>选择服务目录</button></div>}
      <div className="ex-service-list">{serviceList.map(service => <article className={`ex-service ${selectedId === service.id ? 'selected' : ''}`} key={service.id} data-testid="extras-service-item">
        <button className="ex-service-select" title={service.cwd} onClick={() => { setSelectedId(service.id); setLog(''); setRemoveId(null) }}><span className={`ex-dot ${service.status}`} /><strong>{service.name}</strong><small>{label[service.status]}</small></button>
        <code title={service.command}>{service.command}</code>
        <div className="ex-service-actions"><button className="btn sm ghost" data-testid={live(service) ? 'extras-service-stop' : 'extras-service-start'} disabled={!!busy || service.status === 'stopping'} onClick={() => void action(service.id, async () => { const result = live(service) ? await bridge!.stopService(service.id) : await bridge!.startService(service.id); await refreshServices(); return result })}>{live(service) ? <Square size={11} /> : <Play size={11} />}{service.status === 'stopping' ? '停止中' : live(service) ? '停止' : '启动'}</button><button className="btn sm ghost" data-testid="extras-service-logs" onClick={() => { setSelectedId(selectedId === service.id ? null : service.id); setLog('') }}>日志</button><button className="icon-btn sm" aria-label={`删除 ${service.name} 的定义`} disabled={!!busy || live(service)} onClick={() => setRemoveId(service.id)}><Trash2 size={12} /></button></div>
        {removeId === service.id && <div className="ex-remove-confirm"><span>仅移除服务定义？</span><button className="btn sm" onClick={() => setRemoveId(null)}>取消</button><button className="btn sm danger" onClick={() => void action('remove', async () => { const result = await bridge!.removeService(service.id); setRemoveId(null); if (selectedId === service.id) setSelectedId(null); await refreshServices(); return result })}>移除</button></div>}
      </article>)}</div>
      {selected && <div className="ex-log-panel"><div><strong>{selected.name} · 输出</strong><button className="icon-btn sm" aria-label="保存服务日志" data-tip="原生选择位置，导出当前日志尾部；不发送给模型" disabled={!!busy} onClick={() => void action('saveLog', () => bridge!.saveServiceLog(selected.id))}><Download size={12} /></button></div><pre data-testid="extras-service-output">{log || '暂无输出；日志仅在本机显示。'}</pre><small>显示最近 256 KB；当前运行磁盘日志最多 2 MB。</small></div>}
    </section>}
    {header('preview', '文件预览', <FileText size={14} />, '主动选择')}
    {section === 'preview' && <section className="ex-body" aria-label="安全文件预览">
      <p className="ex-note">仅查看主动选择的文件。不遍历邻近目录，不发送给模型；网页、代码和 SVG 只显示静态文本。</p>
      <button className="btn sm ex-wide" data-testid="extras-pick-file" disabled={!bridge || !!busy} onClick={() => void action('file', selectFile)}><FolderOpen size={13} />{busy === 'file' ? '正在读取…' : '选择文件预览'}</button>
      {!file && <div className="ex-empty"><FileText size={27} strokeWidth={1.2} /><span>安全、静态的本地预览</span><small>图片 / 文本 / 表格 / Office 文本<br />PDF 系统缩略图与主动打开阅读器</small></div>}
      {file && <div className="ex-preview"><div className="ex-file-head"><span><strong title={file.name}>{file.name}</strong><small>{fmtSize(file.size)} · {file.kind}</small></span><button className="icon-btn sm" aria-label="放大安全预览" onClick={() => setFullPreview(true)}><Maximize2 size={12} /></button><button className="icon-btn sm" aria-label="关闭文件预览并撤销授权" onClick={closeFile}><X size={13} /></button></div><PreviewContent data={file.preview} /><PdfAction file={file} disabled={!!busy} onOpen={() => void action('openPdf', () => bridge!.openPdf(file.token))} /></div>}
    </section>}
    {header('update', '版本更新', <RefreshCw size={14} />, update?.current ? `v${update.current}` : '安全更新')}
    {section === 'update' && <section className="ex-body" aria-label="安全手动更新">
      <p className="ex-note">公开源 MQ1313113/deskcode。检查、下载与重启由你主动点击；不读取旧 Token、代理或模型设置。</p>
      <div className="ex-update-status" data-testid="extras-update-status">{update?.installPending ? '正在确认安全退出…' : update?.status === 'checking' ? '正在检查…' : update?.status === 'uptodate' ? '已经是最新版本' : update?.status === 'downloading' ? '正在下载与校验…' : update?.status === 'ready' ? '已下载并校验，等待你重启' : update?.status === 'installing' ? '更新助手正在准备…' : update?.status === 'available' ? `发现新版本 v${update.info?.version}` : update?.status === 'error' ? '更新未完成' : '尚未检查更新'}</div>
      <div className="ex-toolbar"><button className="btn sm" data-testid="extras-check-update" disabled={!bridge || !!busy || !!update?.installPending || ['checking', 'downloading', 'installing'].includes(update?.status || '')} onClick={() => void action('update', async () => setUpdate(await bridge!.checkUpdate()))}><RefreshCw size={12} />检查更新</button><button className="btn sm ghost" disabled={!bridge || !!busy} onClick={() => void action('page', () => bridge!.openReleasePage())}>发布页</button></div>
      {update?.manualReason && <p className="ex-note">{update.manualReason}</p>}
      {update?.info && <div className="ex-release"><strong>v{update.info.version}</strong><pre>{update.info.notes || '发布未附更新说明。'}</pre></div>}
      {update?.progress && <div className="ex-progress"><progress max={update.progress.total || Math.max(update.progress.received, 1)} value={update.progress.received} /><span>{fmtSize(update.progress.received)}{update.progress.total ? ` / ${fmtSize(update.progress.total)}` : ''}</span><small>{update.progress.via}{update.progress.speed ? ` · ${fmtSize(update.progress.speed)}/s` : ''}</small></div>}
      {update?.status === 'downloading' && <button className="btn sm" disabled={!!update.installPending} onClick={() => void bridge?.cancelUpdate().catch(failure => setError(errorText(failure)))}>取消下载（保留续传）</button>}
      {update?.info && ['available', 'error'].includes(update.status) && <button className="btn sm primary ex-wide" disabled={!!busy || !update.canAutoInstall || !!update.installPending} data-testid="extras-download-update" onClick={() => void action('download', async () => setUpdate(await bridge!.downloadUpdate()))}><Download size={13} />下载并验证 SHA-256</button>}
      {update?.status === 'ready' && <button className="btn sm primary ex-wide" data-testid="extras-install-update" disabled={!!busy || !update.canAutoInstall || !!update.installPending} onClick={() => void action('install', () => bridge!.installUpdate())}>安全退出、重启并更新</button>}
      {update?.error && <div className="ex-error" role="alert">{update.error}</div>}
    </section>}
    {error && <div className="ex-error" data-testid="extras-error" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError('')}><X size={12} /></button></div>}
    <div className="ex-footer"><ShieldCheck size={11} />不接入模型 · 无自动执行</div>
    {fullPreview && file && createPortal(<FullPreview file={file} onClose={() => setFullPreview(false)}><PreviewContent data={file.preview} full /><PdfAction file={file} disabled={!!busy} onOpen={() => void action('openPdf', () => bridge!.openPdf(file.token))} /></FullPreview>, document.body)}
  </div>
}
function PdfAction({ file, disabled, onOpen }: { file: ExtraFile; disabled: boolean; onOpen: () => void }) {
  return file.preview.type === 'pdf' ? <div className="ex-pdf-notice"><p>主窗口不嵌入 PDF 脚本。{file.preview.thumb ? '系统提供的静态缩略图不包含所有页面。' : '当前系统未提供缩略图。'}完整阅读需你主动打开系统 PDF 阅读器。</p><button className="btn sm" data-testid="extras-open-pdf" disabled={disabled} onClick={onOpen}><FolderOpen size={13} />打开系统 PDF 阅读器</button></div> : null
}
function PreviewContent({ data, full = false }: { data: ExtraPreviewData; full?: boolean }) {
  const [sheet, setSheet] = useState(0)
  useEffect(() => setSheet(0), [data])
  if (data.type === 'error') return <p className="ex-format-error">{data.error}</p>
  if (data.type === 'image') return <img className="ex-preview-image" alt="主动选择文件的本机图片预览" src={data.dataUrl} />
  if (data.type === 'pdf') return data.thumb ? <img className="ex-preview-image" alt="PDF 静态系统缩略图" src={data.thumb} /> : <div className="ex-pdf-placeholder"><FileText size={36} strokeWidth={1.2} /><strong>PDF 文档</strong><small>不加载文档脚本或内嵌活动页面</small></div>
  if (data.type === 'text') return <><pre className="ex-preview-text" data-testid="extras-text-preview">{full ? data.text : data.text.slice(0, 64000)}</pre>{(data.truncated || (!full && data.text.length > 64000)) && <small className="ex-truncation">{data.truncated ? '预览内容已截断，最多读取 1 MB 文本。' : '面板显示前 64 KB，放大预览查看更多。'}</small>}<small className="ex-encoding">{data.encoding} · 静态文本</small></>
  if (data.type === 'sheet') {
    const current = data.sheets[sheet]
    return <div className="ex-sheet"><div className="ex-sheet-tabs">{data.sheets.map((item, index) => <button className={sheet === index ? 'selected' : ''} key={index} onClick={() => setSheet(index)}>{item.name}</button>)}</div>{current && <><div className="ex-table-scroll"><table><tbody>{current.rows.slice(0, full ? 1000 : 100).map((row, index) => <tr key={index}>{row.map((cell, col) => <td key={col}>{cell}</td>)}</tr>)}</tbody></table></div><small className="ex-truncation">{current.totalRows} 行 · {current.totalCols} 列；{full ? '最多显示 1000 行 × 60 列' : '面板最多 100 行，放大查看更多'}。</small></>}</div>
  }
  if (data.type === 'slides') return <div className="ex-slides">{data.thumb && <img className="ex-preview-image" alt="演示文稿静态缩略图" src={data.thumb} />}{data.slides.map(slide => <div key={slide.n}><small>第 {slide.n} 页 · 提取文本</small>{slide.texts.map((text, index) => <p key={index}>{text}</p>)}</div>)}</div>
  if (data.type === 'thumb') return data.thumb ? <img className="ex-preview-image" alt="系统静态缩略图" src={data.thumb} /> : <p className="ex-format-error">此格式暂无安全内置预览。</p>
  return <p className="ex-format-error">此内容不允许作为活动网页加载。</p>
}
function FullPreview({ file, onClose, children }: { file: ExtraFile; onClose: () => void; children: React.ReactNode }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const close = panel.current?.querySelector<HTMLButtonElement>('button'); close?.focus()
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
      if (event.key === 'Tab') {
        const buttons = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])
        if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus() }
        else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus() }
      }
    }
    document.addEventListener('keydown', handler)
    return () => { document.removeEventListener('keydown', handler); previous?.focus() }
  }, [onClose])
  return <div className="ex-full-mask" onPointerDown={event => { if (event.target === event.currentTarget) onClose() }}><div className="ex-full" ref={panel} role="dialog" aria-modal="true" aria-label={`安全预览 ${file.name}`}><div className="ex-full-head"><span><strong>{file.name}</strong><small>{fmtSize(file.size)} · 本机静态内容</small></span><button className="icon-btn" aria-label="退出放大预览" onClick={onClose}><X size={17} /></button></div><div className="ex-full-content">{children}</div></div></div>
}
