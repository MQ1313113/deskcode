import { createHash } from 'node:crypto'
import { Terminal } from '@xterm/headless'
import { ChatStore, CHAT_LIMITS, readableText } from './chatStore'

const hash = (text: string) => createHash('sha256').update(text.trim()).digest('hex')
const counts = (rows: string[]) => { const result = new Map<string, number>(); for (const row of rows) result.set(row, (result.get(row) || 0) + 1); return result }

/** Generic screen emulation/diff only. Never infer prompts, readiness or approval decisions. */
export class ChatScreen {
  readonly terminal: Terminal
  private entryId?: string
  private rendered = ''
  private baseline = new Map<string, number>()
  private privacyBaseline = new Set<string>()
  private privateRows = new Set<string>() // Opaque hashes of changed rows during native editing.
  private paused = false
  private closed = false
  private pendingBytes = 0
  private timer?: ReturnType<typeof setTimeout>
  private nativeTimer?: ReturnType<typeof setTimeout>
  private chain: Promise<void> = Promise.resolve()
  private nativeGeneration = 0
  private warned = false
  private lineFeeds = 0
  constructor(private readonly id: string, private readonly store: ChatStore, cols: number, rows: number) {
    this.terminal = new Terminal({ cols, rows, scrollback: 4000, allowProposedApi: true, logLevel: 'off' })
    // No terminal.onData subscription: ONLY visible xterm handles device queries.
    // This reader cannot send keystrokes, acknowledge menus or approve anything.
    const changesBuffer = (params: (number | number[])[]) => params.some((param) => param === 47 || param === 1047 || param === 1049)
    // Observe BEFORE xterm clears the outgoing buffer, including a complete TUI
    // lifetime in one write. Returning false preserves all normal terminal behavior.
    this.terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (this.terminal.buffer.active.type === 'alternate' && changesBuffer(params)) this.seal()
      return false
    })
    this.terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      if (this.terminal.buffer.active.type === 'normal' && changesBuffer(params)) this.seal()
      return false
    })
    // RIS also leaves the alternate buffer, but without a DEC private mode reset.
    this.terminal.parser.registerEscHandler({ final: 'c' }, () => { this.seal(); return false })
    this.terminal.buffer.onBufferChange(() => {
      // The restored normal screen is old output, not a new response. Establish
      // its baseline synchronously, before any footer in the same write is parsed.
      this.baseline = counts(this.rows())
      this.entryId = undefined; this.rendered = ''
    })
    this.terminal.onLineFeed(() => {
      // Capture during a huge plain-output burst, before scrollback could roll away.
      if (++this.lineFeeds % 100 === 0 && this.terminal.buffer.active.type === 'normal' && !this.paused) this.capture()
    })
  }
  get bracketedPaste(): boolean { return this.terminal.modes.bracketedPasteMode }
  private rows(): string[] {
    const buffer = this.terminal.buffer.active
    const result: string[] = []
    let text = ''
    for (let row = Math.max(0, buffer.length - 4000); row < buffer.length; row++) {
      const line = buffer.getLine(row)
      const next = buffer.getLine(row + 1)
      text += line?.translateToString(!next?.isWrapped) || ''
      if (!next?.isWrapped) { result.push(text); text = '' }
    }
    if (text) result.push(text)
    while (result.length && !result[result.length - 1].trim()) result.pop()
    return result
  }
  feed(data: string): void {
    if (this.closed || !data) return
    if (this.pendingBytes + data.length > 1024 * 1024) {
      if (!this.warned) { this.warned = true; this.store.append(this.id, 'notice', '程序输出过快，部分历史采集已跳过；原生终端仍接收输出。') }
      return
    }
    this.pendingBytes += data.length
    this.chain = this.chain.then(() => new Promise<void>((resolve) => {
      this.terminal.write(data, () => { this.pendingBytes -= data.length; if (this.paused) this.rememberPrivateRows(); resolve() })
    })).catch(() => { this.pendingBytes -= data.length })
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.flush().catch(console.warn) }, 350)
      this.timer.unref()
    }
  }
  private rememberPrivateRows(): void {
    for (const row of this.rows()) {
      const digest = hash(row)
      if (row.trim() && !this.privacyBaseline.has(digest)) this.privateRows.add(digest)
    }
    // Bounded privacy metadata; if overwhelmed keep capture paused until an explicit new send.
    if (this.privateRows.size > 8000) this.privateRows = new Set([...this.privateRows].slice(-8000))
  }
  private capture(): void {
    if (this.closed || this.paused) return
    const rows = this.rows()
    const remaining = new Map(this.baseline)
    const novel = rows.filter((row) => {
      const n = remaining.get(row) || 0
      if (n) { remaining.set(row, n - 1); return false }
      return !this.privateRows.has(hash(row))
    })
    let text = readableText(novel.join('\n'))
    // A screen can show a partial update but it must not manufacture any assistant text.
    if (!text.trim() || text === this.rendered) return
    if (!this.entryId) this.entryId = this.store.append(this.id, 'output', text)
    else this.store.replace(this.id, this.entryId, text)
    this.rendered = text
    if (text.length >= CHAT_LIMITS.entryChars - 2048) {
      // Freeze this page, then retain only further new rows on subsequent captures.
      this.baseline = counts(rows)
      this.entryId = undefined; this.rendered = ''
    }
  }
  private seal(): void {
    if (this.closed) return
    if (this.paused) this.rememberPrivateRows()
    else this.capture()
    this.baseline = counts(this.rows())
    this.entryId = undefined; this.rendered = ''
  }
  /** Freeze readable output before requesting process termination. Exit redraws
   * may still be collected, but can never replace a pre-stop history entry.
   */
  async beforeStop(): Promise<void> {
    this.chain = this.chain.then(() => { this.seal(); this.store.flush() })
    await this.chain
  }
  async flush(): Promise<void> { await this.chain; if (this.paused) this.rememberPrivateRows(); else this.capture() }
  /** No native bytes are retained. Text editing establishes a privacy boundary; standard
   * arrows/control keys and Enter alone do not permanently disable tool output.
   */
  nativeInput(data: string): void {
    if (this.nativeTimer) { clearTimeout(this.nativeTimer); this.nativeTimer = undefined }
    const generation = ++this.nativeGeneration
    // Strip protocol/control sequences ONLY to detect whether native input has printable text.
    // This is not a CLI-specific parser and has no approval actions.
    const printable = data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1bO./g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    if (printable) {
      if (!this.paused) { this.privacyBaseline = new Set(this.rows().map(hash)); this.paused = true }
      // Remove the still-editable output entry from further changes, never store keystrokes.
    }
    if (this.paused && /[\r\n]/.test(data)) {
      this.nativeTimer = setTimeout(() => {
        this.nativeTimer = undefined
        if (this.nativeGeneration === generation) void this.resumeBoundary().catch(console.warn)
      }, 180)
      this.nativeTimer.unref()
    }
  }
  private async resumeBoundary(): Promise<void> {
    await this.chain
    if (this.closed) return
    this.rememberPrivateRows()
    this.baseline = counts(this.rows())
    this.entryId = undefined; this.rendered = ''; this.paused = false
  }
  async beforeMessage(): Promise<void> {
    if (this.nativeTimer) { clearTimeout(this.nativeTimer); this.nativeTimer = undefined }
    ++this.nativeGeneration
    await this.flush()
    if (this.paused) this.rememberPrivateRows()
    this.baseline = counts(this.rows())
    this.entryId = undefined; this.rendered = ''; this.paused = false
  }
  async resize(cols: number, rows: number): Promise<void> { await this.chain; if (!this.closed) this.terminal.resize(cols, rows) }
  async finish(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.nativeTimer) { clearTimeout(this.nativeTimer); this.nativeTimer = undefined }
    await this.flush()
    this.closed = true
    this.terminal.dispose()
  }
}
