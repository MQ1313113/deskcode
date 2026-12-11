import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Loader2, X } from 'lucide-react'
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
export function Select({ value, items, onChange, up, align = 'left', className, render, width, tip, disabled }: { value: string; items: MenuItem[]; onChange: (v: string) => void; up?: boolean; align?: 'left' | 'right'; className?: string; render?: (cur: MenuItem | undefined) => ReactNode; width?: number; tip?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useOutside(ref, () => setOpen(false), open)
  const cur = items.find((i) => i.value === value)
  return (
    <div className={cx('pop-wrap', className)} ref={ref}>
      <button type="button" disabled={disabled} data-tip={open ? undefined : tip} aria-expanded={open && !disabled} className={cx('chip', open && !disabled && 'on', cur?.danger && 'danger')} onClick={() => setOpen((o) => !o)}>
        {render ? render(cur) : cur?.label}
        <ChevronDown size={13} className="chip-caret" />
      </button>
      {open && !disabled && (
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

export type CtxItem = MenuItem & { onClick?: () => void; children?: CtxItem[]; tag?: ReactNode }

function CtxItems({ items, onPick, sub, onHover }: { items: CtxItem[]; onPick: (it: CtxItem) => void; sub?: number | null; onHover?: (i: number | null, el: HTMLElement) => void }) {
  return (
    <>
      {items.map((it, i) =>
        it.divider ? (
          <div className="pop-div" key={i} />
        ) : (
          <button
            key={i}
            type="button"
            disabled={it.disabled}
            className={cx('pop-item', it.danger && 'danger', it.children && 'has-sub', sub === i && 'sub-on')}
            onMouseEnter={(e) => onHover?.(it.children ? i : null, e.currentTarget)}
            onClick={(e) => (it.children ? onHover?.(i, e.currentTarget) : onPick(it))}
          >
            {it.icon}
            <span className="pop-main">
              <span className="pop-label">{it.label}</span>
              {it.hint && <span className="pop-hint">{it.hint}</span>}
            </span>
            {it.tag}
            {it.children && <ChevronRight size={13} className="pop-caret" />}
          </button>
        )
      )}
    </>
  )
}

/** 子菜单：放在父菜单项右侧，右边放不下就放左侧 */
function SubMenu({ anchor, items, onPick }: { anchor: DOMRect; items: CtxItem[]; onPick: (it: CtxItem) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    let left = anchor.right + 2
    if (left + r.width > window.innerWidth - 8) left = Math.max(8, anchor.left - r.width - 2)
    setPos({ left, top: Math.max(8, Math.min(anchor.top - 6, window.innerHeight - r.height - 8)) })
  }, [anchor, items.length])
  return (
    <div className="pop ctx sub" ref={ref} style={{ left: pos?.left ?? anchor.right + 2, top: pos?.top ?? anchor.top - 6, visibility: pos ? 'visible' : 'hidden' }}>
      <CtxItems items={items} onPick={onPick} />
    </div>
  )
}

/** 任意内容的上下文菜单（右键 / 更多按钮）；菜单项可以带子菜单（children） */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: CtxItem[]; onClose: () => void }) {
  const wrap = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLDivElement>(null)
  useOutside(wrap, onClose)
  const [pos, setPos] = useState({ x, y })
  const [sub, setSub] = useState<{ i: number; rect: DOMRect } | null>(null)
  useEffect(() => {
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    setPos({ x: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), y: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) })
  }, [x, y])
  const pick = (it: CtxItem) => {
    onClose()
    it.onClick?.()
  }
  const subItems = sub ? items[sub.i]?.children : undefined
  return (
    // 子菜单和主菜单放在同一个容器里：点子菜单不算“点到菜单外面”
    <div ref={wrap} style={{ display: 'contents' }}>
      <div className="pop ctx" ref={ref} style={{ left: pos.x, top: pos.y }} onScroll={() => setSub(null)}>
        <CtxItems items={items} onPick={pick} sub={sub?.i ?? null} onHover={(i, el) => setSub(i === null ? null : (s) => (s?.i === i ? s : { i, rect: el.getBoundingClientRect() }))} />
      </div>
      {sub && subItems && <SubMenu key={sub.i} anchor={sub.rect} items={subItems} onPick={pick} />}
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
              <button className="icon-btn" onClick={onClose} aria-label="关闭" data-tip="关闭当前窗口（Esc）">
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

export function Toggle({ on, onChange, disabled, label, tip }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string; tip?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} data-tip={tip} disabled={disabled} className={cx('toggle', on && 'on')} onClick={() => onChange(!on)}>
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
