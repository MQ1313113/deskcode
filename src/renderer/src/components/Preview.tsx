import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, Copy, Download, FolderOpen, Maximize2, Minimize2, RotateCw, Share2, SquareArrowOutUpRight, X } from 'lucide-react'
import type { TItem } from '@shared/timeline'
import type { FileStat, PreviewData, SheetData } from '@shared/types'
import { dirNameOf, fileUrl, fmtSize, langOf, normalize } from '@shared/files'
import { api } from '../api'
import { useStore } from '../store'
import { cx, homeShort } from '../utils'
import { copyFiles, openDefault, revealFile, revealLabel, saveFiles, shareItems } from '../fileActions'
import { allTaskFiles, KindBadge } from './Files'
import { Markdown, MdCtx } from './Markdown'
import { ContextMenu, Segmented, Spinner } from './ui'

const W_KEY = 'dc.previewW'
const within = (p: string, root: string) => {
  const a = normalize(p).replace(/\\/g, '/')
  const r = normalize(root).replace(/\\/g, '/').replace(/\/+$/, '')
  return !!r && a.startsWith(r + '/')
}

export function PreviewPane({ taskId, cwd, items }: { taskId: string; cwd: string; items: TItem[] }) {
  const p = useStore((s) => s.preview)
  const full = useStore((s) => s.previewFull)
  const home = useStore((s) => s.app.home)
  const outputs = useStore((s) => s.outputs[taskId])
  const close = useStore((s) => s.closePreview)
  const [st, setSt] = useState<FileStat | null>(null)
  const [rev, setRev] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [w, setW] = useState(() => Number(localStorage.getItem(W_KEY)) || 640)

  const list = useMemo(() => {
    const base = p?.list?.length ? p.list : allTaskFiles(items, cwd, home, outputs)
    const l = base.map(normalize)
    if (p && !l.includes(normalize(p.path))) l.unshift(normalize(p.path))
    return l
  }, [p, items, cwd, home, outputs])

  useEffect(() => {
    if (!p) return
    let alive = true
    void api.files.stat([p.path]).then((r) => alive && setSt(r[0]))
    return () => {
      alive = false
    }
  }, [p?.path, rev])

  const idx = p ? list.indexOf(normalize(p.path)) : -1
  const go = (d: number) => {
    const n = list[idx + d]
    if (p && n) useStore.setState({ preview: { ...p, path: n, title: undefined } })
  }

  // 全屏时：Esc 退出全屏，← → 切换文件
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (e.key === 'Escape' && useStore.getState().previewFull) useStore.setState({ previewFull: false })
      else if (useStore.getState().previewFull && e.key === 'ArrowLeft') go(-1)
      else if (useStore.getState().previewFull && e.key === 'ArrowRight') go(1)
    }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  })

  if (!p) return null
  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    const max = () => Math.max(380, window.innerWidth - 520)
    const move = (ev: MouseEvent) => setW(Math.max(380, Math.min(max(), window.innerWidth - ev.clientX)))
    const up = (ev: MouseEvent) => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.body.classList.remove('dragging')
      const nw = Math.max(380, Math.min(max(), window.innerWidth - ev.clientX))
      localStorage.setItem(W_KEY, String(nw))
    }
    document.body.classList.add('dragging')
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }
  const back = () => {
    close()
    useStore.setState({ rightOpen: true, rightTab: 'files' })
  }
  const name = st?.name ?? p.path.split(/[\\/]/).pop()
  const dir = dirNameOf(p.path)
  return (
    <aside className={cx('preview', full && 'full')} style={full ? undefined : { width: w }}>
      {!full && <div className="pv-resizer" onMouseDown={startDrag} />}
      <div className="pv-head drag">
        <button className="btn sm ghost" onClick={back} data-tip="关闭预览并返回任务文件列表"><ChevronLeft size={14} /> 文件</button>
        {st && <KindBadge st={st} />}
        <div className="pv-title">
          <b title={p.path}>{p.title || name}</b>
          <small title={p.path}>{[st?.exists ? fmtSize(st.size) : '', homeShort(dir, home)].filter(Boolean).join(' · ')}</small>
        </div>
        <span className="sp" />
        <button className="icon-btn" data-tip="重新读取文件并刷新预览" aria-label="刷新文件预览" onClick={() => setRev((r) => r + 1)}><RotateCw size={15} /></button>
        <button className="icon-btn" data-tip={full ? '退出全屏预览（Esc）' : '全屏预览文件'} aria-label={full ? '退出全屏预览' : '全屏预览文件'} onClick={() => useStore.setState({ previewFull: !full })}>
          {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        <button className="icon-btn" data-tip="关闭文件预览" aria-label="关闭文件预览" onClick={close}><X size={16} /></button>
      </div>
      <div className="pv-tools">
        <button className="btn sm" onClick={() => void openDefault(p.path, taskId)}><SquareArrowOutUpRight size={13} /> 用默认应用打开</button>
        <button className="btn sm" onClick={() => revealFile(p.path, taskId)}><FolderOpen size={13} /> {revealLabel()}</button>
        <button className="btn sm" onClick={() => void saveFiles([p.path], taskId)}><Download size={13} /> 另存为…</button>
        <button className="btn sm" data-tip="复制文件本身，系统不支持时复制路径" onClick={() => void copyFiles([p.path], taskId)}><Copy size={13} /> 复制文件</button>
        <button className="btn sm primary" data-tip="选择当前文件的分享方式" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4 }) }}>
          <Share2 size={13} /> 分享 <ChevronDown size={12} />
        </button>
      </div>
      <div className="pv-body">{st ? <Viewer key={`${p.path}#${rev}`} st={st} cwd={cwd} rev={rev} /> : <div className="pv-center"><Spinner size={18} /></div>}</div>
      {list.length > 1 && (
        <div className="pv-foot">
          <button className="btn sm ghost" disabled={idx <= 0} onClick={() => go(-1)}><ChevronLeft size={14} /> 上一个</button>
          <span className="pv-pos">{idx + 1} / {list.length}</span>
          <button className="btn sm ghost" disabled={idx < 0 || idx >= list.length - 1} onClick={() => go(1)}>下一个 <ChevronRight size={14} /></button>
        </div>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={shareItems([p.path], taskId)} onClose={() => setMenu(null)} />}
    </aside>
  )
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="pv-center"><div className="pv-empty">{children}</div></div>
}

