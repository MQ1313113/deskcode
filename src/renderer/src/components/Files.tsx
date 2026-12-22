import { memo, useEffect, useMemo, useState } from 'react'
import { CheckSquare, ChevronDown, Download, Eye, Folder, FolderOpen, MoreHorizontal, Paperclip, Share2, Square } from 'lucide-react'
import type { TItem } from '@shared/timeline'
import type { FileStat, OutputFile } from '@shared/types'
import type { FileAttachment } from '@shared/attachments'
import { KIND_BADGE, PREVIEW_MARK, fileUrl, fmtSize, kindOf, normalize, resolveIn } from '@shared/files'
import { api } from '../api'
import { useStore } from '../store'
import { cx, relTime, shortPath } from '../utils'
import { batchItems, fileItems, revealFile, revealLabel, saveFiles, shareItems } from '../fileActions'
import { ContextMenu, Spinner } from './ui'

// ---------- 从时间线里收集文件 ----------
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHOW_TOOL = 'mcp__deskcode__show_file'
const PUBLISH_TOOL = 'mcp__deskcode__publish_files'

/** 忽略 Claude 自己的内部文件（计划、记忆等） */
const internal = (p: string) => /[\\/]\.claude[\\/]/.test(p)

function toolPaths(items: TItem[], cwd: string, home: string, out: { path: string; rank: number }[]) {
  for (const it of items) {
    if (it.kind !== 'tool') continue
    if (it.children?.length) toolPaths(it.children, cwd, home, out)
    if (it.status === 'running') continue
    const i = it.input ?? {}
    if (it.name === PUBLISH_TOOL && publishedPaths(it)) {
      for (const path of i.paths) out.push({ path: resolveIn(cwd, path, home), rank: 0 })
    } else if (it.name === SHOW_TOOL && typeof i.path === 'string' && it.status === 'done') out.push({ path: resolveIn(cwd, i.path, home), rank: 0 })
    else if (WRITE_TOOLS.has(it.name) && it.status === 'done') {
      const fp = i.file_path ?? i.notebook_path
      if (typeof fp === 'string') out.push({ path: resolveIn(cwd, fp, home), rank: it.name === 'Write' ? 1 : 2 })
    }
  }
}

export interface Segment {
  start: number
  end: number // 本段最后一个条目的下标
  paths: string[]
}

type Tool = Extract<TItem, { kind: 'tool' }>

/** null 与 [] 不同：前者没有成功声明，后者明确清空本轮交付。 */
function publishedPaths(tool: Tool): string[] | null {
  const paths = tool.input?.paths
  return tool.name === PUBLISH_TOOL && tool.status === 'done' && tool.resultData?.isError !== true &&
    Array.isArray(paths) && paths.every((p) => typeof p === 'string' && !!p.trim()) ? paths : null
}

function pathKey(path: string): string {
  const p = normalize(path)
  return /^(?:[A-Za-z]:|\\\\)/.test(p) ? p.toLowerCase() : p
}

