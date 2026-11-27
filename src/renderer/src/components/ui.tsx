import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, Loader2, X } from 'lucide-react'
import { cx } from '../utils'

export function useOutside(ref: React.RefObject<HTMLElement | null>, onOut: () => void, active = true) {
  useEffect(() => {
    if (!active) return
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOut()
    }
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onOut()
    document.addEventListener('mousedown', h)
    document.addEventListener('keydown', k)
    return () => {
      document.removeEventListener('mousedown', h)
      document.removeEventListener('keydown', k)
    }
  }, [ref, onOut, active])
}

export interface MenuItem {
  value: string
  label: ReactNode
  hint?: string
  danger?: boolean
  icon?: ReactNode
  divider?: boolean
  disabled?: boolean
}

/** 下拉选择：用于模式 / 模型 / 项目等 */
export function Select({ value, items, onChange, up, align = 'left', className, render, width }: { value: string; items: MenuItem[]; onChange: (v: string) => void; up?: boolean; align?: 'left' | 'right'; className?: string; render?: (cur: MenuItem | undefined) => ReactNode; width?: number }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useOutside(ref, () => setOpen(false), open)
  const cur = items.find((i) => i.value === value)
  return (
    <div className={cx('pop-wrap', className)} ref={ref}>
      <button type="button" className={cx('chip', open && 'on', cur?.danger && 'danger')} onClick={() => setOpen((o) => !o)}>
        {render ? render(cur) : cur?.label}
        <ChevronDown size={13} className="chip-caret" />
      </button>
      {open && (
        <div className={cx('pop', up && 'up', align === 'right' && 'right')} style={width ? { minWidth: width } : undefined}>
          {items.map((it, i) =>
            it.divider ? (
              <div className="pop-div" key={i} />
            ) : (
              <button
                key={it.value}
                type="button"
                disabled={it.disabled}
                className={cx('pop-item', it.danger && 'danger', it.value === value && 'sel')}
                onClick={() => {
                  setOpen(false)
                  onChange(it.value)
                }}
              >
                {it.icon}
                <span className="pop-main">
                  <span className="pop-label">{it.label}</span>
                  {it.hint && <span className="pop-hint">{it.hint}</span>}
                </span>
                {it.value === value && <Check size={14} />}
              </button>
            )
          )}
        </div>
      )}
    </div>
  )
}

/** 任意内容的上下文菜单（右键 / 更多按钮） */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: (MenuItem & { onClick?: () => void })[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useOutside(ref, onClose)
  const [pos, setPos] = useState({ x, y })
  useEffect(() => {
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    setPos({ x: Math.min(x, window.innerWidth - r.width - 8), y: Math.min(y, window.innerHeight - r.height - 8) })
  }, [x, y])
  return (
    <div className="pop ctx" ref={ref} style={{ left: pos.x, top: pos.y }}>
      {items.map((it, i) =>
        it.divider ? (
          <div className="pop-div" key={i} />
        ) : (
          <button
            key={i}
            type="button"
            className={cx('pop-item', it.danger && 'danger')}
            onClick={() => {
              onClose()
              it.onClick?.()
            }}
          >
            {it.icon}
            <span className="pop-main">
              <span className="pop-label">{it.label}</span>
              {it.hint && <span className="pop-hint">{it.hint}</span>}
            </span>
          </button>
        )
      )}
    </div>
  )
}

export function Modal({ title, onClose, children, footer, width = 560, closable = true, className }: { title?: ReactNode; onClose?: () => void; children: ReactNode; footer?: ReactNode; width?: number; closable?: boolean; className?: string }) {
  useEffect(() => {
    if (!closable || !onClose) return
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [closable, onClose])
  return (
    <div className="modal-mask" onMouseDown={(e) => e.target === e.currentTarget && closable && onClose?.()}>
      <div className={cx('modal', className)} style={{ width }}>
        {(title || closable) && (
          <div className="modal-head">
            <div className="modal-title">{title}</div>
            {closable && onClose && (
              <button className="icon-btn" onClick={onClose} title="关闭">
                <X size={16} />
              </button>
            )}
          </div>
        )}
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

export function Toggle({ on, onChange, disabled }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={on} disabled={disabled} className={cx('toggle', on && 'on')} onClick={() => onChange(!on)}>
      <span />
    </button>
  )
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={o.value} type="button" className={cx(o.value === value && 'on')} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <Loader2 size={size} className="spin" />
}

export function Toast({ msg }: { msg: string | null }) {
  if (!msg) return null
  return <div className="toast">{msg}</div>
}
