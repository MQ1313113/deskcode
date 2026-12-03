import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Copy, ClipboardPaste, FolderOpen, FileSearch, RotateCcw, Square, Maximize2, Minimize2, SquareTerminal, X } from 'lucide-react'
import type { Task } from './desk'
import { errorText } from './desk'
import type { TerminalSession } from './terminal'

export function TerminalPane({ task, session, active, expanded, onExpand, onClose, onStarted, onError }: {
  task: Task; session: TerminalSession; active: boolean; expanded: boolean; onExpand: () => void; onClose: () => void; onStarted: () => void; onError: (message: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  useEffect(() => { if (host.current) session.attach(host.current) }, [session])
  useEffect(() => { session.setVisible(active); return () => session.setVisible(false) }, [session, active])
  useEffect(() => { if (!active) setPasteOpen(false) }, [active])
  useEffect(() => {
    if (!pasteOpen) return
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.isComposing) return
      const box = document.querySelector('[data-testid="paste-dialog"]')
      const nodes = Array.from(box?.querySelectorAll<HTMLElement>('textarea, button:not(:disabled)') ?? [])
      const first = nodes[0], last = nodes[nodes.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', trap)
    return () => document.removeEventListener('keydown', trap)
  }, [pasteOpen])
  const busy = state.phase === 'opening', running = state.phase === 'running'
  async function restart() {
    if (!window.confirm('重新启动进程会结束当前程序，使用当前设置启动一个新进程。历史保留，但这不等于恢复模型上下文，也不会自动发送历史或草稿。确认继续？')) return
    await session.restart()
    if (session.getSnapshot().phase === 'running') onStarted()
  }
  return <section className="terminal-pane" hidden={!active} data-testid="terminal-pane" data-task-id={task.id} data-phase={state.phase}>
    <div className="terminal-toolbar"><div className="terminal-label"><SquareTerminal size={15} /><span>原生交互</span><span className={`session-status ${running ? 'running' : ''}`} data-testid="terminal-status">{busy ? '正在连接' : running ? '运行中' : state.phase === 'error' ? '连接失败' : '已停止'}</span></div><div className="terminal-actions">
      <button className="icon-btn" data-testid="terminal-copy" data-tip="复制选中文字 · ⌘C / Ctrl+Shift+C；Ctrl+C 仍可中断程序" aria-label="复制选中文字" onClick={() => void session.copy()}><Copy size={14} /></button><button className="icon-btn" data-testid="terminal-paste" data-tip="显式粘贴；不会自动追加回车，多行或控制字符需你再次确认" aria-label="粘贴" disabled={!running} onClick={() => { setPasteText(''); setPasteOpen(true) }}><ClipboardPaste size={14} /></button><span className="toolbar-separator" />
      <button className="icon-btn" data-testid="task-reveal" data-tip="在系统文件管理器中打开任务工作目录" aria-label="打开任务目录" onClick={() => void Promise.resolve(window.desk.reveal(task.id)).catch(error => onError(errorText(error)))}><FolderOpen size={14} /></button><button className="icon-btn" data-testid="task-open-file" data-tip="主动选择文件并用系统应用打开；图形预览在右侧文件面板" aria-label="用系统应用打开文件" onClick={() => void Promise.resolve(window.desk.openFile(task.id)).catch(error => onError(errorText(error)))}><FileSearch size={14} /></button><span className="toolbar-separator" />
      <button className="icon-btn danger" data-testid="terminal-stop" data-tip="停止本次工具进程；任务历史与文件保留，关闭抽屉则不会停止" aria-label="停止程序" disabled={!running} onClick={() => { if (window.confirm('停止本机工具进程？任务历史与文件会保留，后续重启不等于恢复模型上下文。')) void session.stop() }}><Square size={13} /></button><button className="icon-btn" data-testid="terminal-restart" data-tip="按当前设置重新启动程序；不是恢复模型上下文，不重放旧需求" aria-label="重新启动进程" disabled={busy} onClick={() => void restart()}><RotateCcw size={14} /></button><button className="icon-btn" data-testid="terminal-expand" data-tip={expanded ? '返回聊天布局，程序继续运行' : '展开真实原生界面，便于完成登录与交互'} aria-label={expanded ? '返回聊天布局' : '展开原生交互'} onClick={onExpand}>{expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button><button className="icon-btn" data-testid="native-close" aria-label="收起原生交互" data-tip="仅收起抽屉，不停止本机程序" onClick={onClose}><X size={15} /></button>
    </div></div>
    <div className="terminal-surface" onClick={() => session.focus()}><div ref={host} className="xterm-host" data-testid="terminal-host" aria-label={`${task.title}原生交互终端`} />{busy && <div className="terminal-overlay" role="status"><span className="loading-dot" />正在连接已启动的本机工具…</div>}{state.phase === 'error' && <div className="terminal-error" role="alert"><strong>原生交互未能连接</strong><p>{state.error}</p><button className="btn sm" data-testid="terminal-retry" onClick={() => void session.open()}>重试连接</button></div>}</div>
    {!running && !busy && state.phase !== 'waiting' && state.phase !== 'error' && <div className="stopped-notice" data-testid="terminal-stopped-notice"><span>程序已结束{state.code !== null ? `（退出码 ${state.code}）` : ''}。输出仅供回看；重启不等于恢复模型上下文。</span><button className="btn sm" onClick={() => void restart()}>重新启动进程</button></div>}
    <div className="terminal-footer"><span data-testid="terminal-size">{state.cols} × {state.rows}</span><span>中文输入 · 方向键 / Tab / Esc 可操作 · Ctrl+C 中断</span><span>授权由你亲自确认</span></div>
    {pasteOpen && <div className="modal-mask" onPointerDown={event => { if (event.target === event.currentTarget) { setPasteOpen(false); session.focus() } }}><div className="modal" role="dialog" aria-modal="true" aria-labelledby={`paste-title-${task.id}`} data-testid="paste-dialog" onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); setPasteOpen(false); session.focus() } }}><div className="modal-head"><h2 id={`paste-title-${task.id}`}>粘贴到原生交互</h2></div><div className="modal-body"><p className="form-note">在下面按系统粘贴快捷键，检查内容。不会自动补回车；换行和控制字符会再次确认。</p><textarea className="input paste-input" data-testid="paste-input" autoFocus aria-label="待粘贴的纯文本" placeholder="在这里粘贴文本…" value={pasteText} onChange={event => setPasteText(event.target.value)} /><p className="form-note">只读取你主动粘贴的纯文本，不申请系统剪贴板读取权限。</p></div><div className="modal-foot"><button className="btn" onClick={() => { setPasteOpen(false); session.focus() }}>取消</button><button className="btn primary" data-testid="paste-confirm" disabled={!pasteText || !running} onClick={() => { if (session.pasteText(pasteText)) setPasteOpen(false) }}>原样粘贴</button></div></div></div>}
  </section>
}