function uniquePaths(paths: string[], cwd: string, home: string): string[] {
  const seen = new Set<string>()
  return paths.map((p) => resolveIn(cwd, p, home)).filter((p) => {
    const key = pathKey(p)
    if (!p || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 只把带身份的持久化交付定位到所属段；时间仅用于同段清单版本排序。 */
function deliverySegments(items: TItem[], cwd: string, home: string, outputs: OutputFile[] | undefined, preferOutputs = false): Segment[] {
  const starts: number[] = []
  items.forEach((it, i) => (it.kind === 'user' || it.kind === 'session') && starts.push(i))
  if (!starts.length || starts[0] !== 0) starts.unshift(0)
  const segs: (Segment & { latest: string[] | null; latestId?: string; records: Map<string, { paths: string[]; ts: number; order: number }> })[] = []
  const toolSegments = new Map<string, { segment: number; tool: Tool }>()
  const turnSegments = new Map<string, number>()
  const nestedIds = new Set<string>()
  const rememberNested = (children: TItem[]) => {
    for (const child of children) if (child.kind === 'tool') {
      nestedIds.add(child.id)
      if (child.children) rememberNested(child.children)
    }
  }
  for (let k = 0; k < starts.length; k++) {
    const a = starts[k]
    const b = k + 1 < starts.length ? starts[k + 1] : items.length
    if (b <= a) continue
    const index = segs.length
    const seg = { start: a, end: b - 1, paths: [], latest: null as string[] | null, latestId: undefined as string | undefined, records: new Map<string, { paths: string[]; ts: number; order: number }>() }
    if (items[a].kind === 'user') turnSegments.set(items[a].id, index)
    for (const tool of items.slice(a, b)) if (tool.kind === 'tool') {
      toolSegments.set(tool.id, { segment: index, tool })
      if (tool.children) rememberNested(tool.children)
      const paths = publishedPaths(tool)
      if (paths !== null) { seg.latest = paths; seg.latestId = tool.id }
    }
    segs.push(seg)
  }
  for (const [order, o] of (outputs ?? []).entries()) {
    if (o.src !== 'deliver' || (o.toolUseId && nestedIds.has(o.toolUseId))) continue
    const located = o.toolUseId ? toolSegments.get(o.toolUseId) : undefined
    // 已知失败 / 进行中的工具不能被持久化记录误当作成功发布。
    if (located && publishedPaths(located.tool) === null) continue
    const index = located?.segment ?? (o.turnId ? turnSegments.get(o.turnId) : undefined)
    if (index === undefined) continue
    const records = segs[index].records
    const key = o.toolUseId ? `tool:${o.toolUseId}` : `turn:${o.turnId}:${o.ts}`
    const record = records.get(key) ?? { paths: [], ts: o.ts, order }
    record.paths.push(o.path)
    record.ts = Math.max(record.ts, o.ts)
    record.order = order
    records.set(key, record)
  }
  return segs.map((seg) => {
    const record = seg.latestId ? seg.records.get(`tool:${seg.latestId}`) : [...seg.records.values()].sort((a, b) => b.ts - a.ts || b.order - a.order)[0]
    // 只使用最新成功工具自己的持久化清单，迟到旧清单不能在刷新间隙覆盖新声明。
    const paths = preferOutputs && seg.latest?.length !== 0 ? record?.paths ?? seg.latest : seg.latest ?? record?.paths
    return { start: seg.start, end: seg.end, paths: uniquePaths(paths ?? [], cwd, home) }
  }).filter((seg) => seg.paths.length > 0)
}

/** 以用户消息为界，只返回当前段最后一次成功的明确交付（不递归子代理）。 */
export function segmentFiles(items: TItem[], cwd: string, home: string, outputs: OutputFile[] | undefined): Segment[] {
  return deliverySegments(items, cwd, home, outputs)
}

/** 整个任务涉及的所有文件（右侧「文件」页） */
export function allTaskFiles(items: TItem[], cwd: string, home: string, outputs: OutputFile[] | undefined, onlyOutputs = false): string[] {
  if (onlyOutputs) return uniquePaths(deliverySegments(items, cwd, home, outputs, true).flatMap((seg) => seg.paths), cwd, home)
  const found: { path: string; rank: number }[] = []
  toolPaths(items, cwd, home, found)
  for (const o of outputs ?? []) found.push({ path: o.path, rank: o.src === 'show' ? 0 : 1 })
  return uniquePaths(found.map((f) => f.path).filter((p) => !internal(p)), cwd, home)
}

// ---------- 文件状态 ----------
export function useStats(paths: string[], ver = 0): FileStat[] | null {
  const key = paths.join('\n')
  const [stats, setStats] = useState<FileStat[] | null>(null)
  useEffect(() => {
    let alive = true
    if (!paths.length) {
      setStats([])
      return
    }
    // 主进程单次最多查询 500 项。分批处理，切换任务或筛选时放弃后续查询。
    void (async () => {
      const result: FileStat[] = []
      for (let i = 0; alive && i < paths.length; i += 500) {
        result.push(...await api.files.stat(paths.slice(i, i + 500)))
      }
      if (alive) setStats(result)
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ver])
  return stats
}

export function KindBadge({ st, small }: { st: Pick<FileStat, 'kind'>; small?: boolean }) {
  const b = KIND_BADGE[st.kind]
  const ext = 'ext' in st && typeof st.ext === 'string' ? st.ext.toUpperCase() : ''
  const label = st.kind === 'archive' || st.kind === 'other' ? (ext && ext.length <= 5 ? ext : b.label) : b.label
  return (
    <span className={cx('kbadge', small && 'sm')} style={{ background: b.color }}>
      {label}
    </span>
  )
}

type Menu = { x: number; y: number; items: ReturnType<typeof fileItems> } | null

export function FileChip({ st, taskId, list, cwd }: { st: FileStat; taskId: string; list?: string[]; cwd?: string }) {
  const [menu, setMenu] = useState<Menu>(null)
  const open = useStore((s) => s.openPreview)
  return (
    <>
      <button
        className="fchip"
        data-tip="预览文件，右键可另存或分享"
        onClick={() => open(st.path, { taskId, list })}
        onContextMenu={(e) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, items: fileItems(st.path, { taskId, list }) }))}
      >
        <KindBadge st={st} />
        <span className="fchip-name" title={`${shortPath(st.path, cwd)} · ${fmtSize(st.size)}`}>{st.name}</span>
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  )
}

/** 消息气泡里“我附上的文件”：文件点击预览；文件夹点击在访达 / 资源管理器中显示；已删除的文件置灰 */
export function AttachChips({ files, taskId, cwd }: { files: FileAttachment[]; taskId?: string; cwd?: string }) {
  const shown = useMemo(() => files.filter((f) => !f.inline), [files])
  const stats = useStats(shown.map((f) => f.path))
  if (!shown.length) return null
  const list = (stats ?? []).filter((s) => s.exists && !s.isDir).map((s) => s.path)
  return (
    <div className="bubble-files">
      {shown.map((f, i) => {
        const st = stats?.[i]
        if (st && st.exists && !st.isDir && taskId) return <FileChip key={f.path} st={st} taskId={taskId} list={list} cwd={cwd} />
        const missing = !!st && !st.exists
        const dir = f.isDir || !!st?.isDir
        return (
          <button
            key={f.path}
            className={cx('fchip', missing && 'missing')}
            disabled={missing}
            data-tip={missing ? '文件已被移动或删除，无法打开' : revealLabel()}
            onClick={() => revealFile(f.path, taskId)}
          >
            {dir ? <Folder size={15} className="fchip-dir" /> : <KindBadge st={{ kind: kindOf(f.name) }} />}
            <span className="fchip-name" title={missing ? `${f.path}\n文件已不存在（被移动或删除）` : f.path}>{f.name}</span>
            {missing && <small className="fchip-gone">已不存在</small>}
          </button>
        )
      })}
    </div>
  )
}

export function ImageCard({ st, taskId, list }: { st: FileStat; taskId: string; list?: string[] }) {
  const [dims, setDims] = useState('')
  const [bad, setBad] = useState(false)
  const [menu, setMenu] = useState<Menu>(null)
  const open = useStore((s) => s.openPreview)
  const preview = () => open(st.path, { taskId, list })
  return (
    <div className="fimg" onContextMenu={(e) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, items: fileItems(st.path, { taskId, list }) }))}>
      <button className="fimg-thumb" onClick={preview} data-tip="打开图片预览" aria-label={`预览图片：${st.name}`}>
        {bad ? (
          <span className="fimg-bad">无法显示这张图片</span>
        ) : (
          <img src={fileUrl(st.path, st.mtime)} alt={st.name} loading="lazy" onLoad={(e) => setDims(`${e.currentTarget.naturalWidth}×${e.currentTarget.naturalHeight}`)} onError={() => setBad(true)} />
        )}
      </button>
      <div className="fimg-bar">
        <b className="fimg-name" title={st.path}>{st.name}</b>
        <small>{[dims, fmtSize(st.size)].filter(Boolean).join(' · ')}</small>
        <span className="sp" />
        <button className="btn sm" onClick={preview} data-tip="打开图片预览" aria-label={`预览图片：${st.name}`}><Eye size={13} /><span className="lbl">预览</span></button>
        <button className="btn sm" onClick={() => void saveFiles([st.path], taskId)} data-tip="将图片副本保存到所选位置" aria-label={`另存图片：${st.name}`}><Download size={13} /><span className="lbl">另存为</span></button>
        <button className="icon-btn sm" data-tip="打开图片的复制、分享等操作" aria-label={`更多图片操作：${st.name}`} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4, items: fileItems(st.path, { taskId, list, noPreview: true }) }) }}>
          <MoreHorizontal size={14} />
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </div>
  )
}