function Viewer({ st, cwd, rev }: { st: FileStat; cwd: string; rev: number }) {
  if (!st.exists) return <Empty>文件不存在，可能已被移动或删除</Empty>
  if (st.isDir) return <Empty>这是一个文件夹，可点上方「{revealLabel()}」查看</Empty>
  const url = fileUrl(st.path, st.mtime + rev)
  switch (st.kind) {
    case 'image':
      return <ImageView url={url} name={st.name} />
    case 'pdf':
      return <iframe className="pv-frame" src={url} title={st.name} />
    case 'html':
      return <HtmlView st={st} cwd={cwd} rev={rev} />
    case 'audio':
      return (
        <div className="pv-center">
          <div className="pv-audio">
            <KindBadge st={st} />
            <b>{st.name}</b>
            <audio controls src={url} />
          </div>
        </div>
      )
    case 'video':
      return (
        <div className="pv-center dark">
          <video className="pv-video" controls src={url} />
        </div>
      )
    default:
      return <DataView st={st} />
  }
}

function ImageView({ url, name }: { url: string; name: string }) {
  const [fit, setFit] = useState(true)
  const [dims, setDims] = useState('')
  const [bad, setBad] = useState(false)
  if (bad) return <Empty>无法显示这张图片</Empty>
  return (
    <div className={cx('pv-img', fit ? 'fit' : 'actual')} role="button" tabIndex={0} aria-label={fit ? '查看图片原始大小' : '让图片适应窗口'} data-tip={fit ? '查看图片原始大小' : '让图片适应窗口'} onClick={() => setFit((f) => !f)} onKeyDown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        setFit((f) => !f)
      }
    }}>
      <img src={url} alt={name} onLoad={(e) => setDims(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)} onError={() => setBad(true)} />
      {dims && <span className="pv-dims">{dims} · {fit ? '适应窗口' : '原始大小'}</span>}
    </div>
  )
}

