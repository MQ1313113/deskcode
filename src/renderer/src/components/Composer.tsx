import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUp, FileText, Folder, Paperclip, Square, X } from 'lucide-react'
import { MODE_OPTIONS, type FileHit, type FileKind, type ImageAttachment, type PermissionMode } from '@shared/types'
import type { TaskEffort } from '@shared/effort'
import { INLINE_IMAGE_MAX, INLINE_MIME, MAX_ATTACHMENTS, type FileAttachment } from '@shared/attachments'
import { baseNameOf, fmtSize, kindOf } from '@shared/files'
import { api } from '../api'
import { Modal, Select } from './ui'
import { KindBadge } from './Files'
import { ModelSelect } from './ModelSelect'
import { EffortSelect } from './EffortSelect'
import { useStore } from '../store'
import { ContextControl } from './ContextControl'
import { cx, fileToAttachment } from '../utils'

type Img = ImageAttachment & { preview: string; path?: string }
type Att = FileAttachment & { kind: FileKind }
const drafts = new Map<string, { text: string; images: Img[]; files: Att[] }>()
const MAX_IMAGES = 8
const MAX_SAVE = 200 * 1024 * 1024 // 没有本机路径、需要先存一份的文件（例如从网页复制的）最大 200 MB

interface Props {
  draftKey: string
  taskId?: string
  sessionBusy?: boolean
  cwd: string
  mode: PermissionMode
  model: string
  effort?: TaskEffort
  onEffort: (effort: TaskEffort) => void
  settingsBusy?: boolean
  settingsError?: string
  onMode: (m: PermissionMode) => void
  onModel: (m: string) => void
  running?: boolean
  big?: boolean
  placeholder?: string
  autoFocus?: boolean
  onSend: (text: string, images: Img[], files: FileAttachment[]) => Promise<boolean>
  onStop?: () => void
}

