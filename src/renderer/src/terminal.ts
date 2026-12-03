import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { DeskBridge, TerminalOutput, TerminalSnapshot } from './desk'
import { errorText } from './desk'
import { OutputGate } from './outputGate'

export interface SessionState {
  phase: 'waiting' | 'opening' | 'running' | 'stopped' | 'error'
  code: number | null
  error: string | null
  cols: number
  rows: number
}

const theme = {
  background: '#14171c', foreground: '#e3e8ef', cursor: '#efb28b', cursorAccent: '#14171c',
  selectionBackground: '#52607888', selectionInactiveBackground: '#43506366',
  black: '#39414e', red: '#f08080', green: '#9acb95', yellow: '#e9c77e',
  blue: '#90b6e8', magenta: '#c4a1df', cyan: '#8acbd4', white: '#d9dfe8',
  brightBlack: '#7b8597', brightRed: '#ffa09a', brightGreen: '#b6e0a6', brightYellow: '#f8dda0',
  brightBlue: '#aacdf7', brightMagenta: '#ddbef4', brightCyan: '#a8e1e6', brightWhite: '#ffffff'
}

/** One xterm instance per deliberately opened task; hiding it never stops the PTY. */
export class TerminalSession {
  readonly terminal: Terminal
  private readonly fitAddon = new FitAddon()
  private readonly gate: OutputGate
  private readonly listeners = new Set<() => void>()
  private resizeObserver?: ResizeObserver
  private frame = 0
  private attached = false
  private disposed = false
  private began = false
  private visible = false
  private operation = 0
  private exitDuringOperation: number | null | undefined
  private state: SessionState = { phase: 'waiting', code: null, error: null, cols: 80, rows: 24 }
  private resizeKey = ''
  private detachPaste?: () => void

  constructor(readonly id: string, private readonly bridge: DeskBridge, private readonly report: (message: string) => void) {
    this.terminal = new Terminal({
      theme, fontSize: 14, lineHeight: 1.22,
      fontFamily: '"Cascadia Mono", "SF Mono", Menlo, Consolas, "Noto Sans Mono CJK SC", monospace',
      cursorBlink: true, cursorStyle: 'block', scrollback: 12000,
      allowProposedApi: false, convertEol: false, screenReaderMode: false,
      rightClickSelectsWord: true, scrollOnUserInput: true, disableStdin: true
    })
    this.terminal.loadAddon(this.fitAddon)
    this.gate = new OutputGate(data => { if (data && !this.disposed) this.terminal.write(data) })
    this.terminal.onData(data => {
      if (this.state.phase !== 'running' || this.disposed) return
      // Only actual terminal input/protocol goes through the fixed preload capability.
      // No commands, initialization snippets or newlines are generated here.
      void Promise.resolve(this.bridge.input(this.id, data)).catch(error => this.report(errorText(error)))
    })
    this.terminal.attachCustomKeyEventHandler(event => {
      const key = event.key.toLowerCase()
      const copy = key === 'c' && ((event.metaKey && !event.ctrlKey) || (event.ctrlKey && (event.shiftKey || this.terminal.hasSelection())))
      const paste = key === 'v' && (event.metaKey || (event.ctrlKey && event.shiftKey))
      if (paste) return false // Let Chromium emit a real paste event; do not request clipboard-read permission.
      if (copy) {
        if (event.type === 'keydown') {
          event.preventDefault()
          void this.copy()
        }
        return false
      }
      // Plain Ctrl+C, Ctrl+D, Tab, arrows and Escape belong to the terminal program.
      return true
    })
  }

  getSnapshot = () => this.state
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private update(patch: Partial<SessionState>) {
    this.state = { ...this.state, ...patch }
    this.terminal.options.disableStdin = this.state.phase !== 'running'
    for (const listener of this.listeners) listener()
  }