function HtmlView({ st, cwd, rev }: { st: FileStat; cwd: string; rev: number }) {
  const [src, setSrc] = useState('')
  const [error, setError] = useState('')
  const [mode, setMode] = useState<'page' | 'code'>('page')
  const inProject = within(st.path, cwd)
  useEffect(() => {
    let alive = true
    setSrc('')
    setError('')
    void api.files.htmlUrl(st.path, inProject ? cwd : undefined).then((url) => {
      if (alive) setSrc(url)
    }).catch(() => {
      if (alive) setError('无法进行静态预览：文件必须位于预览根目录内，且不能通过符号链接越界。')
    })
    return () => { alive = false }
  }, [st.path, cwd, inProject])
  return (
    <div className="pv-html">
      <div className="pv-subbar">
        <Segmented value={mode} onChange={setMode} options={[{ value: 'page', label: '静态预览' }, { value: 'code', label: '源码' }]} />
        <small>静态预览：禁用脚本、外网与页面交互，仅加载{inProject ? '项目目录' : '同一文件夹'}内的资源。运行交互页请使用「服务」中的本地服务，并由你点击打开。</small>
      </div>
      {mode === 'page' ? (
        error ? <Empty>{error}</Empty> : src ? <iframe className="pv-frame white" src={`${src}?v=${rev}`} title={st.name} sandbox="" referrerPolicy="no-referrer" /> : <div className="pv-center"><Spinner size={18} /></div>
      ) : (
        <DataView st={{ ...st, kind: 'code' }} />
      )}
    </div>
  )
}