export function Composer({ draftKey, taskId, sessionBusy, cwd, mode, model, effort, onEffort, settingsBusy, settingsError, onMode, onModel, running, big, placeholder, autoFocus, onSend, onStop }: Props) {
  const init = drafts.get(draftKey)
  const [text, setText] = useState(init?.text ?? '')
  const [images, setImages] = useState<Img[]>(init?.images ?? [])
  const [files, setFiles] = useState<Att[]>(init?.files ?? [])
  const [mention, setMention] = useState<{ start: number; q: string } | null>(null)
  const [hits, setHits] = useState<FileHit[]>([])
  const [sel, setSel] = useState(0)
  const [bypassAsk, setBypassAsk] = useState(false)
  const [drag, setDrag] = useState(false)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState<0 | 1 | 2>(0) // 1：放不下快捷键提示；2：模型名也要缩短
  const commands = useStore((s) => s.commands)
  const platform = useStore((s) => s.app.platform)
  const toast = useStore((s) => s.toast)

  // 右侧面板打开时输入框会变窄：按宽度隐藏快捷键提示、缩短模型名，避免和发送按钮挤在一起
  useLayoutEffect(() => {
    const el = root.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const upd = () => {
      const w = el.clientWidth
      setNarrow(w < 570 ? 2 : w < 780 ? 1 : 0)
    }
    upd()
    const ro = new ResizeObserver(upd)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 草稿持久化（切换任务不丢失）
  const latest = useRef({ text, images, files })
  latest.current = { text, images, files }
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

  /** 合并新附件：图片直接附在消息里（有本机路径的同时告诉 Claude 路径），其他文件 / 文件夹只传路径 */
  const merge = useCallback(
    (imgs: Img[], atts: Att[], skipped = 0) => {
      let dropped = skipped
      const cur = latest.current
      if (imgs.length) {
        const next = [...cur.images, ...imgs.filter((i) => !i.path || !cur.images.some((x) => x.path === i.path))]
        dropped += Math.max(0, next.length - MAX_IMAGES)
        cur.images = next.slice(0, MAX_IMAGES)
        setImages(cur.images)
      }
      if (atts.length) {
        const seen = new Set(cur.files.map((x) => x.path))
        const next = [...cur.files]
        for (const a of atts) if (!seen.has(a.path)) (seen.add(a.path), next.push(a))
        dropped += Math.max(0, next.length - MAX_ATTACHMENTS)
        cur.files = next.slice(0, MAX_ATTACHMENTS)
        setFiles(cur.files)
      }
      if (dropped > 0) toast(`有 ${dropped} 个文件没有添加（每条消息最多 ${MAX_IMAGES} 张图片、${MAX_ATTACHMENTS} 个文件）`)
    },
    [toast]
  )

  const addFiles = useCallback(
    async (list: FileList | File[]) => {
      const imgs: Img[] = []
      const atts: Att[] = []
      let skipped = 0
      for (const f of Array.from(list).slice(0, MAX_ATTACHMENTS + MAX_IMAGES)) {
        let path = api.fs.pathOf(f)
        if (INLINE_MIME.has(f.type) && f.size <= INLINE_IMAGE_MAX) {
          try {
            imgs.push({ ...(await fileToAttachment(f)), path: path || undefined })
            continue
          } catch {
            /* 读不出来就按普通文件处理 */
          }
        }
        if (!path) {
          if (f.size > MAX_SAVE) {
            skipped++
            continue
          }
          try {
            path = await api.fs.saveAttachment(f.name || `粘贴的文件-${Date.now()}`, await f.arrayBuffer())
          } catch {
            skipped++
            continue
          }
        }
        atts.push({ path, name: f.name || baseNameOf(path), size: f.size, kind: kindOf(f.name || path) })
      }
      // 拖进来的文件夹：用真实信息校正（是否文件夹、大小）
      if (atts.length) {
        try {
          const st = await api.files.stat(atts.map((a) => a.path))
          st.forEach((x, i) => x && x.exists && Object.assign(atts[i], { isDir: x.isDir, size: x.isDir ? undefined : x.size, kind: x.isDir ? 'other' : x.kind }))
        } catch {
          /* 忽略 */
        }
      }
      merge(imgs, atts, skipped)
    },
    [merge]
  )

  const pickFiles = async () => {
    const r = await api.fs.pickAttachments()
    if (!r.length) return
    const imgs: Img[] = []
    const atts: Att[] = []
    for (const x of r) {
      if (x.image) imgs.push({ mediaType: x.image.mediaType, data: x.image.data, name: x.name, preview: `data:${x.image.mediaType};base64,${x.image.data}`, path: x.path })
      else atts.push({ path: x.path, name: x.name, size: x.size, isDir: x.isDir, kind: x.isDir ? 'other' : kindOf(x.name) })
    }
    merge(imgs, atts)
  }

  const canSend = !!(text.trim() || images.length || files.length)
  const send = async () => {
    if (!canSend || settingsBusy || sessionBusy || sendingRef.current) return
    sendingRef.current = true
    setSending(true)
    const submitted = { text, images, files }
    const out: FileAttachment[] = [...files.map(({ kind: _k, ...f }) => f), ...images.filter((i) => i.path).map((i) => ({ path: i.path!, name: i.name || baseNameOf(i.path!), inline: true }))]
    try {
      if (!(await onSend(text.trim(), images, out))) return
      // 只清除已成功提交的内容；等待回包时新输入的内容不能一起消失。
      if (latest.current.text === submitted.text) latest.current.text = '', setText('')
      if (latest.current.images === submitted.images) latest.current.images = [], setImages([])
      if (latest.current.files === submitted.files) latest.current.files = [], setFiles([])
      setMention(null)
      drafts.set(draftKey, latest.current)
    } catch {
      toast('未能发送消息，请重试。')
    } finally {
      sendingRef.current = false
      setSending(false)
    }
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
    <div
      ref={root}
      className={cx('composer', big && 'big', drag && 'drag', narrow >= 1 && 'narrow', narrow >= 2 && 'narrower')}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDrag(true)
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrag(false)}
      onDrop={(e) => {
        setDrag(false)
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        void addFiles(e.dataTransfer.files)
      }}
    >
      {drag && <div className="drop-hint">松开即可添加（图片、表格、文档、压缩包、文件夹……）</div>}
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
      {(images.length > 0 || files.length > 0) && (
        <div className="thumbs">
          {images.map((im, i) => (
            <div className="thumb" key={i}>
              <img src={im.preview} alt={im.name || '图片附件'} title={im.path || im.name || '图片'} />
              <button data-tip="从这条消息中移除图片，不删除原文件" aria-label={`移除图片附件：${im.name || `第 ${i + 1} 张图片`}`} onClick={() => setImages((p) => p.filter((_, k) => k !== i))}>
                <X size={11} />
              </button>
            </div>
          ))}
          {files.map((f, i) => (
            <div className="achip" key={f.path}>
              {f.isDir ? <Folder size={15} className="fchip-dir" /> : <KindBadge st={{ kind: f.kind }} small />}
              <span className="achip-name" title={f.path}>{f.name}</span>
              {!f.isDir && f.size != null && <small>{fmtSize(f.size)}</small>}
              {f.isDir && <small>文件夹</small>}
              <button data-tip={`从这条消息中移除${f.isDir ? '文件夹' : '文件'}，不删除原文件`} aria-label={`移除${f.isDir ? '文件夹' : '文件'}附件：${f.name}`} onClick={() => setFiles((p) => p.filter((_, k) => k !== i))}>
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <textarea
        ref={ta}
        rows={big ? 3 : 1}
        aria-label="任务消息"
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
          const list = Array.from(e.clipboardData.files)
          if (!list.length) return
          // 从 Excel / Word 等复制内容时剪贴板里同时有文字和一张“截图”：这种情况保留文字
          const plain = e.clipboardData.getData('text/plain')
          if (plain.trim() && list.every((f) => f.type.startsWith('image/') && !api.fs.pathOf(f))) return
          e.preventDefault()
          void addFiles(list)
        }}
      />
      <div className="composer-bar">
        <div className="composer-left">
          <button type="button" className="icon-btn" data-tip={`添加图片、文档${isMac ? '或文件夹' : '等附件'}；也可拖入或粘贴`} aria-label={isMac ? '添加文件或文件夹附件' : '添加文件附件'} onClick={() => void pickFiles()}>
            <Paperclip size={17} />
          </button>
          <Select
            up
            value={mode}
            disabled={sessionBusy}
            tip={`选择 Claude 的操作权限；当前${MODE_OPTIONS.find((m) => m.value === mode)?.label ?? mode}${mode === 'bypassPermissions' ? '，修改文件和运行命令不再询问' : ''}`}
            items={modeItems}
            width={250}
            onChange={(v) => (v === 'bypassPermissions' ? setBypassAsk(true) : onMode(v as PermissionMode))}
            render={(c) => <>{mode === 'bypassPermissions' ? '⚠ ' : ''}{c?.label}</>}
          />
          <ModelSelect up value={model} onChange={onModel} cwd={cwd} disabled={settingsBusy || sessionBusy} />
          <EffortSelect value={effort} model={model} cwd={cwd} onChange={onEffort} busy={settingsBusy || sessionBusy} />
          {taskId && <ContextControl key={taskId} taskId={taskId} />}
        </div>
        <div className="composer-right">
          <span className="kbd-hint">{isMac ? '⏎ 发送 · ⇧⏎ 换行' : 'Enter 发送 · Shift+Enter 换行'}</span>
          {running && !canSend ? (
            <button className="send stop" onClick={onStop} data-tip="停止当前任务的运行，保留对话记录" aria-label="停止当前任务">
              <Square size={13} fill="currentColor" />
            </button>
          ) : (
            <button className="send" disabled={!canSend || settingsBusy || sessionBusy || sending} onClick={() => void send()} data-tip={sessionBusy ? '正在处理会话，请等待结束；草稿已保留' : sending ? '正在提交消息，请稍候' : settingsBusy ? '正在保存任务设置，请稍候再发送' : !canSend ? '输入消息或添加附件后发送' : running ? '发送消息，排在当前任务之后处理（Enter）' : '发送消息（Enter）；Shift+Enter 换行'} aria-label={running ? '发送消息并排队' : '发送消息'}>
              <ArrowUp size={17} />
            </button>
          )}
        </div>
      </div>
      {settingsBusy && <div className="composer-setting-status" role="status">正在保存本任务设置…</div>}
      {settingsError && <div className="composer-setting-status error" role="alert">{settingsError}</div>}
      {sessionBusy && <div className="composer-setting-status" role="status">正在处理会话… 输入会保留为当前会话草稿，不自动发送。</div>}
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
                data-tip="允许 Claude 不经询问修改、删除文件并运行任意命令"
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
