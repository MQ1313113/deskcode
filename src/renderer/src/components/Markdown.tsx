import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { diffLines } from 'diff'
import { Check, Copy } from 'lucide-react'
import { fileUrl, resolveIn } from '@shared/files'
import { api } from '../api'
import { copyText } from '../utils'

/** Markdown 所在的目录（解析相对路径的图片 / 链接）与点击本地文件时的处理 */
export const MdCtx = createContext<{ base?: string; home?: string; openFile?: (path: string) => void }>({})
// 最近两轮可立即格式化；其余重内容只在接近视口时处理，不丢弃原文。
export const RenderBudget = createContext(true)
const FORMAT_LIMIT = 32000
const HIGHLIGHT_LIMIT = 12000

export function useNearViewport(eager = false) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(eager)
  useEffect(() => {
    if (near || eager) return
    const element = ref.current
    if (!element) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setNear(true); observer.disconnect() }
    }, { root: element.closest('.scroller'), rootMargin: '200px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [near, eager])
  return { ref, near: eager || near }
}

const isRemote = (u: string) => /^(https?:|mailto:|data:|blob:|dcfile:|#)/i.test(u)
const localOf = (u: string, base?: string, home?: string) => {
  if (!base || !u || isRemote(u)) return ''
  let s = u.startsWith('file:') ? u : u.split('#')[0].split('?')[0]
  try { s = decodeURIComponent(s) } catch { /* ignore */ }
  return resolveIn(base, s, home)
}

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && 'props' in node) return textOf((node as any).props?.children)
  return ''
}

function Pre({ children }: { children?: ReactNode }) {
  const [ok, setOk] = useState(false)
  const code = textOf(children).replace(/\n$/, '')
  const lang = /language-([\w-]+)/.exec(String((children as any)?.props?.className ?? ''))?.[1]
  return <div className="codeblock">
    <div className="codeblock-bar"><span>{lang ?? 'text'}</span><button className="icon-btn sm" data-tip={ok ? '代码已复制' : '复制此代码块'} aria-label={ok ? '代码已复制' : '复制此代码块'} onClick={() => {
      copyText(code); setOk(true); setTimeout(() => setOk(false), 1200)
    }}>{ok ? <Check size={13} /> : <Copy size={13} />}</button></div>
    <pre>{children}</pre>
  </div>
}

export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const ctx = useContext(MdCtx)
  const eager = useContext(RenderBudget)
  const { ref, near } = useNearViewport(eager || (text.length < 2000 && !text.includes('```')))
  const [format, setFormat] = useState(false)
  const large = text.length > FORMAT_LIMIT
  const raw = (!near || large) && !format
  return <div className="md" ref={ref} data-render-mode={raw ? 'raw' : 'formatted'}>
    {raw ? <>
      {large && <div className="render-budget-note">长回复已完整显示原文，未集中执行格式化或语法高亮。<button className="btn small" onClick={() => setFormat(true)}>按需格式化</button></div>}
      <pre className="md-raw">{text}</pre>
    </> : <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={streaming || text.length > HIGHLIGHT_LIMIT ? [] : [[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
      urlTransform={(u) => (/^file:/i.test(u) ? u : defaultUrlTransform(u))}
      components={{
        pre: Pre as any,
        a: ({ href, children }) => <a href={href} title={href && !isRemote(href) && ctx.openFile ? undefined : href} data-tip={href && localOf(href, ctx.base, ctx.home) && ctx.openFile ? '在 DeskCode 中预览此文件' : undefined} onClick={(e) => {
          e.preventDefault()
          if (href && /^https?:\/\//.test(href)) void api.app.openExternal(href)
          else if (href && ctx.openFile) { const p = localOf(href, ctx.base, ctx.home); if (p) ctx.openFile(p) }
        }}>{children}</a>,
        img: ({ src, alt }) => {
          const s = typeof src === 'string' ? src : '', p = localOf(s, ctx.base, ctx.home)
          const click = p && ctx.openFile ? () => ctx.openFile!(p) : undefined
          return <img src={p ? fileUrl(p) : s} alt={alt ?? ''} className={click ? 'md-img local' : 'md-img'} data-tip={click ? '打开本地图片预览' : undefined} role={click ? 'button' : undefined} tabIndex={click ? 0 : undefined} aria-label={click ? `预览图片${alt ? '：' + alt : ''}` : undefined} onClick={click} onKeyDown={click ? (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); click() }
          } : undefined} />
        },
        table: ({ children }) => <div className="md-table"><table>{children}</table></div>
      }}
    >{text}</ReactMarkdown>}
  </div>
})