const fenceFor = (s: string) => {
  let n = 3
  for (const m of s.matchAll(/`{3,}/g)) n = Math.max(n, m[0].length + 1)
  return '`'.repeat(n)
}

function DataView({ st }: { st: FileStat }) {
  const [d, setD] = useState<PreviewData | null>(null)
  useEffect(() => {
    let alive = true
    setD(null)
    void api.files.preview(st.path).then((r) => alive && setD(r))
    return () => {
      alive = false
    }
  }, [st.path, st.mtime])
  if (!d) return <div className="pv-center"><Spinner size={18} /></div>
  switch (d.type) {
    case 'text':
      return <TextView st={st} d={d} />
    case 'sheet':
      return <SheetView sheets={d.sheets} />
    case 'word':
      return (
        <div className="pv-scroll paper-bg">
          <div className="pv-paper word" dangerouslySetInnerHTML={{ __html: d.html || '<p>（空文档）</p>' }} />
        </div>
      )
    case 'slides':
      return <SlidesView d={d} />
    case 'thumb':
      return <Fallback st={st} thumb={d.thumb} />
    case 'error':
      return <Fallback st={st} error={d.error} />
  }
}

function TextView({ st, d }: { st: FileStat; d: Extract<PreviewData, { type: 'text' }> }) {
  const home = useStore((s) => s.app.home)
  const open = useStore((s) => s.openPreview)
  const notes = [d.encoding && !/^utf/i.test(d.encoding) ? `按 ${/gb/i.test(d.encoding) ? 'GBK' : d.encoding} 编码显示` : '', d.truncated ? `文件较大（${fmtSize(d.size)}），仅显示开头部分` : ''].filter(Boolean)
  const note = notes.length ? <div className="pv-note">{notes.join(' · ')}</div> : null
  if (st.kind === 'markdown') {
    return (
      <div className="pv-scroll">
        {note}
        <div className="pv-doc">
          <MdCtx.Provider value={{ base: dirNameOf(st.path), home, openFile: (path) => open(path) }}>
            <Markdown text={d.text} />
          </MdCtx.Provider>
        </div>
      </div>
    )
  }
  const lang = langOf(st.path)
  const small = d.text.length <= 200_000
  return (
    <div className="pv-scroll code">
      {note}
      {small && lang ? (
        <div className="pv-code">
          <Markdown text={`${fenceFor(d.text)}${lang}\n${d.text}\n${fenceFor(d.text)}`} />
        </div>
      ) : (
        <pre className="pv-pre">{d.text}</pre>
      )}
    </div>
  )
}

const colName = (i: number) => {
  let s = ''
  let n = i + 1
  while (n > 0) {
    const m = (n - 1) % 26
    s = String.fromCharCode(65 + m) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function SheetView({ sheets }: { sheets: SheetData[] }) {
  const [i, setI] = useState(0)
  const sh = sheets[i]
  if (!sh) return <Empty>表格是空的</Empty>
  const ncol = Math.max(1, ...sh.rows.map((r) => r.length))
  const cols = Array.from({ length: ncol }, (_, k) => k)
  return (
    <div className="pv-sheet">
      {sheets.length > 1 && (
        <div className="sheet-tabs">
          {sheets.map((s, k) => (
            <button key={k} className={cx(k === i && 'on')} onClick={() => setI(k)}>{s.name}</button>
          ))}
        </div>
      )}
      <div className="sheet-wrap">
        <table className="sheet">
          <thead>
            <tr>
              <th className="corner" />
              {cols.map((c) => <th key={c}>{colName(c)}</th>)}
            </tr>
          </thead>
          <tbody>
            {sh.rows.map((r, ri) => (
              <tr key={ri}>
                <th>{ri + 1}</th>
                {cols.map((c) => <td key={c} title={r[c] && r[c].length > 40 ? r[c] : undefined}>{r[c] ?? ''}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pv-note bottom">
        {sh.totalRows} 行 × {sh.totalCols} 列{sh.truncated ? ' · 只显示前 1000 行、60 列，完整内容请用默认应用打开' : ''}
      </div>
    </div>
  )
}

function SlidesView({ d }: { d: Extract<PreviewData, { type: 'slides' }> }) {
  return (
    <div className="pv-scroll">
      {d.thumb && <img className="pv-slide-thumb" src={d.thumb} alt="" />}
      {!d.thumb && <div className="pv-note">没有拿到页面缩略图，以下是每页的文字内容；查看排版请用默认应用打开</div>}
      <div className="slides">
        {d.slides.map((s) => (
          <div className="slide" key={s.n}>
            <span className="slide-n">{s.n}</span>
            <div className="slide-t">
              {s.texts.length ? s.texts.map((t, k) => (k === 0 ? <b key={k}>{t}</b> : <p key={k}>{t}</p>)) : <i className="muted">（这一页没有文字）</i>}
            </div>
          </div>
        ))}
        {!d.slides.length && <div className="panel-empty">没有读到幻灯片内容</div>}
      </div>
    </div>
  )
}

function Fallback({ st, thumb, error }: { st: FileStat; thumb?: string; error?: string }) {
  const taskId = useStore((s) => s.preview?.taskId)
  const ref = useRef<HTMLDivElement>(null)
  return (
    <div className="pv-center" ref={ref}>
      <div className="pv-empty">
        {thumb ? <img className="pv-fallback-thumb" src={thumb} alt="" /> : <KindBadge st={st} />}
        <b>{st.name}</b>
        <span>{error ? `无法预览：${error}` : '这种文件暂不支持在应用内预览'}</span>
        <div className="row gap">
          <button className="btn primary" onClick={() => void openDefault(st.path, taskId)}><SquareArrowOutUpRight size={13} /> 用默认应用打开</button>
          <button className="btn" onClick={() => revealFile(st.path, taskId)}><FolderOpen size={13} /> {revealLabel()}</button>
        </div>
      </div>
    </div>
  )
}
