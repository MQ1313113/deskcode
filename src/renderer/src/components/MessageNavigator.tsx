import { memo, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react'
import type { TItem } from '@shared/timeline'
import { cx } from '../utils'
import '../styles/message-navigation.css'

export type UserMessage = Extract<TItem, { kind: 'user' }>

export function messageSummary(message: UserMessage): string {
  const text = message.text.replace(/\s+/g, ' ').trim()
  if (text) return text.slice(0, 240)
  const parts: string[] = []
  if (message.images.length) parts.push(`${message.images.length} 张图片`)
  if (message.files?.length) parts.push(`${message.files.length} 个附件`)
  return parts.length ? `［${parts.join('、')}］` : '［空白消息］'
}

interface Props {
  messages: UserMessage[]
  scroller: RefObject<HTMLDivElement | null>
  onNavigate: (id: string) => void
}

/** 导航只读当前任务的顶层用户消息；流式回复不使导航重新订阅或重建索引。 */
export const MessageNavigator = memo(function MessageNavigator({ messages, scroller, onNavigate }: Props) {
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState('')
  const root = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const selected = useRef<{ id: string; top: number } | null>(null)
  const panelId = useId()
  const entries = useMemo(() => messages.map((message) => ({ id: message.id, summary: messageSummary(message) })), [messages])

  useEffect(() => {
    const scroll = scroller.current
    if (!scroll || !entries.length) return
    const nodes = entries.map((entry) => scroll.querySelector<HTMLElement>(`.msg-user[data-tid="${CSS.escape(entry.id)}"]`))
    let frame = 0
    const update = () => {
      frame = 0
      // 尾部空间不足时 scrollTop 会被钳制；仍应标记用户点中的消息，而非最后一条。
      const pinned = selected.current
      if (pinned && Math.abs(scroll.scrollTop - pinned.top) < 1 && entries.some((entry) => entry.id === pinned.id)) {
        setActiveId(pinned.id)
        return
      }
      selected.current = null
      const line = scroll.getBoundingClientRect().top + 36
      let current = entries[0].id
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i] && nodes[i]!.getBoundingClientRect().top <= line) current = entries[i].id
      }
      if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 8) current = entries[entries.length - 1].id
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
  }, [entries, scroller])

  useEffect(() => {
    if (!open) return
    // 打开后只滚动目录本身，不能连带移动正在阅读的对话。
    const active = panel.current?.querySelector<HTMLElement>('[aria-current="location"]')
    if (active && panel.current) panel.current.scrollTop = active.offsetTop - panel.current.clientHeight / 2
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
          const buttons = [...(panel.current?.querySelectorAll<HTMLButtonElement>('.message-nav-item') ?? [])]
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : event.key === 'ArrowDown' ? Math.min(index + 1, buttons.length - 1) : Math.max(index - 1, 0)
          buttons[next]?.focus()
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
        <div ref={panel} id={panelId} className="message-nav-panel">
          {entries.map((entry, i) => (
            <button
              key={entry.id}
              className={cx('message-nav-item', entry.id === activeId && 'active')}
              data-message-id={entry.id}
              aria-current={entry.id === activeId ? 'location' : undefined}
              aria-label={`第 ${i + 1} 条：${entry.summary}`}
              title={entry.summary}
              onClick={() => {
                onNavigate(entry.id)
                trigger.current?.focus()
                selected.current = { id: entry.id, top: scroller.current?.scrollTop ?? 0 }
                setActiveId(entry.id)
                setOpen(false)
              }}
            ><span className="message-nav-number" aria-hidden="true">{i + 1}</span><span className="message-nav-summary">{entry.summary}</span></button>
          ))}
        </div>
      </div>
    </nav>
  )
}, (a, b) => a.scroller === b.scroller && a.onNavigate === b.onNavigate && a.messages.length === b.messages.length && a.messages.every((message, i) => message === b.messages[i]))
