import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, MessageSquare, Play, Settings, SquareTerminal } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ChatState, Task } from './desk'

export function ChatPane({ task, state, loading, error, configured, busy, draft, onDraft, onSend, onStart, onConfigure, onNative, onRetry, searchText, needsCheck, onChecked }: {
  task: Task; state: ChatState | null; loading: boolean; error: string; configured: boolean; busy: boolean; draft: string
  onDraft: (text: string) => void; onSend: () => void; onStart: () => void; onConfigure: () => void; onNative: () => void; onRetry: () => void; searchText: string
  needsCheck: boolean; onChecked: () => void
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [showDown, setShowDown] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const entries = state?.entries ?? []
  useLayoutEffect(() => { follow.current = true; setShowDown(false) }, [task.id])
  useLayoutEffect(() => { if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [entries])
  useEffect(() => {
    if (!searchText || !entries.length || !scroll.current) return
    const needle = searchText.toLocaleLowerCase()
    const match = Array.from(scroll.current.querySelectorAll<HTMLElement>('[data-entry-id]')).find(node => node.textContent?.toLocaleLowerCase().includes(needle))
    if (match) { follow.current = false; setShowDown(true); match.scrollIntoView({ block: 'center' }) }
  }, [searchText, task.id, loading])
  const running = !!state?.running
  return <section className="chat-pane" data-testid="chat-pane" data-task-id={task.id} aria-label="任务对话">
    <div className="chat-scroll" ref={scroll} data-testid="chat-messages" onScroll={() => {
      const node = scroll.current
      if (!node) return
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 65
      setShowDown(!follow.current)
    }}>
      {loading && !state && <div className="chat-loading" role="status">正在读取对话记录…</div>}
      {!loading && !entries.length && <div className="chat-empty" data-testid="chat-empty">
        <div className="chat-empty-icon"><MessageSquare size={26} strokeWidth={1.4} /></div>
        <h2>从一个想法开始</h2>
        <p>描述你想完成的事，回复与文件变更会整理在这里。</p>
        {!configured ? <div className="setup-card" data-testid="chat-setup-required"><strong>首次使用：连接你已有的本机工具</strong><p>只需设置一次可执行程序与参数。DeskCode 不内置模型，也不会把消息发送到普通 shell。</p><button className="btn primary" data-testid="chat-configure" onClick={onConfigure}><Settings size={14} />设置本机工具</button></div> : <div className="chat-start-note"><p>点击开始，或发送第一条消息时启动。只查看历史不会运行程序。</p><button className="btn" data-testid="chat-empty-start" disabled={busy} onClick={onStart}><Play size={13} />开始</button></div>}
      </div>}
      {entries.map(entry => <article key={entry.id} className={`chat-entry chat-${entry.kind} ${searchText && entry.text.toLocaleLowerCase().includes(searchText.toLocaleLowerCase()) ? 'search-hit' : ''}`} data-entry-id={entry.id} data-entry-kind={entry.kind} data-testid={`chat-entry-${entry.kind}`}>
        {entry.kind === 'notice' ? <div className="chat-notice">{entry.text}</div> : <><div className="chat-entry-head"><span>{entry.kind === 'user' ? '你' : '本机工具'}</span>{entry.at > 0 && <time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>}</div><div className="chat-entry-body">{entry.kind === 'user' ? <p className="user-text">{entry.text}</p> : <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ children }) => <span className="chat-link" title="链接不会自动打开；可选中文字复制">{children}</span>, img: ({ alt }) => <span className="chat-image-label">[图片：{alt || '请在文件面板预览'}]</span> }}>{entry.text}</ReactMarkdown>}</div></>}
      </article>)}
    </div>
    {showDown && <button className="chat-jump" data-testid="chat-scroll-bottom" onClick={() => { follow.current = true; setShowDown(false); if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight }}><ArrowDown size={13} />回到最新</button>}
    {error && <div className="chat-error" role="alert" data-testid="chat-error"><span>{error}</span><button className="btn sm" disabled={busy} onClick={onRetry}>重试读取</button><button className="btn sm ghost" onClick={onConfigure}>检查设置</button></div>}
    <div className="chat-composer-area">
      {!!entries.length && !running && !loading && <div className="context-note" data-testid="chat-context-notice">当前程序未运行。历史仅供回看；重新启动进程不等于恢复模型上下文。</div>}
      {needsCheck && running && <div className="first-check-note" data-testid="chat-first-check"><span>草稿尚未发送。请先在原生交互中完成登录／信任检查，并确认工具可以接收输入。</span><div><button className="btn sm ghost" onClick={onNative}>查看原生交互</button><button className="btn sm" data-testid="chat-ready-confirm" disabled={busy} onClick={onChecked}>我已检查，可以发送</button></div></div>}
      <div className="chat-composer" data-testid="chat-composer">
        <textarea ref={input} data-testid="chat-input" aria-label="消息" placeholder={configured ? '描述任务，或继续提问…' : '先设置本机工具，再发送消息…'} rows={3} value={draft} disabled={busy || loading} onChange={event => onDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); if (draft.trim() && !busy && !loading && !needsCheck) onSend() }
        }} />
        <div className="composer-bottom"><span>{busy ? '正在处理…' : needsCheck ? '先完成原生交互检查' : 'Enter 发送 · Shift+Enter 换行'}</span><button className="send-btn" data-testid="chat-send" aria-label={configured ? '发送消息' : '设置工具后发送'} disabled={!draft.trim() || busy || loading || needsCheck} onClick={onSend}><ArrowUp size={17} /></button></div>
      </div>
      <div className="chat-footnote"><span>需要登录、授权或方向键？在原生交互中亲自操作。</span><button data-testid="chat-native-link" disabled={!running || busy} data-tip="连接已运行的本机工具，不猜测授权状态，也不自动同意" onClick={onNative}><SquareTerminal size={12} />原生交互</button></div>
    </div>
  </section>
}
