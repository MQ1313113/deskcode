import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronRight, Download, FileText, FolderOpen, Maximize2, Play, Plus, RefreshCw, Server, ShieldCheck, Square, Trash2, X, Files } from 'lucide-react'
import type { ExtraDirectory, ExtraFile, ExtraPreviewData, ExtrasApi, ExtraService, ExtraResult, UpdateState, ExtraArtifact } from '@shared/extras'
import { fmtSize } from '@shared/files'
import './extras-panel.css'

const label = { idle: '未启动', starting: '启动中', running: '运行中', stopping: '停止中', exited: '已退出', failed: '异常退出' }
const live = (service: ExtraService) => ['starting', 'running', 'stopping'].includes(service.status)
const errorText = (error: unknown) => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(error)
type FileApi = ExtrasApi & { saveFileAs(token: string): Promise<ExtraResult> }

export function ExtrasPanel({ taskId, projectPath, cwd }: { taskId: string | null; projectPath: string | null; cwd: string | null }) {
  const bridge = (window as unknown as { desk?: { extras?: FileApi } }).desk?.extras
  const [section, setSection] = useState<'files' | 'services' | 'preview' | 'update'>('files')
  const [artifacts, setArtifacts] = useState<ExtraArtifact[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesError, setFilesError] = useState('')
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
  const taskRef = useRef(taskId)
  taskRef.current = taskId
  useEffect(() => {
    mounted.current = true
    if (!bridge) return () => { mounted.current = false }
    let alive = true
    void bridge.updateState().then(value => alive && setUpdate(value)).catch(failure => alive && setError(errorText(failure)))
    const off = bridge.onUpdate(value => { if (alive) setUpdate(value) })
    return () => { alive = false; mounted.current = false; off(); if (fileToken.current) void bridge.releaseFile(fileToken.current).catch(() => undefined) }
  }, [bridge])
  useEffect(() => {
    setDirectory(null); setSelectedId(null); setLog(''); setRemoveId(null); setShowAdd(false); setError('')
    if (fileToken.current && bridge) void bridge.releaseFile(fileToken.current).catch(() => undefined)
    fileToken.current = null; setFile(null); setFullPreview(false)
  }, [bridge, taskId, projectPath, cwd])
  useEffect(() => {
    setArtifacts([]); setFilesError('')
    if (!bridge || !taskId) { setFilesLoading(false); return }
    let alive = true, polling = false
    setFilesLoading(true)
    const refresh = async () => {
      if (polling || document.hidden) return
      polling = true
      try {
        if (!bridge.artifacts) throw new Error('本次文件接口未接入，请使用新版桌面应用。')
        const values = await bridge.artifacts(taskId)
        if (alive) { setArtifacts(values); setFilesError('') }
      } catch (failure) { if (alive) setFilesError(errorText(failure)) }
      finally { polling = false; if (alive) setFilesLoading(false) }
    }
    void refresh()
    const timer = setInterval(() => void refresh(), 1800)
    return () => { alive = false; clearInterval(timer) }
  }, [bridge, taskId])
  useEffect(() => {
    if (!bridge || section !== 'services') return
    let active = true, polling = false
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
  async function chooseFile(artifact?: ExtraArtifact) {
    if (!bridge) return
    const selectedTask = taskId
    const value = artifact && selectedTask ? await bridge.previewArtifact(selectedTask, artifact.path) : await bridge.pickFile()
    if (!value) return
    if (!mounted.current || selectedTask !== taskRef.current) { await bridge.releaseFile(value.token); return }
    if (fileToken.current) void bridge.releaseFile(fileToken.current).catch(() => undefined)
    fileToken.current = value.token; setFile(value)
  }
  const selected = serviceList.find(service => service.id === selectedId)
  const header = (id: typeof section, title: string, icon: React.ReactNode, note: string) => <button className={`ex-section-head ${section === id ? 'active' : ''}`} aria-expanded={section === id} data-testid={`extras-tab-${id}`} onClick={() => { setSection(id); setError('') }}>{icon}<strong>{title}</strong><small>{note}</small>{section === id ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button>
  const closeFile = () => { if (bridge && fileToken.current) void bridge.releaseFile(fileToken.current).catch(() => undefined); fileToken.current = null; setFile(null); setFullPreview(false) }
  const saveFile = () => action('saveFile', () => {
    if (!file || !bridge?.saveFileAs) throw new Error('另存为接口未接入，请使用新版桌面应用。')
    return bridge.saveFileAs(file.token)
  })
  const preview = file && <div className="ex-preview" data-testid="extras-file-preview"><div className="ex-file-head"><span><strong title={file.name}>{file.name}</strong><small>{fmtSize(file.size)} · {file.kind}</small></span><button className="icon-btn sm" data-testid="extras-save-file" aria-label="另存为" data-tip="另存为：通过系统保存对话框选择位置，保留原文件，不自动覆盖" disabled={!!busy} onClick={() => void saveFile()}><Download size={12} /></button><button className="icon-btn sm" data-testid="extras-preview-expand" aria-label="放大安全预览" data-tip="放大查看静态内容；不执行网页或文档脚本" onClick={() => setFullPreview(true)}><Maximize2 size={12} /></button><button className="icon-btn sm" aria-label="关闭文件预览并撤销授权" onClick={closeFile}><X size={13} /></button></div><PreviewContent data={file.preview} /><PdfAction file={file} disabled={!!busy} onOpen={() => void action('openPdf', () => bridge!.openPdf(file.token))} /></div>
  return <div className="ex-panel"><div className="ex-heading"><span>文件与服务</span><ShieldCheck size={13} /></div>{!bridge && <div className="ex-error" role="alert">文件与服务接口未接入，请在桌面应用中使用。</div>}
    {header('files', '本次文件', <Files size={14} />, artifacts.length ? `${artifacts.length} 个变更` : '生成与修改')}
    {section === 'files' && <section className="ex-body" aria-label="本次生成与变更文件"><p className="ex-note">只展示本次运行在任务工作目录中新增或修改的真实文件。点击文件静态预览，不自动执行。</p>{filesLoading && <div className="ex-empty" role="status">正在读取文件变更…</div>}{!filesLoading && !artifacts.length && !filesError && <div className="ex-empty" data-testid="artifacts-empty"><Files size={26} strokeWidth={1.3} /><span>{taskId ? '本次还没有文件变更' : '选择一个任务查看文件'}</span><small>{taskId ? '启动工具并生成或修改文件后，会显示在这里。独立目录不自动复制项目文件。' : '本次生成与修改的文件会归到对应任务。'}</small></div>}
    <div className="ex-artifact-list" data-testid="artifacts-list">{artifacts.map(artifact => <button className="ex-artifact" key={artifact.path} data-testid="artifact-item" data-path={artifact.path} data-change={artifact.change} title={artifact.path} data-tip="静态预览此任务中的真实变更文件；可放大查看或另存为" disabled={!!busy} onClick={() => void action('artifact', () => chooseFile(artifact))}><FileText size={14} /><span><strong>{artifact.name}</strong><small>{artifact.path}</small></span><em className={artifact.change}>{artifact.change === 'added' ? '新增' : '修改'}</em></button>)}</div>{filesError && <div className="ex-error" data-testid="artifacts-error" role="alert">{filesError}</div>}{preview}</section>}
    {header('services', '常驻服务', <Server size={14} />, serviceList.filter(live).length ? `${serviceList.filter(live).length} 运行中` : '手动启动')}
    {section === 'services' && <section className="ex-body" aria-label="手动服务"><p className="ex-note">你添加，你启动。切换任务不停止服务；不自动启动或猜测服务命令。</p><div className="ex-toolbar"><button className="btn sm" data-testid="extras-add-service" disabled={!bridge || !!busy} data-tip="保存服务名称、目录和命令；不会立即执行" onClick={() => setShowAdd(value => !value)}><Plus size={12} />添加服务</button><button className="icon-btn sm" aria-label="刷新服务列表" data-tip="读取手动服务状态，不执行任何命令" disabled={!bridge || !!busy} onClick={() => void action('refresh', refreshServices)}><RefreshCw size={12} /></button></div>
    {showAdd && <form className="ex-add-form" onSubmit={event => { event.preventDefault(); void action('add', async () => { if (!bridge || !directory) throw new Error('请先主动选择服务运行目录'); await bridge.addService({ name, command, cwd: directory.path, projectPath }, directory.token); setName(''); setCommand(''); setShowAdd(false); await refreshServices() }) }}><label>服务名称<input className="input" data-testid="extras-service-name" value={name} maxLength={100} placeholder="例如：前端开发服务" disabled={!!busy} onChange={event => setName(event.target.value)} /></label><label>运行目录<button className="ex-directory" type="button" data-testid="extras-service-directory" disabled={!!busy} title={directory?.path || cwd || projectPath || ''} data-tip="主动选择服务实际工作目录；独立任务目录可能没有项目依赖" onClick={() => void action('directory', async () => { const chosen = await bridge?.chooseServiceDirectory(); if (chosen) setDirectory(chosen) })}><FolderOpen size={13} /><span>{directory?.path || '主动选择目录…'}</span></button></label><label>命令<textarea className="input ex-command-input" data-testid="extras-service-command" value={command} maxLength={8000} placeholder="例如：npm run dev" rows={3} disabled={!!busy} onChange={event => setCommand(event.target.value)} /></label><p className="ex-note">这里只保存定义。实际执行前还有系统确认；服务命令不是安全沙箱。</p><div className="ex-form-actions"><button type="button" className="btn sm ghost" disabled={!!busy} onClick={() => setShowAdd(false)}>取消</button><button className="btn sm primary" data-testid="extras-save-service" disabled={!!busy || !directory || !name.trim() || !command.trim()}>保存定义</button></div></form>}
    {!serviceList.length && !showAdd && <div className="ex-empty"><Server size={23} strokeWidth={1.3} /><span>没有手动服务</span><small>添加一个服务，或主动选择目录查看已保存定义。</small><button className="btn sm ghost" disabled={!bridge || !!busy} onClick={() => void action('directory', async () => { const chosen = await bridge?.chooseServiceDirectory(); if (chosen) setDirectory(chosen); await refreshServices() })}>选择服务目录</button></div>}
    <div className="ex-service-list">{serviceList.map(service => <article className={`ex-service ${selectedId === service.id ? 'selected' : ''}`} key={service.id} data-testid="extras-service-item"><button className="ex-service-select" title={service.cwd} onClick={() => { setSelectedId(service.id); setLog(''); setRemoveId(null) }}><span className={`ex-dot ${service.status}`} /><strong>{service.name}</strong><small>{label[service.status]}</small></button><code title={service.command}>{service.command}</code><div className="ex-service-actions"><button className="btn sm ghost" data-testid={live(service) ? 'extras-service-stop' : 'extras-service-start'} disabled={!!busy || service.status === 'stopping'} data-tip={live(service) ? '停止你手动启动的常驻服务' : '启动前由系统确认，不自动执行'} onClick={() => void action(service.id, async () => { const result = live(service) ? await bridge!.stopService(service.id) : await bridge!.startService(service.id); await refreshServices(); return result })}>{live(service) ? <Square size={11} /> : <Play size={11} />}{service.status === 'stopping' ? '停止中' : live(service) ? '停止' : '启动'}</button><button className="btn sm ghost" data-testid="extras-service-logs" data-tip="显示本机服务日志，不当成模型回复" onClick={() => { setSelectedId(selectedId === service.id ? null : service.id); setLog('') }}>日志</button><button className="icon-btn sm" aria-label={`删除 ${service.name} 的定义`} disabled={!!busy || live(service)} onClick={() => setRemoveId(service.id)}><Trash2 size={12} /></button></div>{removeId === service.id && <div className="ex-remove-confirm"><span>仅移除服务定义？</span><button className="btn sm" onClick={() => setRemoveId(null)}>取消</button><button className="btn sm danger" onClick={() => void action('remove', async () => { const result = await bridge!.removeService(service.id); setRemoveId(null); if (selectedId === service.id) setSelectedId(null); await refreshServices(); return result })}>移除</button></div>}</article>)}</div>
    {selected && <div className="ex-log-panel"><div><strong>{selected.name} · 输出</strong><button className="icon-btn sm" aria-label="保存服务日志" data-tip="原生选择位置，导出当前服务日志；不发送给模型" disabled={!!busy} onClick={() => void action('saveLog', () => bridge!.saveServiceLog(selected.id))}><Download size={12} /></button></div><pre data-testid="extras-service-output">{log || '暂无输出；日志仅在本机显示。'}</pre><small>显示最近 256 KB；当前运行磁盘日志最多 2 MB。</small></div>}</section>}
    {header('preview', '本地预览', <FileText size={14} />, '主动选文件')}
    {section === 'preview' && <section className="ex-body" aria-label="安全文件预览"><p className="ex-note">主动选择任意本地文件。图片、表格、Office 文本与 PDF 静态缩略图可预览；网页、代码和 SVG 不执行脚本。</p><button className="btn sm ex-wide" data-testid="extras-pick-file" disabled={!bridge || !!busy} data-tip="系统文件对话框：只读取你明确选择的文件，不发送给模型" onClick={() => void action('file', () => chooseFile())}><FolderOpen size={13} />{busy === 'file' ? '正在读取…' : '选择文件预览'}</button>{!file && <div className="ex-empty"><FileText size={27} strokeWidth={1.2} /><span>安全、静态的本地预览</span><small>图片 / 文本 / 表格 / Office 文本<br />PDF 缩略图与系统阅读器</small></div>}{preview}</section>}
    {header('update', '版本信息', <RefreshCw size={14} />, update?.current ? `v${update.current}` : '仅查看')}
    {section === 'update' && <section className="ex-body" aria-label="正式版发布信息"><p className="ex-note">独立预览只查看正式频道的发布信息，不在此下载、覆盖安装或重启更新。你的稳定版保持不变。</p><div className="ex-update-status" data-testid="extras-update-status">{update?.status === 'checking' ? '正在检查正式版信息…' : update?.status === 'uptodate' ? '已经是最新正式版本' : update?.info ? `正式版 v${update.info.version}` : '尚未检查正式版信息'}</div><div className="ex-toolbar"><button className="btn sm" data-testid="extras-check-update" disabled={!bridge || !!busy || update?.status === 'checking'} data-tip="只读取公开的正式版发布信息，不下载或安装" onClick={() => void action('update', async () => setUpdate(await bridge!.checkUpdate()))}><RefreshCw size={12} />查看正式版信息</button><button className="btn sm ghost" disabled={!bridge || !!busy} data-tip="主动打开正式版公开发布页面" onClick={() => void action('page', () => bridge!.openReleasePage())}>发布页</button></div>{update?.info && <div className="ex-release"><strong>v{update.info.version}</strong><pre>{update.info.notes || '发布未附更新说明。'}</pre></div>}{update?.error && <div className="ex-error" role="alert">{update.error}</div>}</section>}
    {error && <div className="ex-error" data-testid="extras-error" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError('')}><X size={12} /></button></div>}<div className="ex-footer"><ShieldCheck size={11} />静态预览 · 服务由你启动</div>
    {fullPreview && file && createPortal(<FullPreview file={file} onClose={() => setFullPreview(false)} onSave={() => void saveFile()} disabled={!!busy}><PreviewContent data={file.preview} full /><PdfAction file={file} disabled={!!busy} onOpen={() => void action('openPdf', () => bridge!.openPdf(file.token))} /></FullPreview>, document.body)}
  </div>
}
function PdfAction({ file, disabled, onOpen }: { file: ExtraFile; disabled: boolean; onOpen: () => void }) {
  return file.preview.type === 'pdf' ? <div className="ex-pdf-notice"><p>主窗口不嵌入 PDF 脚本。{file.preview.thumb ? '静态缩略图不包含所有页面。' : '当前系统未提供缩略图。'}完整阅读可主动打开系统阅读器。</p><button className="btn sm" data-testid="extras-open-pdf" disabled={disabled} onClick={onOpen}><FolderOpen size={13} />打开系统 PDF 阅读器</button></div> : null
}
function PreviewContent({ data, full = false }: { data: ExtraPreviewData; full?: boolean }) {
  const [sheet, setSheet] = useState(0)
  useEffect(() => setSheet(0), [data])
  if (data.type === 'error') return <p className="ex-format-error">{data.error}</p>
  if (data.type === 'image') return <img className="ex-preview-image" alt="所选文件的本机图片预览" src={data.dataUrl} />
  if (data.type === 'pdf') return data.thumb ? <img className="ex-preview-image" alt="PDF 静态系统缩略图" src={data.thumb} /> : <div className="ex-pdf-placeholder"><FileText size={36} strokeWidth={1.2} /><strong>PDF 文档</strong><small>不加载脚本或内嵌活动页面</small></div>
  if (data.type === 'text') return <><pre className="ex-preview-text" data-testid="extras-text-preview">{full ? data.text : data.text.slice(0, 64000)}</pre>{(data.truncated || (!full && data.text.length > 64000)) && <small className="ex-truncation">{data.truncated ? '预览内容已截断，最多读取 1 MB 文本。' : '面板显示前 64 KB，放大预览查看更多。'}</small>}<small className="ex-encoding">{data.encoding} · 静态文本</small></>
  if (data.type === 'word') { const text = new DOMParser().parseFromString(data.html, 'text/html').body.textContent ?? ''; return <><pre className="ex-preview-text">{text}</pre><small className="ex-encoding">Office 提取文本 · 不加载活动内容</small></> }
  if (data.type === 'sheet') { const current = data.sheets[sheet]; return <div className="ex-sheet"><div className="ex-sheet-tabs">{data.sheets.map((item, index) => <button className={sheet === index ? 'selected' : ''} key={index} onClick={() => setSheet(index)}>{item.name}</button>)}</div>{current && <><div className="ex-table-scroll"><table><tbody>{current.rows.slice(0, full ? 1000 : 100).map((row, index) => <tr key={index}>{row.map((cell, col) => <td key={col}>{cell}</td>)}</tr>)}</tbody></table></div><small className="ex-truncation">{current.totalRows} 行 · {current.totalCols} 列；{full ? '最多显示 1000 行 × 60 列' : '面板最多 100 行，放大查看更多'}。</small></>}</div> }
  if (data.type === 'slides') return <div className="ex-slides">{data.thumb && <img className="ex-preview-image" alt="演示文稿静态缩略图" src={data.thumb} />}{data.slides.map(slide => <div key={slide.n}><small>第 {slide.n} 页 · 提取文本</small>{slide.texts.map((text, index) => <p key={index}>{text}</p>)}</div>)}</div>
  if (data.type === 'thumb') return data.thumb ? <img className="ex-preview-image" alt="系统静态缩略图" src={data.thumb} /> : <p className="ex-format-error">此格式暂无安全内置预览。</p>
  return <p className="ex-format-error">此内容不允许作为活动网页加载。</p>
}
function FullPreview({ file, onClose, onSave, disabled, children }: { file: ExtraFile; onClose: () => void; onSave: () => void; disabled: boolean; children: React.ReactNode }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    panel.current?.querySelector<HTMLButtonElement>('button[aria-label="退出放大预览"]')?.focus()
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
  return <div className="ex-full-mask" onPointerDown={event => { if (event.target === event.currentTarget) onClose() }}><div className="ex-full" ref={panel} role="dialog" aria-modal="true" aria-label={`安全预览 ${file.name}`}><div className="ex-full-head"><span><strong>{file.name}</strong><small>{fmtSize(file.size)} · 本机静态内容</small></span><button className="btn sm" data-testid="extras-full-save-file" disabled={disabled} data-tip="另存为：在原生保存对话框中选择目标位置，原文件保留" onClick={onSave}><Download size={13} />另存为</button><button className="icon-btn" aria-label="退出放大预览" onClick={onClose}><X size={17} /></button></div><div className="ex-full-content">{children}</div></div></div>
}
