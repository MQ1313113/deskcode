import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CheckCircle2, FolderOpen, Info, LoaderCircle, RefreshCw, X } from 'lucide-react'
import type { DirectoryImportKind, DirectoryImportPick, DirectoryImportPreview, DirectoryImportResult, DirectoryImportRow } from '@shared/directoryImport'
import { errorText, type Project } from './desk'
import './directory-import.css'

type ImportState = 'idle' | 'picking' | 'cancelled' | 'preview' | 'confirming' | 'cancelling' | 'failed' | 'succeeded'
const kindName: Record<DirectoryImportKind, string> = { project: '项目', task: '任务' }
const unsupported = '当前桌面版本未连接目录导入接口，请更新后重试；尚未导入任何目录。'
const focusable = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]'

function availableKinds(row: DirectoryImportRow): DirectoryImportKind[] {
  return row.allowed.filter(kind => !row.existing.includes(kind))
}

export function DirectoryImportDialog({ projects, returnFocus, onClose, onImported }: {
  projects: Project[]
  returnFocus: HTMLElement | null
  onClose: () => void
  /** Refresh only: importing must never select a task, open a project, or start any tool. */
  onImported: () => Promise<boolean>
}) {
  const [state, setState] = useState<ImportState>('idle')
  const [preview, setPreview] = useState<DirectoryImportPreview | null>(null)
  const [kinds, setKinds] = useState<Record<string, DirectoryImportKind | ''>>({})
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [result, setResult] = useState<DirectoryImportResult | null>(null)
  const [needsRescan, setNeedsRescan] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLButtonElement>(null)
  const lock = useRef(false)
  const token = useRef<string | null>(null)
  const alive = useRef(true)
  const closeRef = useRef<() => void>(() => {})
  const busy = state === 'picking' || state === 'confirming' || state === 'cancelling' || refreshing

  // Mount/unmount alone owns initial and return focus. Polling, checkbox edits, and errors never refocus inputs.
  useLayoutEffect(() => {
    alive.current = true
    const modal = box.current
    const opener = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    picker.current?.focus({ preventScroll: true })
    return () => {
      alive.current = false
      // The parent removes inert in the same commit; defer until that DOM update has completed.
      if (opener?.isConnected && (modal?.contains(document.activeElement) || document.activeElement === document.body)) requestAnimationFrame(() => {
        if (opener.isConnected && (modal?.contains(document.activeElement) || document.activeElement === document.body)) opener.focus({ preventScroll: true })
      })
    }
  }, [])
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation()
        if (!lock.current) closeRef.current()
      } else if (event.key === 'Tab') {
        const nodes = Array.from(box.current?.querySelectorAll<HTMLElement>(focusable) ?? [])
        const first = nodes[0], last = nodes[nodes.length - 1]
        if (!first) { event.preventDefault(); box.current?.focus(); return }
        if (!box.current?.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus() }
        else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [])

  function rowKind(row: DirectoryImportRow): DirectoryImportKind | '' {
    if (Object.prototype.hasOwnProperty.call(kinds, row.id)) return kinds[row.id]
    return row.suggested !== 'folder' && availableKinds(row).includes(row.suggested) ? row.suggested : ''
  }
  function canPick(row: DirectoryImportRow, kind = rowKind(row)): kind is DirectoryImportKind {
    const parentAvailable = !!row.parentProjectPath && (projects.some(project => project.path === row.parentProjectPath) || !!preview?.rows.some(parent => parent.path === row.parentProjectPath && (parent.allowed.includes('project') || parent.existing.includes('project'))))
    return !!kind && availableKinds(row).includes(kind) && (kind !== 'task' || parentAvailable)
  }
  const picks: DirectoryImportPick[] = (preview?.rows ?? []).flatMap(row => {
    const kind = rowKind(row)
    return checked.has(row.id) && canPick(row, kind) ? [{ id: row.id, kind }] : []
  })
  const selectedProjects = new Set((preview?.rows ?? []).filter(row => checked.has(row.id) && rowKind(row) === 'project' && canPick(row)).map(row => row.path))
  const existingProjects = new Set([...projects.map(project => project.path), ...(preview?.rows ?? []).filter(row => row.existing.includes('project')).map(row => row.path)])
  const requiredParents = [...new Set((preview?.rows ?? []).filter(row => checked.has(row.id) && rowKind(row) === 'task' && canPick(row)).map(row => row.parentProjectPath!).filter(path => !selectedProjects.has(path) && !existingProjects.has(path)))]
  const selectableRows = (preview?.rows ?? []).filter(row => availableKinds(row).length > 0)
  const onlyExisting = !!preview?.rows.length && !selectableRows.length && preview.rows.every(row => row.existing.length > 0)
  const sortedRows = [...(preview?.rows ?? [])].sort((a, b) => a.id === b.id ? 0 : a.path === preview?.root ? -1 : b.path === preview?.root ? 1 : a.path.localeCompare(b.path, 'zh-CN', { numeric: true }))

  async function releasePreview() {
    if (!token.current) return
    if (!window.desk?.cancelDirectoryImport) throw new Error(unsupported)
    await window.desk.cancelDirectoryImport(token.current)
    token.current = null
  }
  async function chooseDirectory() {
    if (lock.current) return
    lock.current = true; setError(''); setState('picking')
    try {
      if (!window.desk?.pickDirectoryImport || !window.desk.confirmDirectoryImport || !window.desk.cancelDirectoryImport) throw new Error(unsupported)
      await releasePreview()
      setPreview(null); setChecked(new Set()); setKinds({}); setResult(null); setNeedsRescan(false); setRefreshFailed(false)
      const value = await window.desk.pickDirectoryImport()
      if (!alive.current) {
        if (value) await window.desk.cancelDirectoryImport(value.token)
        return
      }
      token.current = value?.token ?? null
      setPreview(value); setState(value ? 'preview' : 'cancelled')
    } catch (failure) {
      if (alive.current) { setError(`目录读取未完成：${errorText(failure)}`); setState('failed') }
    } finally {
      lock.current = false
      // Native pickers may leave focus on body. Restore only after the picker returns, not on every render.
      if (alive.current) requestAnimationFrame(() => {
        if (alive.current && !box.current?.contains(document.activeElement)) picker.current?.focus({ preventScroll: true })
      })
    }
  }
  async function close() {
    if (lock.current) return
    lock.current = true; setError('')
    if (token.current) setState('cancelling')
    try { await releasePreview(); onClose() }
    catch (failure) { setError(`取消预览未完成：${errorText(failure)}。未执行导入，可再次点击取消。`); setState('failed') }
    finally { lock.current = false }
  }
  closeRef.current = () => { void close() }

  async function refreshList() {
    const refreshed = await onImported()
    if (!alive.current) return
    setRefreshFailed(!refreshed)
    if (!refreshed) setError('导入结果已保存，但左侧列表刷新失败；请点击“重试刷新列表”。不要重复确认导入。')
  }
  async function confirm() {
    if (lock.current || !preview || !picks.length || result || needsRescan) return
    lock.current = true; setState('confirming'); setError('')
    let confirmed = false
    try {
      if (!window.desk?.confirmDirectoryImport) throw new Error(unsupported)
      const value = await window.desk.confirmDirectoryImport(preview.token, picks)
      confirmed = true; token.current = null
      if (!alive.current) return
      setResult(value); setChecked(new Set()); setState('succeeded')
      await refreshList()
    } catch (failure) {
      if (alive.current) {
        if (confirmed) { setRefreshFailed(true); setError(`导入结果已保存，但列表刷新失败：${errorText(failure)}。请重试刷新列表，不要重复导入。`) }
        else { setNeedsRescan(true); setState('failed'); setError(`确认导入未完成：${errorText(failure)}。为避免重复提交，请重新选择目录预览后再确认；不会自动重试。`) }
      }
    } finally { lock.current = false }
  }
  async function retryRefresh() {
    if (lock.current) return
    lock.current = true; setRefreshing(true); setError('')
    try { await refreshList() }
    catch (failure) { setError(`列表刷新失败：${errorText(failure)}。导入结果已保存，请勿重复导入。`) }
    finally { lock.current = false; setRefreshing(false) }
  }
  function parentMessage(row: DirectoryImportRow) {
    if (row.existing.includes('task')) return '已登记，保留原归属。'
    if (!row.parentProjectPath) return '未提供可用的所属项目路径，暂不能选择为任务；请重新预览。'
    if (existingProjects.has(row.parentProjectPath)) return '确认后关联此已有项目，不会重复导入父项目。'
    if (!preview?.rows.some(parent => parent.path === row.parentProjectPath && parent.allowed.includes('project'))) return '所需父项目未列入本次预览且尚未登记，暂不能选择为任务；请选择包含父项目的目录重新预览。'
    if (selectedProjects.has(row.parentProjectPath)) return '确认后关联本次已勾选的父项目。'
    return '确认此任务时，也会将预览中的这个所需父项目加入列表，即使未单独勾选父项目。'
  }
  const statusText = state === 'picking' ? '正在等待本机目录选择 / 读取候选目录… 尚未导入。'
    : state === 'confirming' ? '正在确认导入，请勿重复提交；不会打开或运行项目。'
    : state === 'cancelling' ? '正在取消预览，未执行导入…'
    : state === 'cancelled' ? '已取消目录选择，未导入任何内容。可重新选择目录。'
    : state === 'succeeded' ? '本次导入已完成。未打开项目，未运行任何任务。'
    : state === 'failed' ? '操作未完成，请查看提示。不会自动重试或自动运行。'
    : preview ? `已读取 ${preview.rows.length} 个候选，默认全部不勾选；普通文件夹请先选类型，再勾选。`
    : '先选择本机目录，再预览并逐项勾选。只有点击“确认导入”才会写入列表。'

  return <div className="modal-mask directory-import-mask" onPointerDown={event => { if (event.target === event.currentTarget && !lock.current) void close() }}>
    <div ref={box} className="modal directory-import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-heading" aria-describedby="import-description" data-testid="import-dialog" tabIndex={-1}>
      <div className="modal-head"><h2 id="import-heading">从已有目录导入</h2><button type="button" className="icon-btn" aria-label="关闭目录导入" disabled={busy} onClick={() => void close()}><X size={17} /></button></div>
      <div className="directory-import-body">
        <p id="import-description" className="import-description">将本机已有目录加入 DeskCode 项目与任务列表。不复制或修改目录中的文件，也不读取旧工具会话；无需安装或配置 Claude。</p>
        <div className="import-picker-bar"><button ref={picker} type="button" className="btn" data-testid="import-picker" disabled={busy} onClick={() => void chooseDirectory()}>{state === 'picking' ? <LoaderCircle size={15} className="spin" /> : <FolderOpen size={15} />}{preview || result ? '重新选择本机目录…' : '选择本机目录…'}</button><span>打开系统目录选择器</span></div>
        <div className="import-status" role="status" aria-live="polite" data-testid="import-status" data-state={state}>{busy && <LoaderCircle size={13} className="spin" />}<span>{statusText}</span></div>
        {state === 'cancelled' && <div className="import-empty" data-testid="import-result">已取消本机目录选择，未导入任何内容。</div>}
        {preview && !result && <>
          <section className={`import-scope ${preview.truncated ? 'partial' : ''}`} data-testid="import-scope" aria-label="扫描范围">
            <strong>{preview.truncated ? '扫描部分结果 · 已达到本次扫描范围或数量限制' : '扫描范围提示'}</strong>
            <span>所选目录：<code>{preview.root}</code></span>
            <span>仅展示本次有限范围扫描发现的候选，不代表全盘或无限递归扫描。扫描跳过 {preview.skipped} 项。{preview.truncated && '部分目录可能未列出；可选择更具体的子目录重新扫描。'}</span>
          </section>
          {!preview.rows.length && <div className="import-empty" data-testid="import-result">该目录的本次扫描范围内没有可导入的候选。未写入任何内容，可重新选择更具体的目录。</div>}
          {onlyExisting && <div className="import-empty" data-testid="import-result">本次候选均已导入，无需重复导入。未新增任何项目或任务。</div>}
          {!!preview.rows.length && !selectableRows.length && !onlyExisting && <div className="import-empty" data-testid="import-result">本次候选没有可用的导入类型，不能勾选。请查看各行说明或重新选择目录。</div>}
          <div className="import-rows" aria-label="候选目录">
            {sortedRows.map(row => {
              const kind = rowKind(row), options = availableKinds(row), selected = checked.has(row.id) && canPick(row)
              return <div key={row.id} className={`import-row ${selected ? 'selected' : ''}`} data-testid="import-row" data-id={row.id} data-path={row.path} data-name={row.name} data-suggested={row.suggested} data-existing={row.existing.join(',')}>
                <div className="import-row-top"><input type="checkbox" data-testid="import-check" aria-label={`导入 ${row.name}`} checked={selected} disabled={busy || !!result || needsRescan || !canPick(row)} onChange={event => { const value = event.target.checked; setChecked(previous => { const next = new Set(previous); value ? next.add(row.id) : next.delete(row.id); return next }) }} /><strong>{row.name}</strong><span className="import-kind-badge">{row.suggested === 'folder' ? '普通文件夹 · 不自动推断' : `${kindName[row.suggested]}候选`}</span>{row.existing.length > 0 && <span className="import-existing" data-testid="import-existing">已导入为{row.existing.map(value => kindName[value]).join(' / ')}</span>}</div>
                <div className="import-row-details"><div className="import-path"><span>完整路径</span><code>{row.path}</code></div><p className="import-reason">{row.reason}</p>
                  <label className="import-kind-field"><span>导入为</span><select className="input" data-testid="import-kind" aria-label={`${row.name} 的导入类型`} value={kind} disabled={busy || needsRescan || !options.length} onChange={event => { const value = event.target.value as DirectoryImportKind | ''; setKinds(previous => ({ ...previous, [row.id]: value })); setChecked(previous => { const next = new Set(previous); next.delete(row.id); return next }) }}><option value="">{row.suggested === 'folder' ? '请显式指定：项目或任务' : options.length ? '请选择导入类型' : '无可导入类型'}</option>{row.allowed.map(value => <option key={value} value={value} disabled={row.existing.includes(value)}>{kindName[value]}{row.existing.includes(value) ? '（已导入）' : ''}</option>)}</select>{row.suggested === 'folder' && !kind && <small>先指定类型，再主动勾选；不会自动选择。</small>}</label>
                  {(kind === 'task' || row.suggested === 'task') && <div className="import-parent" data-testid="import-parent">{(!row.existing.includes('task') || row.parentProjectPath) && <span>任务所属项目实际路径：<code>{row.parentProjectPath ?? '未提供'}</code></span>}<strong>{parentMessage(row)}</strong></div>}
                  {!options.length && <p className="import-row-note">{row.existing.length ? '已存在的类型不可重复选择。' : '该目录目前不支持导入，请查看候选说明。'}</p>}
                </div>
              </div>
            })}
          </div>
          <section className="import-selection" data-testid="import-selection" aria-live="polite"><strong>已选 {picks.filter(pick => pick.kind === 'project').length} 个项目、{picks.filter(pick => pick.kind === 'task').length} 个任务</strong>{requiredParents.length > 0 && <div className="import-required-parents"><span><Info size={14} />确认这些任务还会加入 {requiredParents.length} 个所需父项目（未单独勾选）：</span>{requiredParents.map(path => <code key={path}>{path}</code>)}</div>}<span>仅确认后写入；不会自动打开项目、启动工具或发送消息。</span></section>
        </>}
        {result && <div className="import-success" role="status" data-testid="import-result" data-projects-added={result.projectsAdded} data-tasks-added={result.tasksAdded} data-skipped={result.skipped}><CheckCircle2 size={20} /><div><strong>{result.projectsAdded || result.tasksAdded ? '导入完成' : '未新增条目（重复或已跳过）'}</strong><span>新增 {result.projectsAdded} 个项目、{result.tasksAdded} 个任务，跳过 {result.skipped} 项。</span><span>项目与任务保留在原路径；不会自动打开或运行。</span></div></div>}
        {error && <div className="form-error import-error" role="alert" data-testid="import-error">{error}</div>}
        {result && refreshFailed && <button type="button" className="btn sm" data-testid="import-refresh" disabled={busy} onClick={() => void retryRefresh()}><RefreshCw size={13} />{refreshing ? '正在刷新…' : '重试刷新列表'}</button>}
      </div>
      <div className="modal-foot"><button type="button" className="btn" data-testid="import-cancel" disabled={busy} onClick={() => void close()}>{result ? '完成' : '取消'}</button><button type="button" className="btn primary" data-testid="import-confirm" disabled={busy || !picks.length || !!result || needsRescan} onClick={() => void confirm()}>{state === 'confirming' ? '正在导入…' : '确认导入'}</button></div>
    </div>
  </div>
}