/** 每段对话末尾的「交付文件」 */
export const OutputsBlock = memo(function OutputsBlock({ paths, taskId, cwd }: { paths: string[]; taskId: string; cwd: string }) {
  const ver = useStore((s) => s.outputs[taskId]?.length ?? 0)
  const stats = useStats(paths, ver)
  const files = useMemo(() => {
    const scope = new Set(paths.map(pathKey))
    return (stats ?? []).filter((s) => s.exists && !s.isDir && scope.has(pathKey(s.path)))
  }, [stats, paths])
  if (!files.length) return null
  const list = files.map((f) => f.path)
  const imgs = files.filter((f) => f.kind === 'image').slice(0, 4)
  const rest = files.filter((f) => !imgs.includes(f))
  const MAX = 8
  return (
    <div className="outputs">
      <div className="fchips"><span className="fchips-h"><Paperclip size={12} /> 交付文件</span></div>
      {imgs.length > 0 && (
        <div className={cx('fimg-grid', imgs.length > 1 && 'multi')}>
          {imgs.map((f) => (
            <ImageCard key={f.path} st={f} taskId={taskId} list={list} />
          ))}
        </div>
      )}
      {rest.length > 0 && (
        <div className="fchips">
          {rest.slice(0, MAX).map((f) => (
            <FileChip key={f.path} st={f} taskId={taskId} list={list} cwd={cwd} />
          ))}
          {rest.length > MAX && (
            <button className="fchip more" data-tip="在右侧查看其余交付文件" aria-label={`查看其余 ${rest.length - MAX} 个交付文件`} onClick={() => useStore.setState({ preview: null, previewFull: false, rightOpen: true, rightTab: 'files', allFilesTask: null })}>+{rest.length - MAX}</button>
          )}
        </div>
      )}
    </div>
  )
})

