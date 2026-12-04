import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, LoaderCircle, LogIn, MessageSquare, ShieldCheck, Square, X } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { recoverableMessage, type AdapterPhase, type ChatState, type Task } from './desk'

export const phaseLabels: Record<AdapterPhase, string> = {
  idle: '准备就绪', starting: '正在启动', working: '正在处理', ready: '准备就绪',
  permission: '等待授权', login: '需要登录', 'logging-in': '等待登录完成', error: '需要处理'
}
export const isAdapterOccupied = (state: ChatState | null) => !!state && (
  (!!state.adapter && ['starting', 'working', 'permission', 'login', 'logging-in'].includes(state.adapter.phase)) ||
  (state.running && state.adapter?.phase !== 'ready')
)

export function ChatPane({ task, state, loading, error, available, busy, draft, onDraft, onRestore, onSend, onRetry, onStop, stopping, onDecide, deciding, onLogin, onCancelLogin, loginBusy, cancelBusy, searchText }: {
  task: Task; state: ChatState | null; loading: boolean; error: string; available: boolean; busy: boolean; draft: string
  onDraft: (text: string) => void; onRestore: (turnId: string) => void; onSend: () => void; onRetry: () => void; onStop: () => void; stopping: boolean
  onDecide: (requestId: string, allow: boolean) => void; deciding: Set<string>
  onLogin: () => void; onCancelLogin: () => void; loginBusy: boolean; cancelBusy: boolean; searchText: string
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [showDown, setShowDown] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const adapter = state?.adapter
  // Saved readable history is retained, but never claims to be a structured permission or login request.
  const entries = state?.entries ?? []
  const occupied = isAdapterOccupied(state)
  const canSend = available && !!draft.trim() && !busy && !loading && !occupied && !stopping
  const recovery = recoverableMessage(state)
  const mustStop = !!state?.running && adapter?.phase === 'error'
  const loginVisible = adapter?.phase === 'login' || adapter?.phase === 'logging-in' || loginBusy
  useLayoutEffect(() => { follow.current = true; setShowDown(false); input.current?.focus() }, [task.id])
  useLayoutEffect(() => { if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [state, loginBusy])
  useEffect(() => {
    if (!searchText || !entries.length || !scroll.current) return
    const needle = searchText.toLocaleLowerCase()
    const match = Array.from(scroll.current.querySelectorAll<HTMLElement>('[data-entry-id]')).find(node => node.textContent?.toLocaleLowerCase().includes(needle))
    if (match) { follow.current = false; setShowDown(true); match.scrollIntoView({ block: 'center' }) }
  }, [searchText, task.id, loading])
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
        <p>直接描述想完成的事。发送后自动启动，<br />需要登录或授权时，会在这里提醒你。</p>
      </div>}
      {entries.map(entry => <article key={entry.id} className={`chat-entry chat-${entry.kind} ${searchText && entry.text.toLocaleLowerCase().includes(searchText.toLocaleLowerCase()) ? 'search-hit' : ''}`} data-entry-id={entry.id} data-entry-kind={entry.kind} data-testid={`chat-entry-${entry.kind}`}>
        {entry.kind === 'notice' ? <div className="chat-notice">{entry.text}</div> : <><div className="chat-entry-head"><span>{entry.kind === 'user' ? '你' : '工具输出记录'}</span>{entry.at > 0 && Number.isFinite(new Date(entry.at).getTime()) && <time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</time>}</div><div className="chat-entry-body">{entry.kind === 'user' ? <p className="user-text">{entry.text}</p> : <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{ a: ({ children }) => <span className="chat-link" title="链接不会自动打开；可选中文字复制">{children}</span>, img: ({ alt }) => <span className="chat-image-label">[图片：{alt || '请在文件面板预览'}]</span> }}>{entry.text}</ReactMarkdown>}</div></>}
      </article>)}
      {adapter?.phase === 'permission' && adapter.pending.map(request => <section className="interaction-card approval-card" data-testid="approval-card" data-request-id={request.id} key={request.id} aria-label="工具授权请求">
        <div className="interaction-card-head"><ShieldCheck size={19} /><div><strong>需要你的授权</strong><span>仅此次操作；可以拒绝，不会自动同意。</span></div></div>
        <div className="request-tool">{request.tool || '工具操作'}</div><pre className="request-detail">{request.detail}</pre>
        <div className="interaction-actions"><button className="btn" data-testid="approval-deny" disabled={deciding.has(request.id) || stopping} onClick={() => onDecide(request.id, false)}>拒绝</button><button className="btn primary" data-testid="approval-allow" disabled={deciding.has(request.id) || stopping} onClick={() => onDecide(request.id, true)}>{deciding.has(request.id) ? '处理中…' : '允许此次操作'}</button></div>
      </section>)}
      {loginVisible && <section className="interaction-card login-card" data-testid="login-card" aria-label="本机凭据需要处理">
        <div className="interaction-card-head"><LogIn size={19} /><div><strong>{adapter?.phase === 'logging-in' || loginBusy ? '请完成你选择的账号登录' : '本机凭据需要处理'}</strong><span>使用 Claude 账号可选择官方登录；使用第三方供应商或 CC Switch，请修复本机服务与凭据后取消此提示。无需向对话提供密码或密钥；完成后仍需手动发送。</span></div></div>
        {adapter?.message && <p className="interaction-message">{adapter.message}</p>}
        <div className="interaction-actions"><button className="btn" data-testid="login-cancel" disabled={cancelBusy || stopping} onClick={onCancelLogin}><X size={13} />{cancelBusy ? '正在取消…' : '取消登录提示'}</button><button className="btn primary" data-testid="login-action" disabled={loginBusy || adapter?.phase === 'logging-in' || cancelBusy || stopping} onClick={onLogin}>{loginBusy || adapter?.phase === 'logging-in' ? <><LoaderCircle size={14} className="spin" />等待登录完成</> : <><LogIn size={14} />使用 Claude 账号登录</>}</button></div>
      </section>}
      {adapter?.phase === 'permission' && !adapter.pending.length && <div className="context-note" role="status">正在读取授权请求…如持续无变化，可刷新状态或停止任务。</div>}
      {(adapter?.phase === 'starting' || adapter?.phase === 'working') && <div className="working-note" role="status"><LoaderCircle size={14} className="spin" />{adapter.message || phaseLabels[adapter.phase]}<span>切换任务后仍会继续</span></div>}
    </div>
    {showDown && <button className="chat-jump" data-testid="chat-scroll-bottom" onClick={() => { follow.current = true; setShowDown(false); if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight }}><ArrowDown size={13} />回到最新</button>}
    {(error || adapter?.phase === 'error') && <div className="chat-error" role="alert" data-testid="chat-error"><span>{error || adapter?.message || '任务遇到问题，草稿与已保存记录仍保留。'}{mustStop ? ' 当前进程仍在运行，请先停止；退出后再手动发送，不会自动重试。' : ' 修复问题后可手动发送；刷新状态不会重发消息。'}</span>{mustStop ? <button className="btn sm danger" data-testid="chat-error-stop" disabled={busy || stopping} onClick={onStop}>{stopping ? '正在停止…' : '停止后手动重试'}</button> : <button className="btn sm" data-testid="chat-retry" disabled={busy || stopping} onClick={onRetry}>刷新状态与检测</button>}</div>}
    <div className="chat-composer-area">
      {!available && <div className="context-note">自动模块暂不可用；草稿已保留。请使用上方的“重新检测”。</div>}
      {!!state && !adapter && state.entries.some(entry => entry.kind === 'output') && <div className="context-note" data-testid="chat-legacy-notice">以上是已保存的旧工具历史，仅供回看，不代表自动模式回复。新消息使用自动模式。</div>}
      {recovery && <section className="interaction-card" data-testid="chat-recovery" data-turn-id={recovery.id} aria-label="上条未完成消息">
        <strong>上条消息未完成</strong><p className="context-note">原文已保留，不会自动重发。{draft.length ? '当前草稿不会被覆盖；请先处理草稿，或从下面原文复制所需内容。' : mustStop ? '请先停止仍在运行的进程，再修复配置并手动发送。' : loginVisible ? '处理本机凭据后，再手动发送。' : '可把原文放回输入框，检查后手动发送。'}</p>
        <details><summary>查看上条消息原文</summary><pre className="request-detail" data-testid="chat-recovery-text">{recovery.text}</pre></details>
        <button className="btn sm" data-testid="chat-restore" disabled={draft.length > 0 || busy || loading || stopping} onClick={() => { onRestore(recovery.id); input.current?.focus() }}>把上条消息放回输入框</button>
      </section>}
      <div className="chat-composer" data-testid="chat-composer">
        <textarea ref={input} data-testid="chat-input" aria-label="消息" placeholder="描述任务，或继续提问…" rows={3} value={draft} onChange={event => onDraft(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); if (canSend) onSend() }
        }} />
        <div className="composer-bottom"><span>{busy ? '正在提交…' : occupied ? adapter ? phaseLabels[adapter.phase] : '请先停止当前进程' : 'Enter 发送 · Shift+Enter 换行'}</span><div className="composer-actions">{(state?.running || occupied || busy || loginBusy) && <button className="btn sm ghost danger" data-testid="chat-stop" disabled={stopping} onClick={onStop}><Square size={12} />{stopping ? '正在停止…' : '停止'}</button>}<button className="send-btn" data-testid="chat-send" aria-label="发送消息" disabled={!canSend} onClick={onSend}><ArrowUp size={17} /></button></div></div>
      </div>
      <div className="chat-footnote"><span>自动启动 · 图形授权 · 不自动重放历史消息</span><span>授权由你决定</span></div>
    </div>
  </section>
}
