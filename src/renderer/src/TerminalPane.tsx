import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Copy, ClipboardPaste, FolderOpen, FileSearch, RotateCcw, Square, Maximize2, Minimize2, Terminal as TerminalIcon } from 'lucide-react'
import type { Task } from './desk'
import { errorText } from './desk'
import type { TerminalSession } from './terminal'

export function TerminalPane({ task, session, active, expanded, onExpand, onError }: {
  task: Task; session: TerminalSession; active: boolean; expanded: boolean; onExpand: () => void; onError: (message: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  useEffect(() => { if (host.current) session.attach(host.current) }, [session])
  useEffect(() => { session.setVisible(active); return () => session.setVisible(false) }, [session, active])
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
  const busy = state.phase === 'opening'
  const running = state.phase === 'running'
  return <section className="terminal-pane" hidden={!active} data-testid="terminal-pane" data-task-id={task.id} data-phase={state.phase}>
    <div className="terminal-toolbar">
      <div className="terminal-label"><TerminalIcon size={15} /><span>终端</span><span className={`session-status ${running ? 'running' : ''}`} data-testid="terminal-status">{busy ? '正在打开' : running ? '运行中' : state.phase === 'error' ? '打开失败' : '已停止'}</span></div>
      <div className="terminal-actions">
        <button className="icon-btn" data-testid="terminal-copy" data-tip="复制选中文字 · ⌘C / Ctrl+Shift+C；Ctrl+C 仍可中断程序" aria-label="复制选中文字" onClick={() => void session.copy()}><Copy size={15} /></button>
        <button className="icon-btn" data-testid="terminal-paste" data-tip="打开显式粘贴面板；也可在终端按 ⌘V / Ctrl+Shift+V 原样粘贴" aria-label="粘贴" disabled={!running} onClick={() => { setPasteText(''); setPasteOpen(true) }}><ClipboardPaste size={15} /></button>
        <span className="toolbar-separator" />
        <button className="icon-btn" data-testid="task-reveal" data-tip="在系统文件管理器中打开任务目录" aria-label="打开任务目录" onClick={() => void Promise.resolve(window.desk.reveal(task.id)).catch(error => onError(errorText(error)))}><FolderOpen size={15} /></button>
        <button className="icon-btn" data-testid="task-open-file" data-tip="手动选择文件并用系统应用打开；内置预览在右侧工具面板" aria-label="用系统应用打开文件" onClick={() => void Promise.resolve(window.desk.openFile(task.id)).catch(error => onError(errorText(error)))}><FileSearch size={15} /></button>
        <span className="toolbar-separator" />
        <button className="icon-btn danger" data-testid="terminal-stop" data-tip="停止当前终端及其前台程序；任务和文件保留" aria-label="停止终端" disabled={!running} onClick={() => { if (window.confirm('停止当前终端？正在运行的程序将结束，任务与文件会保留。')) void session.stop() }}><Square size={14} /></button>
        <button className="icon-btn" data-testid="terminal-restart" data-tip="清空显示并重新打开终端；不会自动输入任何命令" aria-label="重新打开终端" disabled={busy} onClick={() => { if (!running || window.confirm('重新打开会结束当前程序并清空终端显示，确认继续？')) void session.restart() }}><RotateCcw size={15} /></button>
        <button className="icon-btn" data-testid="terminal-expand" data-tip={expanded ? '退出专注终端，恢复侧栏与工具面板' : '专注终端，临时收起侧栏与工具面板'} aria-label={expanded ? '退出专注终端' : '专注终端'} onClick={onExpand}>{expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>
      </div>
    </div>
    <div className="terminal-surface" onClick={() => session.focus()}>
      <div ref={host} className="xterm-host" data-testid="terminal-host" aria-label={`${task.title}交互终端`} />
      {busy && <div className="terminal-overlay" role="status"><span className="loading-dot" />正在连接本机终端…</div>}
      {state.phase === 'error' && <div className="terminal-error" role="alert"><strong>终端未能打开</strong><p>{state.error}</p><button className="btn sm" data-testid="terminal-retry" onClick={() => void session.open()}>重试打开</button></div>}
    </div>
    {!running && !busy && state.phase !== 'waiting' && state.phase !== 'error' && <div className="stopped-notice" data-testid="terminal-stopped-notice"><span>终端已结束{state.code !== null ? `（退出码 ${state.code}）` : ''}，不会自动恢复。输出仅供回看。</span><button className="btn sm" onClick={() => void session.restart()}>重新打开</button></div>}
    <div className="terminal-footer"><span data-testid="terminal-size">{state.cols} × {state.rows}</span><span>中文使用系统输入法 · Ctrl+C 中断 · 输入 exit 退出 shell</span><span>尺寸自动跟随</span></div>
    {pasteOpen && <div className="modal-mask" onPointerDown={event => { if (event.target === event.currentTarget) { setPasteOpen(false); session.focus() } }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby={`paste-title-${task.id}`} data-testid="paste-dialog" onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); setPasteOpen(false); session.focus() } }}>
        <div className="modal-head"><h2 id={`paste-title-${task.id}`}>粘贴到终端</h2></div>
        <div className="modal-body"><p className="form-note">在下面按系统粘贴快捷键，然后检查内容。不会自动补回车；换行和控制字符会再次确认。</p><textarea className="input paste-input" data-testid="paste-input" autoFocus aria-label="待粘贴的纯文本" placeholder="在这里粘贴文本…" value={pasteText} onChange={event => setPasteText(event.target.value)} /><p className="form-note">只读取你主动粘贴的纯文本，不申请系统剪贴板读取权限。</p></div>
        <div className="modal-foot"><button className="btn" onClick={() => { setPasteOpen(false); session.focus() }}>取消</button><button className="btn primary" data-testid="paste-confirm" disabled={!pasteText || !running} onClick={() => { if (session.pasteText(pasteText)) setPasteOpen(false) }}>原样粘贴到终端</button></div>
      </div>
    </div>}
  </section>
}