// ---------- 右侧「文件」页 ----------
export function FilesTab({ taskId, items, cwd, showAll, onCount }: { taskId: string; items: TItem[]; cwd: string; showAll: boolean; onCount: (n: number) => void }) {
  const home = useStore((s) => s.app.home)
  const outputs = useStore((s) => s.outputs[taskId])
  const open = useStore((s) => s.openPreview)
  const paths = useMemo(() => allTaskFiles(items, cwd, home, outputs, !showAll), [items, cwd, home, outputs, showAll])
  const stats = useStats(paths, outputs?.length ?? 0)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<{ x: number; y: number; items: ReturnType<typeof batchItems> } | null>(null)
  const files = useMemo(() => {
    const ts = new Map<string, number>()
    for (const o of outputs ?? []) ts.set(normalize(o.path), Math.max(ts.get(normalize(o.path)) ?? 0, o.ts))
    const scope = new Set(paths.map(pathKey))
    return (stats ?? []).filter((s) => s.exists && !s.isDir && scope.has(pathKey(s.path))).sort((a, b) => (ts.get(b.path) ?? b.mtime) - (ts.get(a.path) ?? a.mtime))
  }, [stats, outputs, paths])
  useEffect(() => { onCount(files.length) }, [files.length, onCount])
  const list = files.map((f) => f.path)
  const chosen = files.filter((f) => sel.has(f.path)).map((f) => f.path)
  const all = chosen.length === files.length
  const toggle = (p: string) => setSel((s) => { const n = new Set(s); if (n.has(p)) n.delete(p); else n.add(p); return n })
  const pop = (e: React.MouseEvent, items: ReturnType<typeof batchItems>) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4, items }) }
  return (
    <div className="ftab">
      <div className="seg file-scope" role="group" aria-label="文件显示范围">
        <button className={cx(!showAll && 'on')} aria-pressed={!showAll} data-tip="只看每轮明确发布的最终交付清单" onClick={() => useStore.setState({ allFilesTask: null })}>交付文件</button>
        <button className={cx(showAll && 'on')} aria-pressed={showAll} data-tip="包含过程预览、扫描结果、源码与配置等文件" onClick={() => useStore.setState({ allFilesTask: taskId })}>全部文件</button>
      </div>
      {!stats ? <div className="panel-empty"><Spinner size={14} /></div> : !files.length ? (
        <div className="panel-empty">{showAll ? '本任务还没有可查看的文件。' : <>本任务还没有明确发布的交付文件。<br />过程预览、扫描结果和源码不会自动列为交付。<br />要查看这些文件，请切换到「全部文件」。</>}</div>
      ) : <>
        <div className="ftab-bar">
          <button className="btn sm ghost" data-tip={all ? '取消选择所有文件' : '选择所有文件以批量操作'} aria-pressed={all} onClick={() => setSel(all ? new Set() : new Set(list))}>
            {all ? <CheckSquare size={13} /> : <Square size={13} />} {chosen.length ? `已选 ${chosen.length}` : `全选 ${files.length}`}
          </button>
          <span className="sp" />
          {chosen.length > 0 ? (
            <>
              <button className="btn sm" onClick={() => void saveFiles(chosen, taskId)}><Download size={13} /> 另存</button>
              <button className="btn sm" data-tip="批量打包、复制或分享所选文件" onClick={(e) => pop(e, batchItems(chosen, taskId))}>更多 <ChevronDown size={12} /></button>
            </>
          ) : (
            <small className="muted">勾选后可一起另存、打包或分享</small>
          )}
        </div>
        <div className="ftab-list">
          {files.map((f) => (
            <div
              key={f.path}
              className={cx('frow', sel.has(f.path) && 'sel')}
              onClick={() => open(f.path, { taskId, list })}
              onContextMenu={(e) => (e.preventDefault(), setMenu({ x: e.clientX, y: e.clientY, items: fileItems(f.path, { taskId, list }) }))}
            >
              <button className="frow-check" onClick={(e) => (e.stopPropagation(), toggle(f.path))} data-tip={sel.has(f.path) ? '取消选择此文件' : '选择此文件以批量操作'} aria-label={`${sel.has(f.path) ? '取消选择' : '选择'}文件：${f.name}`} aria-pressed={sel.has(f.path)}>
                {sel.has(f.path) ? <CheckSquare size={14} /> : <Square size={14} />}
              </button>
              {f.kind === 'image' ? <img className="frow-thumb" src={fileUrl(f.path, f.mtime)} alt="" loading="lazy" /> : <KindBadge st={f} />}
              <button className="frow-main" style={{ textAlign: 'left' }} data-tip="打开文件预览" aria-label={`预览文件：${f.name}`}>
                <span className="frow-name">{f.name}</span>
                <small title={f.path}>{shortPath(f.path, cwd)} · {fmtSize(f.size)} · {relTime(f.mtime)}</small>
              </button>
              <span className="frow-acts">
                <button className="icon-btn sm" data-tip={revealLabel()} aria-label={`${revealLabel()}：${f.name}`} onClick={(e) => (e.stopPropagation(), revealFile(f.path, taskId))}><FolderOpen size={13} /></button>
                <button className="icon-btn sm" data-tip="选择此文件的分享方式" aria-label={`分享文件：${f.name}`} onClick={(e) => (e.stopPropagation(), pop(e, shareItems([f.path], taskId)))}><Share2 size={13} /></button>
              </span>
            </div>
          ))}
        </div>
        {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      </>}
    </div>
  )
}

/** 工具结果是否为「已在 DeskCode 内预览」的拦截提示 */
export const isIntercepted = (t: { status: string; result?: string }) => t.status === 'error' && !!t.result?.includes(PREVIEW_MARK)
