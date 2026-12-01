import { useEffect } from 'react'

const TIP_ID = 'dc-control-tip'
const HOVER_DELAY = 450
const EDGE = 8

// 只接管明确标注用途的控件。路径、时间等静态信息继续使用原生 title；
// 嵌套的小按钮也不能误取整行或父按钮的说明。
function owner(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  const el = target.closest<HTMLElement>('[data-tip], [title]:not([title=""]), button, a[href], input, select, textarea, [role="button"], [role="switch"]')
  return el?.dataset.tip?.trim() ? el : null
}

/** 整个应用共用一个提示，不为每条历史消息单独注册监听或计时器。 */
export function TooltipLayer() {
  useEffect(() => {
    let anchor: HTMLElement | null = null
    let bubble: HTMLDivElement | null = null
    let timer: number | undefined
    let keyboard = false
    let source: 'pointer' | 'keyboard' | null = null
    const observer = new MutationObserver(refresh)
    const resize = new ResizeObserver(refresh)

    function hide() {
      window.clearTimeout(timer)
      observer.disconnect()
      resize.disconnect()
      if (bubble && anchor) {
        const ids = (anchor.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== TIP_ID)
        if (ids.length) anchor.setAttribute('aria-describedby', ids.join(' '))
        else anchor.removeAttribute('aria-describedby')
      }
      bubble?.remove()
      bubble = null
      anchor = null
      source = null
    }

    function refresh() {
      if (!anchor || !bubble) return
      const text = anchor.dataset.tip?.trim()
      if (!text || !anchor.isConnected || !anchor.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return hide()
      if (bubble.textContent !== text) bubble.textContent = text
      const r = anchor.getBoundingClientRect()
      if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return hide()
      const { width, height } = bubble.getBoundingClientRect()
      const left = Math.max(EDGE, Math.min(r.left + (r.width - width) / 2, innerWidth - width - EDGE))
      const below = r.bottom + EDGE
      const above = r.top - height - EDGE
      const top = below + height <= innerHeight - EDGE || r.top < innerHeight - r.bottom ? below : above
      bubble.style.left = `${Math.round(left)}px`
      bubble.style.top = `${Math.round(Math.max(EDGE, Math.min(top, innerHeight - height - EDGE)))}px`
    }

    function show() {
      if (!anchor?.isConnected || !anchor.dataset.tip?.trim()) return hide()
      bubble = document.createElement('div')
      bubble.id = TIP_ID
      bubble.className = 'control-tip'
      bubble.setAttribute('role', 'tooltip')
      document.body.append(bubble)
      const ids = (anchor.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean)
      anchor.setAttribute('aria-describedby', [...new Set([...ids, TIP_ID])].join(' '))
      // 仅在提示可见时观察这条祖先链，而不是观察整个对话的流式更新。
      for (let el: HTMLElement | null = anchor; el && el !== document.body; el = el.parentElement) {
        observer.observe(el, { childList: true, attributes: true, attributeFilter: ['data-tip', 'hidden', 'style', 'class'] })
      }
      observer.observe(document.body, { childList: true })
      resize.observe(anchor)
      resize.observe(bubble)
      refresh()
    }

    function start(el: HTMLElement | null, mode: 'pointer' | 'keyboard') {
      if (el === anchor && mode === source) return
      hide()
      if (!el) return
      anchor = el
      source = mode
      if (mode === 'keyboard') show()
      else timer = window.setTimeout(show, HOVER_DELAY)
    }

    function over(e: PointerEvent) {
      if (e.pointerType === 'touch' || e.buttons) return
      const el = owner(e.target)
      if (el !== owner(e.relatedTarget)) start(el, 'pointer')
    }
    function out(e: PointerEvent) {
      if (source === 'pointer' && owner(e.relatedTarget) !== anchor) hide()
    }
    function down() { keyboard = false; hide() }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && bubble) {
        // 第一回 Esc 只收提示，第二回仍由原有菜单/弹窗/预览处理。
        e.preventDefault()
        e.stopImmediatePropagation()
      }
      keyboard = true
      if (!['Shift', 'Control', 'Meta', 'Alt'].includes(e.key)) hide()
    }
    function focus(e: FocusEvent) { if (keyboard) start(owner(e.target), 'keyboard') }
    function unfocus() { if (source === 'keyboard') hide() }

    const ac = new AbortController()
    const opts = { capture: true, signal: ac.signal }
    document.addEventListener('pointerover', over, opts)
    document.addEventListener('pointerout', out, opts)
    document.addEventListener('pointerdown', down, opts)
    document.addEventListener('pointercancel', hide, opts)
    document.addEventListener('click', hide, opts)
    document.addEventListener('dragstart', hide, opts)
    document.addEventListener('focusin', focus, opts)
    document.addEventListener('focusout', unfocus, opts)
    document.addEventListener('visibilitychange', hide, opts)
    document.addEventListener('scroll', hide, opts)
    window.addEventListener('keydown', key, opts)
    window.addEventListener('resize', hide, { signal: ac.signal })
    window.addEventListener('blur', hide, { signal: ac.signal })
    return () => { ac.abort(); hide() }
  }, [])
  return null
}