// Diff 缓存同时限定条数和源字符数；长输入不作为缓存 key 保留。
type Parts = NonNullable<ReturnType<typeof diffLines>>
const diffCache = new Map<string, Parts>()
let diffCacheChars = 0
function boundedDiff(oldText: string, newText: string): Parts | undefined {
  if (oldText.length + newText.length > FORMAT_LIMIT) return undefined
  const key = JSON.stringify([oldText, newText])
  const cached = diffCache.get(key)
  if (cached) { diffCache.delete(key); diffCache.set(key, cached); return cached }
  const parts = diffLines(oldText, newText, { timeout: 8, maxEditLength: 1500 })
  if (parts) {
    diffCache.set(key, parts); diffCacheChars += key.length
    while (diffCache.size > 64 || diffCacheChars > 512000) {
      const first = diffCache.keys().next().value!
      diffCacheChars -= first.length; diffCache.delete(first)
    }
  }
  return parts
}
const lineCount = (text: string) => {
  if (!text) return 0
  let n = text.endsWith('\n') ? 0 : 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++
  return n
}
export function diffStat(oldText: string, newText: string) {
  if (!oldText) return { add: lineCount(newText), del: 0 }
  if (!newText) return { add: 0, del: lineCount(oldText) }
  const parts = boundedDiff(oldText, newText)
  if (!parts) return { add: 0, del: 0, deferred: true }
  let add = 0, del = 0
  for (const p of parts) {
    const n = p.count ?? lineCount(p.value)
    if (p.added) add += n
    else if (p.removed) del += n
  }
  return { add, del }
}

export const DiffView = memo(function DiffView({ oldText, newText, limit = 80 }: { oldText: string; newText: string; limit?: number }) {
  const [all, setAll] = useState(false)
  const [requested, setRequested] = useState(false)
  const { ref, near } = useNearViewport(useContext(RenderBudget))
  const large = oldText.length + newText.length > FORMAT_LIMIT
  const parts = useMemo(() => {
    if (!near) return undefined
    if (large) return requested ? diffLines(oldText, newText, { timeout: 20, maxEditLength: 1500 }) : undefined
    return boundedDiff(oldText, newText)
  }, [oldText, newText, near, large, requested])
  // 未触发/超预算时提供两份完整原文，不以截断内容冒充完整 diff。
  if (!parts) return <div className="diff diff-deferred" ref={ref} data-render-mode="raw">
    <div className="render-budget-note">{requested ? '差异计算超过预算，仍可查看完整修改前后内容。' : '差异按需计算；修改前后完整原文均保留。'}{large && !requested && <button className="btn small" onClick={() => setRequested(true)}>计算差异</button>}</div>
    <details><summary>修改前完整原文（{oldText.length} 字符）</summary><pre className="md-raw">{oldText}</pre></details>
    <details><summary>修改后完整原文（{newText.length} 字符）</summary><pre className="md-raw">{newText}</pre></details>
  </div>
  const rows: { t: ' ' | '+' | '-'; s: string }[] = []
  for (const p of parts) for (const s of p.value.replace(/\n$/, '').split('\n')) rows.push({ t: p.added ? '+' : p.removed ? '-' : ' ', s })
  const view: ({ t: ' ' | '+' | '-'; s: string } | { fold: number })[] = []
  let i = 0
  while (i < rows.length) {
    if (rows[i].t === ' ') {
      let j = i
      while (j < rows.length && rows[j].t === ' ') j++
      const len = j - i
      if (len > 8 && !all) {
        const head = i === 0 ? 0 : 3, tail = j === rows.length ? 0 : 3
        for (let k = 0; k < head; k++) view.push(rows[i + k])
        view.push({ fold: len - head - tail })
        for (let k = len - tail; k < len; k++) view.push(rows[i + k])
      } else for (let k = i; k < j; k++) view.push(rows[k])
      i = j
    } else view.push(rows[i++])
  }
  // 即使用户展开也分批挂载，避免单次建立几万行 DOM。
  const shown = view.slice(0, all ? Math.max(limit, 1000) : limit)
  return <div className="diff" ref={ref} data-render-mode="diff">
    {shown.map((r, idx) => 'fold' in r ? <div className="diff-row fold" key={idx}><span className="diff-sign">⋯</span><span className="diff-text">{r.fold} 行未改动</span></div> : <div className={`diff-row ${r.t === '+' ? 'add' : r.t === '-' ? 'del' : ''}`} key={idx}><span className="diff-sign">{r.t === ' ' ? '' : r.t}</span><span className="diff-text">{r.s || ' '}</span></div>)}
    {!all && view.length > limit && <button className="diff-more" onClick={() => setAll(true)}>展开其余 {view.length - limit} 行</button>}
    {all && view.length > shown.length && <details><summary>其余内容以完整原文查看（避免大量行节点阻塞）</summary><pre className="md-raw">{oldText}</pre><pre className="md-raw">{newText}</pre></details>}
  </div>
})
