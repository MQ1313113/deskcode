import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FolderOpen, X } from 'lucide-react'
import type { ClassicDirectoryImportKind as Kind, ClassicDirectoryImportPick, ClassicDirectoryImportPreview, ClassicDirectoryImportResult, ClassicDirectoryImportRow } from '@shared/classicDirectoryImport'
import { api, errMsg } from '../api'
import { Spinner } from './ui'
import './classicDirectoryImport.css'

/** Classic-only, user initiated. Neither opening this dialog nor importing opens a task. */
export function ClassicDirectoryImport({ onClose, onImported }: { onClose: () => void; onImported: () => Promise<void> }) {
  const [preview, setPreview] = useState<ClassicDirectoryImportPreview | null>(null)
  const [choices, setChoices] = useState<Record<string, Kind | ''>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<'pick' | 'confirm' | 'cancel' | 'refresh' | null>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('先选择目录，再预览并逐项勾选；默认不选中任何目录。')
  const [result, setResult] = useState<ClassicDirectoryImportResult | null>(null)
  const [stale, setStale] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const pickButton = useRef<HTMLButtonElement>(null)
  const token = useRef<string | null>(null)
  const lock = useRef(false)
  const alive = useRef(true)
  const closeRef = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    alive.current = true
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // Portal keeps the old layout untouched; inert prevents interaction behind this dialog.
    const siblings = Array.from(document.body.children).filter(el => el !== box.current?.parentElement && el instanceof HTMLElement) as HTMLElement[]
    const previous = siblings.map(el => el.inert)
    siblings.forEach(el => { el.inert = true })
    pickButton.current?.focus()
    return () => {
      alive.current = false
      siblings.forEach((el, i) => { el.inert = previous[i] })
      if (token.current) void api.classicDirectoryImport?.cancel(token.current).catch(() => {})
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!lock.current) closeRef.current() }
      if (event.key !== 'Tab') return
      const nodes = Array.from(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)') ?? [])
      const first = nodes[0], last = nodes.at(-1)
      if (!first) { event.preventDefault(); box.current?.focus(); return }
      if (!box.current?.contains(document.activeElement)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus() }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', key, true)
    return () => document.removeEventListener('keydown', key, true)
  }, [])

  const kindOf = (row: ClassicDirectoryImportRow): Kind | '' => choices[row.id] ?? (row.suggested === 'folder' ? '' : row.suggested)
  const canSelect = (row: ClassicDirectoryImportRow, kind = kindOf(row)) => !!kind && !row.existing.length && row.allowed.includes(kind) && (kind !== 'task' || !!preview?.rows.some(parent => parent.path === row.parentProjectPath && parent.allowed.includes('project')))
  const picks: ClassicDirectoryImportPick[] = (preview?.rows ?? []).flatMap(row => selected.has(row.id) && canSelect(row) ? [{ id: row.id, kind: kindOf(row) as Kind }] : [])
  const parentPaths = [...new Set((preview?.rows ?? []).filter(row => selected.has(row.id) && canSelect(row) && kindOf(row) === 'task').map(row => row.parentProjectPath!))]
  const autoParents = parentPaths.filter(path => !preview?.rows.some(row => row.path === path && (row.existing.includes('project') || selected.has(row.id) && kindOf(row) === 'project')))

  async function release() {
    if (!token.current) return
    await api.classicDirectoryImport.cancel(token.current)
    token.current = null
  }
  async function choose() {
    if (lock.current) return
    lock.current = true; setBusy('pick'); setError('')
    try {
      if (!api.classicDirectoryImport?.pick || !api.classicDirectoryImport.confirm || !api.classicDirectoryImport.cancel) throw new Error('当前版本尚未连接目录导入接口，未导入任何内容。')
      await release()
      setPreview(null); setSelected(new Set()); setChoices({}); setResult(null); setStale(false); setRefreshFailed(false)
      const value = await api.classicDirectoryImport.pick()
      if (!alive.current) { if (value) await api.classicDirectoryImport.cancel(value.token); return }
      token.current = value?.token ?? null
      setPreview(value)
      setStatus(value ? `已找到 ${value.rows.length} 个候选。只导入勾选项；普通文件夹需先指定类型。` : '已取消目录选择，未导入任何内容。')
    } catch (failure) { if (alive.current) setError(errMsg(failure)) }
    finally { lock.current = false; if (alive.current) { setBusy(null); requestAnimationFrame(() => { if (!box.current?.contains(document.activeElement)) pickButton.current?.focus() }) } }
  }
  async function close() {
    if (lock.current) return
    lock.current = true; setBusy('cancel'); setError('')
    try { await release(); onClose() }
    catch (failure) { if (alive.current) setError(`取消预览未完成：${errMsg(failure)}。未执行导入，可重试取消。`) }
    finally { lock.current = false; if (alive.current) setBusy(null) }
  }
  closeRef.current = () => { void close() }
  async function refresh() {
    try { await onImported(); if (alive.current) setRefreshFailed(false) }
    catch (failure) { if (alive.current) { setRefreshFailed(true); setError(`导入已保存，但列表刷新失败：${errMsg(failure)}。请重试刷新，不要重复导入。`) } }
  }
  async function confirm() {
    if (lock.current || !preview || !picks.length || stale || result) return
    lock.current = true; setBusy('confirm'); setError('')
    try {
      const saved = await api.classicDirectoryImport.confirm(preview.token, picks)
      // Release only this capability; do not cancel a newer picker/window instance.
      await release().catch(() => {})
      if (!alive.current) return
      setResult(saved); setSelected(new Set()); setStatus('导入完成。未打开项目，未启动任务或发送消息。')
      await refresh()
    } catch (failure) { if (alive.current) { setStale(true); setError(`确认未完成：${errMsg(failure)}。请重新选择目录预览；不会自动重试。`) } }
    finally { lock.current = false; if (alive.current) setBusy(null) }
  }
  async function retryRefresh() {
    if (lock.current) return
    lock.current = true; setBusy('refresh'); setError('')
    try { await refresh() } finally { lock.current = false; if (alive.current) setBusy(null) }
  }

  return createPortal(<div className="modal-mask classic-import-mask" onMouseDown={event => { if (event.target === event.currentTarget) void close() }}>
    <div className="modal classic-directory-import" ref={box} role="dialog" aria-modal="true" aria-labelledby="classic-import-title" aria-describedby="classic-import-description" tabIndex={-1}>
      <div className="modal-head"><div className="modal-title" id="classic-import-title">从已有目录导入</div><button className="icon-btn" aria-label="关闭目录导入" disabled={!!busy} onClick={() => void close()}><X size={16} /></button></div>
      <div className="modal-body">
        <p id="classic-import-description" className="muted">只加入项目与任务目录，不读取旧聊天、终端历史或旧工具配置，不移动或修改源文件。导入任务是全新对话，使用新的任务记忆。</p>
        <button ref={pickButton} type="button" className="btn" disabled={!!busy} onClick={() => void choose()}>{busy === 'pick' ? <Spinner /> : <FolderOpen size={14} />}{preview || result ? '重新选择目录…' : '选择本机目录…'}</button>
        <p className="classic-import-status" role="status" aria-live="polite">{busy === 'pick' ? '正在选择并有限扫描目录，尚未导入…' : busy === 'confirm' ? '正在保存，请勿重复确认…' : status}</p>
        {preview && !result && <>
          <div className="classic-import-scope"><code>{preview.root}</code><span>最多两层、256 个候选、4096 项；跳过 {preview.skipped} 项。不跟随链接。{preview.truncated && <strong>已达扫描上限，仅展示部分结果；可选择更具体的目录。</strong>}</span></div>
          <div className="classic-import-rows" aria-label="候选目录">
            {preview.rows.map(row => <div className="classic-import-row" key={row.id}>
              <label><input type="checkbox" aria-label={`导入 ${row.name}`} checked={selected.has(row.id) && canSelect(row)} disabled={!!busy || stale || !canSelect(row)} onChange={event => { const checked = event.target.checked; setSelected(old => { const next = new Set(old); checked ? next.add(row.id) : next.delete(row.id); return next }) }} /><b>{row.name}</b>{!!row.existing.length && <small>已有{row.existing.map(kind => kind === 'project' ? '项目' : '任务').join(' / ')}，保留原记录</small>}</label>
              <code>{row.path}</code><span className="muted">{row.reason}</span>
              {!row.existing.length && <label className="classic-import-kind">导入为 <select aria-label={`${row.name} 的导入类型`} value={kindOf(row)} disabled={!!busy || stale} onChange={event => { setChoices(old => ({ ...old, [row.id]: event.target.value as Kind | '' })); setSelected(old => { const next = new Set(old); next.delete(row.id); return next }) }}><option value="">请手动指定类型</option>{row.allowed.map(kind => <option value={kind} key={kind}>{kind === 'project' ? '项目' : '任务'}</option>)}</select></label>}
              {(kindOf(row) === 'task' || row.suggested === 'task') && <div className="classic-import-parent">所属项目：<code>{row.parentProjectPath || '无可用父项目；请重新选择父目录'}</code></div>}
            </div>)}
          </div>
          {!preview.rows.some(row => !row.existing.length) && <p>本次目录均已有记录，不需要重复导入。</p>}
          <p className="classic-import-summary">已选 {picks.filter(p => p.kind === 'project').length} 个项目、{picks.filter(p => p.kind === 'task').length} 个任务。{autoParents.length > 0 && <>确认时还会加入以下 {autoParents.length} 个所需父项目：{autoParents.map(path => <code key={path}>{path}</code>)}</>}</p>
        </>}
        {result && <div className="classic-import-result" role="status">新增 {result.projectsAdded} 个项目、{result.tasksAdded} 个任务，跳过 {result.skipped} 项。原路径与文件不变；首次发消息才启动新对话，不续接旧会话。</div>}
        {error && <p className="classic-import-error" role="alert">{error}</p>}
        {refreshFailed && <button className="btn" disabled={!!busy} onClick={() => void retryRefresh()}>重试刷新列表</button>}
      </div>
      <div className="modal-foot"><button className="btn" disabled={!!busy} onClick={() => void close()}>{result ? '完成' : '取消'}</button><button className="btn primary solid" disabled={!!busy || !picks.length || stale || !!result} onClick={() => void confirm()}>{busy === 'confirm' ? '正在导入…' : '确认导入'}</button></div>
    </div>
  </div>, document.body)
}
