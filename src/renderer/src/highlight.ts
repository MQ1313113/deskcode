// 基于 CSS Custom Highlight API 的文本高亮：不改 DOM，不影响 React 渲染

export function tokensOf(q: string): string[] {
  return q.toLowerCase().split(/\s+/).filter(Boolean)
}

/** 收集 root 内所有匹配 tokens 的文本区间 */
export function collectRanges(root: Node, tokens: string[], limit = 2000): Range[] {
  const out: Range[] = []
  if (!tokens.length) return out
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => {
      const el = n.parentElement
      if (!el || el.closest('.find-bar, .msg-actions, script, style')) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    }
  })
  for (let n = walker.nextNode(); n && out.length < limit; n = walker.nextNode()) {
    const text = (n.nodeValue ?? '').toLowerCase()
    if (!text) continue
    for (const tok of tokens) {
      let i = text.indexOf(tok)
      while (i >= 0 && out.length < limit) {
        const r = new Range()
        r.setStart(n, i)
        r.setEnd(n, i + tok.length)
        out.push(r)
        i = text.indexOf(tok, i + tok.length)
      }
    }
  }
  out.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b))
  return out
}

const supported = () => typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'

export function setHighlight(name: string, ranges: Range[]) {
  if (!supported()) return
  if (!ranges.length) CSS.highlights.delete(name)
  else CSS.highlights.set(name, new Highlight(...ranges))
}

export function clearHighlight(...names: string[]) {
  if (!supported()) return
  for (const n of names) CSS.highlights.delete(n)
}

/** 把一个区间滚动到滚动容器的中间 */
export function scrollRangeIntoView(scroller: HTMLElement, r: Range) {
  const rect = r.getBoundingClientRect()
  const box = scroller.getBoundingClientRect()
  if (rect.top < box.top + 60 || rect.bottom > box.bottom - 60) scroller.scrollTop += rect.top - box.top - box.height / 2
}