  attach(element: HTMLElement) {
    if (this.attached || this.disposed) return
    this.attached = true
    this.terminal.open(element)
    const paste = (event: ClipboardEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      const text = event.clipboardData?.getData('text/plain') ?? ''
      this.pasteText(text)
    }
    // Capture BEFORE xterm's native paste listener so multiline/control confirmation cannot be bypassed.
    element.addEventListener('paste', paste, true)
    this.detachPaste = () => element.removeEventListener('paste', paste, true)
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit())
    this.resizeObserver.observe(element)
    void document.fonts.ready.then(() => this.scheduleFit())
    this.scheduleFit()
  }

  setVisible(visible: boolean) {
    this.visible = visible
    if (visible) this.scheduleFit()
  }

  private scheduleFit() {
    cancelAnimationFrame(this.frame)
    this.frame = requestAnimationFrame(() => {
      if (!this.visible || this.disposed || !this.attached) return
      const element = this.terminal.element
      if (!element || element.clientWidth < 40 || element.clientHeight < 40) return
      this.fitAddon.fit()
      const { cols, rows } = this.terminal
      if (cols < 2 || rows < 1) return
      if (this.state.cols !== cols || this.state.rows !== rows) this.update({ cols, rows })
      if (!this.began) { this.began = true; void this.open() }
      else if (this.state.phase === 'running' && this.resizeKey !== `${cols}:${rows}`) {
        this.resizeKey = `${cols}:${rows}`
        void Promise.resolve(this.bridge.resize(this.id, cols, rows)).catch(error => this.report(errorText(error)))
      }
    })
  }

  private async clearPendingWrites() {
    // xterm.write is asynchronous. A zero-length write is a parser barrier before reset.
    await new Promise<void>(resolve => this.terminal.write('', resolve))
    if (!this.disposed) this.terminal.reset()
  }

  private async connect(restart: boolean) {
    if (this.disposed || this.state.phase === 'opening') return
    this.began = true
    const operation = ++this.operation
    this.gate.begin()
    this.exitDuringOperation = undefined
    this.update({ phase: 'opening', error: null, code: null })
    try {
      await this.clearPendingWrites()
      if (this.disposed || operation !== this.operation) return
      let snapshot: TerminalSnapshot | void
      const chat = this.bridge.chat
      if (!chat) throw new Error('聊天接口未连接；原生交互不会退回普通 shell。')
      if (restart) {
        // stop's reply is an IPC barrier after the old PTY exit event. A restart may otherwise
        // emit that old exit while a new snapshot is being loaded (exit has no generation field).
        await this.bridge.stop(this.id)
        this.exitDuringOperation = undefined
        const settings = await chat.settings()
        if (!settings.executable.trim()) throw new Error('请先设置本机工具的可执行程序，不能启动普通 shell。')
        const started = await chat.start(this.id)
        if (!started.running) throw new Error('本机工具未能启动，请检查设置。')
      } else if (!(await chat.state(this.id)).running) {
        throw new Error('本机工具尚未运行。请回到对话点击开始；原生交互只连接已有程序。')
      }
      // open attaches the already-running program. No fallback shell, generated input or replay.
      await chat.select(this.id)
      snapshot = await this.bridge.open(this.id, this.terminal.cols, this.terminal.rows)
      if (this.disposed || operation !== this.operation) return
      this.gate.snapshot(snapshot)
      const stopped = !snapshot.running || this.exitDuringOperation !== undefined
      this.update({ phase: stopped ? 'stopped' : 'running', code: this.exitDuringOperation ?? null })
      this.resizeKey = `${this.terminal.cols}:${this.terminal.rows}`
      // Resizing while the IPC request is pending must also reach the PTY.
      if (!stopped) await Promise.resolve(this.bridge.resize(this.id, this.terminal.cols, this.terminal.rows)).catch(error => this.report(errorText(error)))
      if (this.visible && !stopped) this.terminal.focus()
    } catch (error) {
      if (this.disposed || operation !== this.operation) return
      this.gate.fail()
      this.update({ phase: 'error', error: errorText(error) })
    }
  }

  open = () => this.connect(false)
  restart = () => this.connect(true)
  async stop() {
    if (this.state.phase !== 'running') return
    try {
      await this.bridge.stop(this.id)
      if (!this.disposed) this.update({ phase: 'stopped' })
    } catch (error) { this.report(errorText(error)) }
  }
  output(event: TerminalOutput) { if (!this.disposed) this.gate.receive(event) }
  exited(code: number | null) {
    if (this.disposed) return
    if (this.state.phase === 'opening') this.exitDuringOperation = code
    else this.update({ phase: 'stopped', code })
  }
  focus() { if (this.visible) this.terminal.focus() }
  async copy() {
    const text = this.terminal.getSelection()
    if (!text) { this.report('请先在终端中拖动选中文字'); return }
    const field = document.createElement('textarea')
    field.value = text
    field.style.cssText = 'position:fixed;left:-10000px;top:0;opacity:0'
    document.body.append(field)
    field.select()
    try {
      if (!document.execCommand('copy')) throw new Error('系统复制不可用')
      this.report('已复制选中文字')
    } catch { this.report('系统复制不可用，请使用系统复制菜单') }
    finally { field.remove(); this.focus() }
  }
  pasteText(text: string): boolean {
    if (this.state.phase !== 'running' || !text) return false
    if (/[\r\n\x00-\x08\x0b-\x1f\x7f]/.test(text) && !window.confirm('粘贴内容包含换行或控制字符，可能直接执行命令。确认原样粘贴？')) return false
    if (this.state.phase !== 'running') return false
    this.terminal.paste(text)
    this.focus()
    return true
  }
  dispose() {
    this.disposed = true
    ++this.operation
    cancelAnimationFrame(this.frame)
    this.resizeObserver?.disconnect()
    this.detachPaste?.()
    this.listeners.clear()
    this.terminal.dispose()
    // No bridge.stop here: a component cleanup/task switch is not a stop request.
  }
}

export class TerminalRegistry {
  private readonly sessions = new Map<string, TerminalSession>()
  private off: (() => void)[] = []
  constructor(private readonly bridge: DeskBridge, private readonly report: (message: string) => void) {}
  listen() {
    if (this.off.length) return
    this.off = [
      this.bridge.onOutput(event => this.sessions.get(event.id)?.output(event)),
      this.bridge.onExit(event => this.sessions.get(event.id)?.exited(event.code))
    ]
  }
  get(id: string) {
    let session = this.sessions.get(id)
    if (!session) { session = new TerminalSession(id, this.bridge, this.report); this.sessions.set(id, session) }
    return session
  }
  peek(id: string) { return this.sessions.get(id) }
  remove(id: string) { this.sessions.get(id)?.dispose(); this.sessions.delete(id) }
  dispose() { for (const off of this.off) off(); this.off = []; for (const session of this.sessions.values()) session.dispose(); this.sessions.clear() }
}
