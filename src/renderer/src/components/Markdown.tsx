import { createContext, memo, useContext, useState, type ReactNode } from 'react'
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

const isRemote = (u: string) => /^(https?:|mailto:|data:|blob:|dcfile:|#)/i.test(u)
const localOf = (u: string, base?: string, home?: string) => {
  if (!base || !u || isRemote(u)) return ''
  let s = u.startsWith('file:') ? u : u.split('#')[0].split('?')[0]
  try {
    s = decodeURIComponent(s)
  } catch {
    /* ignore */
  }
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
  return (
    <div className="codeblock">
      <div className="codeblock-bar">
        <span>{lang ?? 'text'}</span>
        <button
          className="icon-btn sm"
          data-tip={ok ? '代码已复制' : '复制此代码块'}
          aria-label={ok ? '代码已复制' : '复制此代码块'}
          onClick={() => {
            copyText(code)
            setOk(true)
            setTimeout(() => setOk(false), 1200)
          }}
        >
          {ok ? <Check size={13} /> : <Copy size={13} />}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const ctx = useContext(MdCtx)
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={streaming ? [] : [[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        urlTransform={(u) => (/^file:/i.test(u) ? u : defaultUrlTransform(u))}
        components={{
          pre: Pre as any,
          a: ({ href, children }) => (
            <a
              href={href}
              title={href && !isRemote(href) && ctx.openFile ? undefined : href}
              data-tip={href && localOf(href, ctx.base, ctx.home) && ctx.openFile ? '在 DeskCode 中预览此文件' : undefined}
              onClick={(e) => {
                e.preventDefault()
                if (href && /^https?:\/\//.test(href)) void api.app.openExternal(href)
                else if (href && ctx.openFile) {
                  const p = localOf(href, ctx.base, ctx.home)
                  if (p) ctx.openFile(p)
                }
              }}
            >
              {children}
            </a>
          ),
          img: ({ src, alt }) => {
            const s = typeof src === 'string' ? src : ''
            const p = localOf(s, ctx.base, ctx.home)
            const click = p && ctx.openFile ? () => ctx.openFile!(p) : undefined
            return <img src={p ? fileUrl(p) : s} alt={alt ?? ''} className={click ? 'md-img local' : 'md-img'} data-tip={click ? '打开本地图片预览' : undefined} role={click ? 'button' : undefined} tabIndex={click ? 0 : undefined} aria-label={click ? `预览图片${alt ? '：' + alt : ''}` : undefined} onClick={click} onKeyDown={click ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                click()
              }
            } : undefined} />
          },
          table: ({ children }) => (
            <div className="md-table">
              <table>{children}</table>
            </div>
          )
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

// ---------- Diff ----------
export function diffStat(oldText: string, newText: string) {
  let add = 0
  let del = 0
  for (const p of diffLines(oldText ?? '', newText ?? '')) {
    const n = p.count ?? p.value.split('\n').length - (p.value.endsWith('\n') ? 1 : 0)
    if (p.added) add += n
    else if (p.removed) del += n
  }
  return { add, del }
}

export function DiffView({ oldText, newText, limit = 80 }: { oldText: string; newText: string; limit?: number }) {
  const [all, setAll] = useState(false)
  const parts = diffLines(oldText ?? '', newText ?? '')
  const rows: { t: ' ' | '+' | '-'; s: string }[] = []
  for (const p of parts) {
    const lines = p.value.replace(/\n$/, '').split('\n')
    for (const s of lines) rows.push({ t: p.added ? '+' : p.removed ? '-' : ' ', s })
  }
  // 折叠超长的未改动区域
  const view: ({ t: ' ' | '+' | '-'; s: string } | { fold: number })[] = []
  let i = 0
  while (i < rows.length) {
    if (rows[i].t === ' ') {
      let j = i
      while (j < rows.length && rows[j].t === ' ') j++
      const len = j - i
      if (len > 8 && !all) {
        const head = i === 0 ? 0 : 3
        const tail = j === rows.length ? 0 : 3
        for (let k = 0; k < head; k++) view.push(rows[i + k])
        view.push({ fold: len - head - tail })
        for (let k = len - tail; k < len; k++) view.push(rows[i + k])
      } else for (let k = i; k < j; k++) view.push(rows[k])
      i = j
    } else view.push(rows[i++])
  }
  const shown = all ? view : view.slice(0, limit)
  return (
    <div className="diff">
      {shown.map((r, idx) =>
        'fold' in r ? (
          <div className="diff-row fold" key={idx}>
            <span className="diff-sign">⋯</span>
            <span className="diff-text">{r.fold} 行未改动</span>
          </div>
        ) : (
          <div className={`diff-row ${r.t === '+' ? 'add' : r.t === '-' ? 'del' : ''}`} key={idx}>
            <span className="diff-sign">{r.t === ' ' ? '' : r.t}</span>
            <span className="diff-text">{r.s || ' '}</span>
          </div>
        )
      )}
      {!all && view.length > limit && (
        <button className="diff-more" onClick={() => setAll(true)}>
          展开其余 {view.length - limit} 行
        </button>
      )}
    </div>
  )
}
