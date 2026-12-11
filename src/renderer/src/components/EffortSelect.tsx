import { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Loader2 } from 'lucide-react'
import { effortLevelsFor, effortModelFor, type EffortLevel, type TaskEffort } from '@shared/effort'
import { selectModelsFor, useStore } from '../store'
import { cx } from '../utils'

const LABELS: Record<EffortLevel, string> = { low: '低', medium: '中', high: '高', xhigh: '更高', max: '最高' }
const HINTS: Record<EffortLevel, string> = { low: '偏向更快响应', medium: '平衡速度与推理投入', high: '投入更多推理，可能更慢', xhigh: '更高推理投入，可能增加耗时和用量', max: '最高推理投入，可能增加耗时和用量' }

/** 仅显示当前环境明确报告的能力；未知不等于不支持。 */
export function EffortSelect({ value = '', model, cwd, onChange, busy }: { value?: TaskEffort; model: string; cwd: string; onChange: (value: TaskEffort) => void; busy?: boolean }) {
  const models = useStore((s) => selectModelsFor(s, cwd))
  const entry = effortModelFor(model, models.models)
  const levels = models.source === 'cli' ? effortLevelsFor(entry) : []
  const known = models.source === 'cli' && entry?.supportsEffort === false
  const available = !value || levels.includes(value)
  const label = value ? LABELS[value] ?? value : '默认'
  const status = known ? '当前模型不支持自定义推理强度，只能使用默认。' : !levels.length ? '当前环境未报告推理强度能力，只能使用默认。可在模型菜单刷新列表。' : '仅列出当前环境报告的可用档位。'
  const options: { value: TaskEffort; label: string; hint: string }[] = [
    { value: '', label: '默认', hint: '继承 Claude Code 的设置，不额外覆盖推理强度' },
    ...levels.map((v) => ({ value: v, label: `${LABELS[v]}${v === 'max' || v === 'xhigh' ? `（${v}）` : ''}`, hint: HINTS[v] }))
  ]
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ left: 0, top: 0, maxHeight: 340 })
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const focusAt = useRef(0)
  const id = useId()
  const close = (focus = false) => {
    setOpen(false)
    if (focus) trigger.current?.focus()
  }
  const show = (index = options.findIndex((o) => o.value === value)) => {
    if (busy) return
    focusAt.current = Math.max(0, index)
    setOpen(true)
  }

  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect()
      const el = menu.current
      if (!anchor || !el) return
      const maxHeight = Math.min(400, window.innerHeight - 16)
      const height = Math.min(el.scrollHeight + 2, maxHeight)
      const width = Math.min(304, window.innerWidth - 16)
      const above = anchor.top - 6 - height
      setPos({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)), top: above >= 8 ? above : Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - height - 8)), maxHeight })
    }
    place()
    menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')[focusAt.current]?.focus()
    const outside = (e: MouseEvent) => {
      if (!menu.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) close()
    }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true) } }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', key)
    }
  }, [open, model, value, levels.join(',')])

  return (
    <div className="pop-wrap effort-select">
      <button ref={trigger} type="button" className={cx('chip', open && 'on', !available && 'effort-unconfirmed')} disabled={busy}
        aria-label={`推理强度：${label}${!available ? known ? '，当前模型不支持' : '，当前环境未确认支持' : ''}${busy ? '，正在保存' : ''}`}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        data-tip={open ? undefined : `推理强度：${label}。${status}\n仅对本任务下一条消息生效；不影响正在运行或已排队的消息。更改后请等当前轮完成再发送。\n影响推理投入、耗时和用量，不是价格或费用上限。`}
        onClick={() => open ? close() : show()}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            show(e.key === 'ArrowUp' ? options.length - 1 : undefined)
          }
        }}>
        {busy && <Loader2 size={12} className="spin" />}
        <span>推理：{label}{!available && (known ? ' · 不支持' : ' · 未确认')}</span><ChevronDown size={13} className="chip-caret" />
      </button>
      {open && createPortal(
        <div ref={menu} className="pop effort-pop" id={id} role="menu" aria-label="推理强度" style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight }}
          onKeyDown={(e) => {
            if (e.key === 'Tab') { close(); trigger.current?.focus(); return }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
            e.preventDefault()
            const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
            const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : (current + (e.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length
            buttons[next]?.focus()
          }}>
          <div className="effort-explain">{status}{!available && <span className="effort-warning">已保存「{label}」，但{known ? '当前模型不支持该档位' : '当前模型未确认支持该档位'}。请选择默认或可用档位后发送。</span>}</div>
          {options.map((o) => <button key={o.value} type="button" className={cx('pop-item', o.value === value && 'sel')} role="menuitemradio" aria-checked={o.value === value}
            onClick={() => { close(true); onChange(o.value) }}>
            <span className="pop-main"><span className="pop-label">{o.label}</span><span className="pop-hint">{o.hint}</span></span>
            {o.value === value && <Check size={14} />}
          </button>)}
          <div className="effort-explain effort-foot">仅对本任务下一条消息生效，不改变正在运行或已排队的消息。更改后请等当前轮完成再发送。强度影响推理投入、耗时和用量，不是费用上限；低档也不保证费用更低。</div>
        </div>, document.body)}
    </div>
  )
}
