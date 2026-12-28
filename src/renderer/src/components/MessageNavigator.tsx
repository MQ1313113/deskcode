import { memo, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react'
import type { TItem } from '@shared/timeline'
import type { HistoryUser } from '@shared/history'
import { cx } from '../utils'
import '../styles/message-navigation.css'

export type UserMessage = Extract<TItem, { kind: 'user' }> | HistoryUser
export interface NavigationReceipt { taskId: string; id: string; top: number }

export function messageSummary(message: UserMessage): string {
  const text = message.text.replace(/\s+/g, ' ').trim()
  if (text) return text.slice(0, 240)
  const parts: string[] = []
  const images = typeof message.images === 'number' ? message.images : message.images.length
  const files = typeof message.files === 'number' ? message.files : message.files?.length ?? 0
  if (images) parts.push(`${images} 张图片`)
  if (files) parts.push(`${files} 个附件`)
  return parts.length ? `［${parts.join('、')}］` : '［空白消息］'
}

interface Props {
  taskId: string
  messages: UserMessage[]
  scroller: RefObject<HTMLDivElement | null>
  onNavigate: (id: string) => Promise<NavigationReceipt | null>
}

/** 全历史目录只传身份与摘要；定位未加载消息由父视图走 target 页。 */
export const MessageNavigator = memo(function MessageNavigator({ taskId, messages, scroller, onNavigate }: Props) {
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState('')
  const [listStart, setListStart] = useState(0)
  const root = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const selected = useRef<{ id: string; top: number | null } | null>(null)
  const selectionSeq = useRef(0)
  const panelId = useId()
  const entries = useMemo(() => messages.map((message) => ({ id: message.id, summary: messageSummary(message) })), [messages])
  const entryIds = useMemo(() => new Set(entries.map((entry) => entry.id)), [entries])
  const rowHeight = 40
  const listLimit = 64
  const start = Math.min(listStart, Math.max(0, entries.length - listLimit))
  const shown = entries.slice(start, start + listLimit)

  useEffect(() => {
    const scroll = scroller.current
    if (!scroll || !entries.length) return
    let frame = 0
    const update = () => {
      frame = 0
      // 尾部空间不足时 scrollTop 会被钳制；仍应标记用户点中的消息，而非最后一条。
      const pinned = selected.current
      if (pinned && (pinned.top === null || Math.abs(scroll.scrollTop - pinned.top) < 1) && entryIds.has(pinned.id)) {
        setActiveId(pinned.id)
        return
      }
      selected.current = null
      const line = scroll.getBoundingClientRect().top + 36
      const nodes = [...scroll.querySelectorAll<HTMLElement>('.msg-user[data-tid]')]
      let current = nodes[0]?.dataset.tid ?? ''
      for (const node of nodes) {
        if (node.getBoundingClientRect().top <= line) current = node.dataset.tid ?? current
      }
      if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 8) current = nodes.at(-1)?.dataset.tid ?? current
      setActiveId((old) => old === current ? old : current)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    scroll.addEventListener('scroll', schedule, { passive: true })
    const observer = new ResizeObserver(schedule)
    observer.observe(scroll)
    if (scroll.firstElementChild) observer.observe(scroll.firstElementChild)
    schedule()
    return () => {
      scroll.removeEventListener('scroll', schedule)
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [entries, entryIds, scroller])

  useEffect(() => () => { selectionSeq.current++; selected.current = null }, [taskId])

  useEffect(() => {
    if (!open) return
    // 打开后只滚动目录本身，不能连带移动正在阅读的对话。
    const index = entries.findIndex((entry) => entry.id === activeId)
    if (index >= 0 && panel.current) {
      panel.current.scrollTop = Math.max(0, index * rowHeight - panel.current.clientHeight / 2)
      setListStart(Math.max(0, Math.floor(panel.current.scrollTop / rowHeight) - 8))
    }
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  const marks = useMemo(() => {
    if (entries.length <= 24) return entries
    const indices = new Set(Array.from({ length: 23 }, (_, i) => Math.round(i * (entries.length - 1) / 22)))
    const current = entries.findIndex((entry) => entry.id === activeId)
    if (current >= 0) indices.add(current)
    return [...indices].sort((a, b) => a - b).map((i) => entries[i])
  }, [entries, activeId])

  if (!entries.length) return null
  return (
    <nav
      ref={root}
      className={cx('message-navigator', open && 'open')}
      aria-label="我的消息导航"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => { if (!root.current?.contains(document.activeElement)) setOpen(false) }}
      onFocusCapture={() => setOpen(true)}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false) }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          trigger.current?.focus()
          setOpen(false)
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          setOpen(true)
          const index = entries.findIndex((entry) => entry.id === (document.activeElement as HTMLElement)?.dataset.messageId)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 : event.key === 'ArrowDown' ? Math.min(index + 1, entries.length - 1) : Math.max(index - 1, 0)
          setListStart(Math.max(0, next - 8))
          if (panel.current) panel.current.scrollTop = Math.max(0, next * rowHeight - panel.current.clientHeight / 2)
          requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>(`[data-message-id="${CSS.escape(entries[next]?.id ?? '')}"]`)?.focus())
        }
      }}
    >
      <button ref={trigger} className="message-nav-trigger" aria-label={`我的消息（${entries.length} 条）`} aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(true)} title="我的消息：悬停查看，点击列表定位">
        <span className="message-nav-rail" aria-hidden="true">
          {marks.map((entry) => <span key={entry.id} className={cx('message-nav-mark', entry.id === activeId && 'active')} />)}
        </span>
      </button>
      <div className="message-nav-popover" hidden={!open}>
        <div className="message-nav-heading"><b>我的消息</b><span>{entries.length} 条</span></div>
        <div ref={panel} id={panelId} className="message-nav-panel" onScroll={(event) => setListStart(Math.max(0, Math.floor(event.currentTarget.scrollTop / rowHeight) - 8))}>
          <div aria-hidden="true" style={{ height: start * rowHeight }} />
          {shown.map((entry, i) => (
            <button
              key={entry.id}
              className={cx('message-nav-item', entry.id === activeId && 'active')}
              style={{ height: rowHeight, minHeight: rowHeight, boxSizing: 'border-box' }}
              data-message-id={entry.id}
              aria-current={entry.id === activeId ? 'location' : undefined}
              aria-label={`第 ${start + i + 1} 条：${entry.summary}`}
              title={entry.summary}
              onClick={() => {
                const seq = ++selectionSeq.current
                selected.current = { id: entry.id, top: null }
                void Promise.resolve(onNavigate(entry.id)).then((receipt) => {
                  if (selectionSeq.current !== seq) return
                  if (receipt?.taskId === taskId && receipt.id === entry.id) {
                    selected.current = { id: receipt.id, top: receipt.top }
                    setActiveId(receipt.id)
                  } else selected.current = null
                }, () => { if (selectionSeq.current === seq) selected.current = null })
                trigger.current?.focus()
                setActiveId(entry.id)
                setOpen(false)
              }}
            ><span className="message-nav-number" aria-hidden="true">{start + i + 1}</span><span className="message-nav-summary">{entry.summary}</span></button>
          ))}
          <div aria-hidden="true" style={{ height: Math.max(0, entries.length - start - shown.length) * rowHeight }} />
        </div>
      </div>
    </nav>
  )
}, (a, b) => a.taskId === b.taskId && a.scroller === b.scroller && a.onNavigate === b.onNavigate && a.messages.length === b.messages.length && a.messages.every((message, i) => message === b.messages[i]))
