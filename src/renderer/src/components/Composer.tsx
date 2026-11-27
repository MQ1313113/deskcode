import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, FileText, Folder, ImagePlus, Square, X } from 'lucide-react'
import { MODE_OPTIONS, MODEL_OPTIONS, type FileHit, type ImageAttachment, type PermissionMode } from '@shared/types'
import { api } from '../api'
import { Modal, Select } from './ui'
import { useStore } from '../store'
import { cx, fileToAttachment } from '../utils'

type Img = ImageAttachment & { preview: string }
const drafts = new Map<string, { text: string; images: Img[] }>()

interface Props {
  draftKey: string
  cwd: string
  mode: PermissionMode
  model: string
  onMode: (m: PermissionMode) => void
  onModel: (m: string) => void
  running?: boolean
  big?: boolean
  placeholder?: string
  autoFocus?: boolean
  onSend: (text: string, images: Img[]) => void
  onStop?: () => void
}

export function Composer({ draftKey, cwd, mode, model, onMode, onModel, running, big, placeholder, autoFocus, onSend, onStop }: Props) {
  const init = drafts.get(draftKey)
  const [text, setText] = useState(init?.text ?? '')
  const [images, setImages] = useState<Img[]>(init?.images ?? [])
  const [mention, setMention] = useState<{ start: number; q: string } | null>(null)
  const [hits, setHits] = useState<FileHit[]>([])
  const [sel, setSel] = useState(0)
  const [bypassAsk, setBypassAsk] = useState(false)
  const [drag, setDrag] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  const commands = useStore((s) => s.commands)
  const platform = useStore((s) => s.app.platform)

  // 草稿持久化（切换任务不丢失）
  const latest = useRef({ text, images })
  latest.current = { text, images }
  useEffect(() => () => void drafts.set(draftKey, latest.current), [draftKey])

  useLayoutEffect(() => {
    const el = ta.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, big ? 280 : 220) + 'px'
  }, [text, big])

  useEffect(() => {
    if (autoFocus) ta.current?.focus()
  }, [autoFocus, draftKey])

  // @ 文件提及
  useEffect(() => {
    if (!mention || !cwd) return setHits([])
    let alive = true
    const t = setTimeout(() => {
      void api.fs.search(cwd, mention.q).then((r) => {
        if (alive) {
          setHits(r)
          setSel(0)
        }
      })
    }, 80)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [mention, cwd])

  const slash = /^\/(\S*)$/.exec(text)
  const slashHits = slash ? commands.filter((c) => c.name.toLowerCase().includes(slash[1].toLowerCase())).slice(0, 8) : []

  const detectMention = (value: string, caret: number) => {
    const before = value.slice(0, caret)
    const m = /(?:^|\s)@([^\s@]*)$/.exec(before)
    setMention(m ? { start: caret - m[1].length - 1, q: m[1] } : null)
  }

  const pickHit = (h: FileHit) => {
    if (!mention) return
    const el = ta.current!
    const after = text.slice(el.selectionStart)
    const ins = `@${h.rel}${h.isDir ? '/' : ' '}`
    const next = text.slice(0, mention.start) + ins + after
    setText(next)
    setMention(null)
    requestAnimationFrame(() => {
      el.focus()
      const pos = mention.start + ins.length
      el.setSelectionRange(pos, pos)
    })
  }

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.type.startsWith('image/'))
    const out: Img[] = []
    for (const f of list.slice(0, 8)) {
      if (f.size > 12 * 1024 * 1024) continue
      out.push(await fileToAttachment(f))
    }
    if (out.length) setImages((p) => [...p, ...out].slice(0, 8))
  }, [])

  const canSend = !!(text.trim() || images.length)
  const send = () => {
    if (!canSend) return
    onSend(text.trim(), images)
    setText('')
    setImages([])
    setMention(null)
    drafts.delete(draftKey)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = e.nativeEvent.isComposing || e.keyCode === 229
    if (mention && hits.length && !composing) {
      if (e.key === 'ArrowDown') return e.preventDefault(), setSel((s) => (s + 1) % hits.length)
      if (e.key === 'ArrowUp') return e.preventDefault(), setSel((s) => (s - 1 + hits.length) % hits.length)
      if (e.key === 'Tab' || e.key === 'Enter') return e.preventDefault(), pickHit(hits[sel])
      if (e.key === 'Escape') return e.preventDefault(), setMention(null)
    }
    if (slash && slashHits.length && !composing) {
      if (e.key === 'ArrowDown') return e.preventDefault(), setSel((s) => (s + 1) % slashHits.length)
      if (e.key === 'ArrowUp') return e.preventDefault(), setSel((s) => (s - 1 + slashHits.length) % slashHits.length)
      if (e.key === 'Tab') return e.preventDefault(), setText(`/${slashHits[sel % slashHits.length].name} `)
    }
    if (e.key === 'Enter' && !e.shiftKey && !composing) {
      if (slash && slashHits.length && sel < slashHits.length && slash[1] !== slashHits[sel].name) {
        e.preventDefault()
        return setText(`/${slashHits[sel].name} `)
      }
      e.preventDefault()
      send()
    }
  }

  const modeItems = MODE_OPTIONS.map((m) => ({ value: m.value, label: m.label, hint: m.hint, danger: m.danger }))
  const isMac = platform === 'darwin'

  return (
    <div className={cx('composer', big && 'big', drag && 'drag')} onDragOver={(e) => (e.preventDefault(), setDrag(true))} onDragLeave={() => setDrag(false)} onDrop={(e) => (e.preventDefault(), setDrag(false), void addFiles(e.dataTransfer.files))}>
      {mention && hits.length > 0 && (
        <div className="suggest">
          {hits.map((h, i) => (
            <button key={h.rel} className={cx('suggest-item', i === sel && 'sel')} onMouseEnter={() => setSel(i)} onMouseDown={(e) => (e.preventDefault(), pickHit(h))}>
              {h.isDir ? <Folder size={14} /> : <FileText size={14} />}
              <span>{h.rel}</span>
            </button>
          ))}
        </div>
      )}
      {slash && slashHits.length > 0 && (
        <div className="suggest">
          {slashHits.map((c, i) => (
            <button key={c.name} className={cx('suggest-item', i === sel % slashHits.length && 'sel')} onMouseEnter={() => setSel(i)} onMouseDown={(e) => (e.preventDefault(), setText(`/${c.name} `))}>
              <span className="slash">/{c.name}</span>
              {c.description && <small>{c.description}</small>}
            </button>
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div className="thumbs">
          {images.map((im, i) => (
            <div className="thumb" key={i}>
              <img src={im.preview} alt="" />
              <button onClick={() => setImages((p) => p.filter((_, k) => k !== i))}>
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={ta}
        rows={big ? 3 : 1}
        value={text}
        placeholder={placeholder ?? '给 Claude 发消息…  @ 引用文件，/ 使用命令'}
        onChange={(e) => {
          setText(e.target.value)
          detectMention(e.target.value, e.target.selectionStart)
          setSel(0)
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) detectMention(e.currentTarget.value, e.currentTarget.selectionStart)
        }}
        onClick={(e) => detectMention(e.currentTarget.value, e.currentTarget.selectionStart)}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData.files)
          if (files.some((f) => f.type.startsWith('image/'))) {
            e.preventDefault()
            void addFiles(files)
          }
        }}
      />
      <div className="composer-bar">
        <div className="composer-left">
          <label className="icon-btn" title="添加图片（也可直接粘贴 / 拖入）">
            <ImagePlus size={17} />
            <input type="file" accept="image/*" multiple hidden onChange={(e) => (e.target.files && void addFiles(e.target.files), (e.target.value = ''))} />
          </label>
          <Select
            up
            value={mode}
            items={modeItems}
            width={250}
            onChange={(v) => (v === 'bypassPermissions' ? setBypassAsk(true) : onMode(v as PermissionMode))}
            render={(c) => <>{mode === 'bypassPermissions' ? '⚠ ' : ''}{c?.label}</>}
          />
          <Select up value={model} items={MODEL_OPTIONS.map((m) => ({ value: m.value, label: m.label }))} onChange={onModel} />
        </div>
        <div className="composer-right">
          <span className="kbd-hint">{isMac ? '⏎ 发送 · ⇧⏎ 换行' : 'Enter 发送 · Shift+Enter 换行'}</span>
          {running && !canSend ? (
            <button className="send stop" onClick={onStop} title="停止">
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button className="send" disabled={!canSend} onClick={send} title={running ? '发送（将排在当前任务之后）' : '发送'}>
              <ArrowUp size={17} />
            </button>
          )}
        </div>
      </div>
      {bypassAsk && (
        <Modal
          title="启用「完全放行」？"
          width={440}
          onClose={() => setBypassAsk(false)}
          footer={
            <>
              <button className="btn" onClick={() => setBypassAsk(false)}>
                取消
              </button>
              <button
                className="btn danger solid"
                onClick={() => {
                  setBypassAsk(false)
                  onMode('bypassPermissions')
                }}
              >
                我了解风险，启用
              </button>
            </>
          }
        >
          <p className="warn-text">在此模式下，Claude 可以不经询问直接修改、删除文件，并运行任意命令。建议仅在已用 Git 管理、可随时回滚的项目里使用。</p>
        </Modal>
      )}
    </div>
  )
}
