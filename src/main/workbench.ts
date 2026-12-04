import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { WORKBENCH_CHANNELS as CH, type TerminalExit, type TerminalOutput, type TerminalSnapshot } from '../shared/terminal'
import type { DirectoryImportPick } from '../shared/directoryImport'
import { openPty, openProgramPty, type TerminalPty } from './terminalPty'
import { assertId, ordinaryPath, WorkbenchStore } from './workbenchStore'
import { CHAT_CHANNELS as CHAT, type ChatState, type ClaudeTurn } from '../shared/chat'
import { ChatStore } from './chatStore'
import { ChatScreen } from './chatScreen'
import { chatEnvironment, resolveChatProgram, validateChatText } from './chatProgram'
import { ArtifactTracker } from './artifactTracker'
import { claudeEnvironment, discoverClaude, detectClaude } from './claudeDiscovery'
import { getClaudeAuthStatus, startClaudeLogin } from './claudeLogin'
import { ClaudeAdapter } from './claudeAdapter'

const SCROLLBACK_CHARS = 256 * 1024
const OUTPUT_CHUNK_CHARS = 16 * 1024
const INPUT_BYTES = 64 * 1024
const INPUT_BYTES_PER_SECOND = 1024 * 1024
const MAX_RUNNING = 16

type Session = {
  running: boolean
  stopping: boolean
  starting: boolean
  chat: boolean
  mode: 'shell' | 'tool' | 'claude'
  adapter?: NonNullable<ChatState['adapter']>
  claude?: ClaudeAdapter
  login?: { stop(): void }
  startingWork?: Promise<unknown>
  turn?: ClaudeTurn // Last accepted submit survives process/adapter and login lifecycle changes.
  turnActive?: boolean
  turnText?: string
  turnFailed?: boolean
  authWork?: Promise<void>
  authGeneration?: number
  screen?: ChatScreen
  finalizing?: Promise<void>
  sending: boolean
  pty?: TerminalPty
  buffer: string
  seq: number
  generation: number
  inputAt: number
  inputBytes: number
  exited: Set<() => void>
}

function dimensions(cols: unknown, rows: unknown): [number, number] {
  if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 500 || rows < 1 || rows > 300 || cols * rows > 100_000) throw new Error('终端尺寸无效（列 1–500，行 1–300，最多 100000 格）。')
  return [cols, rows]
}

let owner: Workbench | null = null
let quitRequest: Promise<boolean> | null = null
let quitApproved = false
let extrasExit: { confirm: () => Promise<boolean>; resume: () => void; shutdown: () => void } | null = null
export function setWorkbenchExtrasExit(hooks: NonNullable<typeof extrasExit>): void { extrasExit = hooks }
export const isWorkbenchQuitting = () => quitRequest !== null || quitApproved
export const isWorkbenchQuitApproved = () => quitApproved

/** Extras/updater must perform install preparation inside this coordinator, NOT call app.quit twice.
 * It asks once before preparing installation; false/throw keeps the app and terminals intact.
 * A dry-run preparation must return false. There are no further dialogs after successful preparation.
 */
export function requestWorkbenchQuit(prepare?: () => Promise<boolean>): Promise<boolean> {
  if (quitApproved) return Promise.resolve(true)
  if (quitRequest) return prepare ? Promise.resolve(false) : quitRequest
  quitRequest = Promise.resolve().then(async () => {
    if (!owner) return false
    if (!await owner.confirmQuit()) return false
    if (extrasExit && !await extrasExit.confirm()) return false
    if (prepare && !await prepare()) return false
    // A successful update helper must not get stuck behind another cancellable question.
    quitApproved = true
    await owner.shutdown()
    app.quit()
    return true
  }).catch((error: unknown) => {
    if (owner && !owner.window.isDestroyed()) void dialog.showMessageBox(owner.window, { type: 'error', title: '无法退出 DeskCode', message: error instanceof Error ? error.message : '退出准备失败，应用和终端已保留。' })
    return false
  }).finally(() => {
    quitRequest = null
    if (!quitApproved) extrasExit?.resume()
  })
  return quitRequest
}

export function shutdownWorkbench(): void {
  void owner?.shutdown().catch(console.warn)
  extrasExit?.shutdown()
}

export class Workbench {
  readonly store = new WorkbenchStore()
  readonly artifacts = new ArtifactTracker()
  private readonly chats = new ChatStore(app.getPath('userData'))
  private readonly sessions = new Map<string, Session>()
  private readonly busyTasks = new Set<string>()
  private activeId: string | null = null
  private readonly ready: Promise<void>
  private shutdownRequest?: Promise<void>
  private importPickerBusy = false

  constructor(readonly window: BrowserWindow, private readonly pageUrl: string, private readonly auditImport: (action: string, detail?: string) => void = () => {}) {
    owner = this
    this.ready = Promise.resolve().then(() => this.store.onboarding(window)).catch(async () => {
      if (!window.isDestroyed()) await dialog.showMessageBox(window, { type: 'error', title: 'DeskCode 数据保护', message: '安全索引初始化未完成', detail: '原有数据均未删除。请确认数据目录可写，必要时先备份后重启。' })
    })
    this.registerIpc()
  }

  private trusted(event: IpcMainInvokeEvent) {
    if (this.window.isDestroyed() || event.sender !== this.window.webContents || event.senderFrame !== this.window.webContents.mainFrame || event.senderFrame.url.split('#')[0] !== this.pageUrl) throw new Error('拒绝非本地工作台主页面的 IPC 请求。')
  }

  private writableTask(id: unknown, allowStarting = false): string {
    const task = this.store.getTask(id)
    if (isWorkbenchQuitting()) throw new Error('正在确认退出，暂不能操作终端。')
    if (this.busyTasks.has(task.id)) throw new Error('该任务正在处理停止或移除请求。')
    if (!allowStarting && this.sessions.get(task.id)?.starting) throw new Error('该任务正在准备启动，请稍后重试。')
    return task.id
  }

  private emit(channel: string, data: TerminalOutput | TerminalExit) {
    if (!this.window.isDestroyed() && this.window.webContents.getURL().split('#')[0] === this.pageUrl) this.window.webContents.send(channel, data)
  }

  private session(id: string): Session {
    let session = this.sessions.get(id)
    if (!session) {
      session = { running: false, stopping: false, starting: false, sending: false, chat: false, mode: 'shell', buffer: '', seq: 0, generation: 0, inputAt: 0, inputBytes: 0, exited: new Set() }
      this.sessions.set(id, session)
    }
    return session
  }

  private snapshot(session: Session): TerminalSnapshot {
    return { buffer: session.buffer, running: session.running && !session.stopping, seq: session.seq }
  }

  private trackStart<T>(session: Session, operation: Promise<T>): Promise<T> {
    session.startingWork = operation
    void operation.finally(() => { if (session.startingWork === operation) session.startingWork = undefined }).catch(() => undefined)
    return operation
  }

  private launch(id: string, cols: number, rows: number, tool = false): Promise<TerminalSnapshot> {
    const session = this.session(id)
    if (session.running || session.starting) return Promise.reject(new Error('终端仍在运行或启动中，请先停止或稍后重试。'))
    return this.trackStart(session, this.launchPty(id, cols, rows, tool))
  }

  private async launchPty(id: string, cols: number, rows: number, tool: boolean): Promise<TerminalSnapshot> {
    const cwd = this.store.taskDirectory(id)
    const session = this.session(id)
    if (session.running || session.starting) throw new Error('终端仍在运行或启动中，请先停止或稍后重试。')
    if (this.activeCount() >= MAX_RUNNING) throw new Error('同时运行的终端已达到 16 个，请先停止一个终端。')
    const program = tool ? resolveChatProgram(this.chats.settings()) : null
    session.stopping = false
    session.starting = true // Reserve a slot while the asynchronous baseline is prepared.
    try {
      await session.finalizing
      if (session.stopping || isWorkbenchQuitting() || this.shutdownRequest) throw new Error('启动已取消。')
      await this.artifacts.begin(id, cwd) // Never spawn before the baseline finishes.
      if (session.stopping || isWorkbenchQuitting() || this.shutdownRequest) throw new Error('启动已取消，未启动工具。')
      if (this.store.taskDirectory(id) !== cwd) throw new Error('启动期间工作目录发生变化。')
      this.store.markStarted(id)
      session.buffer = ''
      session.stopping = false
      session.running = true
      session.mode = tool ? 'tool' : 'shell'
      session.adapter = undefined
      session.inputBytes = 0
      session.inputAt = Date.now()
      session.screen = tool ? new ChatScreen(id, this.chats, cols, rows) : undefined
      const generation = ++session.generation
      const onData = (data: string) => {
        if (session.generation !== generation || !session.running || !data) return
        session.screen?.feed(data)
        for (let i = 0; i < data.length;) {
          let end = Math.min(i + OUTPUT_CHUNK_CHARS, data.length)
          if (end < data.length && data.charCodeAt(end - 1) >= 0xd800 && data.charCodeAt(end - 1) <= 0xdbff) end--
          const chunk = data.slice(i, end)
          i = end
          session.buffer = (session.buffer + chunk).slice(-SCROLLBACK_CHARS)
          // Avoid a broken Unicode surrogate at the retained buffer boundary.
          if (/^[\uDC00-\uDFFF]/.test(session.buffer)) session.buffer = session.buffer.slice(1)
          this.emit(CH.output, { id, data: chunk, seq: ++session.seq })
        }
      }
      const onExit = (code: number) => {
        if (session.generation !== generation || !session.running) return
        session.running = false
        session.stopping = false
        session.pty = undefined
        const screen = session.screen
        session.screen = undefined
        session.finalizing = Promise.all([
          screen?.finish(), this.artifacts.finish(id)
        ]).then(() => {
          if (tool) { this.chats.append(id, 'notice', `直属程序已退出（代码 ${Number.isInteger(code) ? code : -1}）。不会自动重启或重放消息。`); this.chats.flush() }
        }).catch((error) => { console.warn('Task final flush failed', error) })
        for (const finish of session.exited) finish()
        session.exited.clear()
        this.emit(CH.exit, { id, code: Number.isInteger(code) ? code : -1 })
      }
      const pty = program
        ? openProgramPty(id, cwd, cols, rows, program.executable, program.args, chatEnvironment(program.executable), onData, onExit)
        : openPty(id, cwd, cols, rows, onData, onExit)
      if (session.running) session.pty = pty
      else pty.kill()
    } catch (error) {
      session.running = false
      session.pty = undefined
      const screen = session.screen
      session.screen = undefined
      session.finalizing = Promise.all([screen?.finish(), this.artifacts.finish(id)]).then(() => undefined).catch(console.warn)
      throw error
    } finally { session.starting = false }
    return this.snapshot(session)
  }

  /** Only user text and completed assistant text cross the persistence boundary.
   * Adapter notices, authorization details and OAuth diagnostics remain ephemeral.
   */
  private claudeText(text: string): string {
    return text
      .replace(/https?:\/\/[^\s<>"']*(?:oauth|authorize|[?&](?:code|state|code_challenge|access_token|refresh_token)=)[^\s<>"']*/gi, '[登录链接已省略]')
      .replace(/\bsk-ant-[a-z0-9_-]+/gi, '[令牌已省略]')
      .replace(/((?:refresh[_-]?token|id[_-]?token|code_verifier)\s*[=:]\s*)[^\s,;]+/gi, '$1[已省略]')
  }

  private failClaudeTurn(session: Session): void {
    if (session.turn?.status === 'working') session.turn.status = 'failed'
  }

  private claudeAction(id: string, action: '请求授权' | '发送允许授权' | '发送拒绝授权' | '取消授权请求' | '需要登录' | '开始登录' | '取消登录' | '登录成功' | '登录未完成' | '停止'): void {
    try { this.chats.append(id, 'notice', `Claude：${action}。`); this.chats.flush() }
    catch {
      const session = this.sessions.get(id)
      if (session) this.failClaudeTurn(session)
      console.warn('Claude action history could not be saved')
    }
  }

  private finishClaudeArtifacts(id: string, session: Session): void {
    const turn = session.turn
    session.finalizing = Promise.resolve(session.finalizing).then(() => this.artifacts.finish(id)).catch((error: unknown) => {
      console.warn('Claude artifact finalization failed', error)
      if (session.turn === turn) this.failClaudeTurn(session)
      if (session.adapter && session.adapter.phase !== 'login' && session.adapter.phase !== 'logging-in') {
        session.adapter.phase = 'error'
        session.adapter.message = '产物索引保存失败；工作文件保留，请检查磁盘后重试。'
      }
    })
  }

  private async startClaude(id: string): Promise<void> {
    const session = this.session(id)
    if (session.running || session.starting || session.login) throw new Error('此任务仍有活动程序，请先停止。')
    if (this.activeCount() >= MAX_RUNNING) throw new Error('同时运行的程序已达到 16 个，请先停止一个。')
    const cwd = this.store.taskDirectory(id)
    const generation = ++session.generation
    session.mode = 'claude'
    session.chat = true
    session.stopping = false
    session.starting = true
    session.turnFailed = false
    session.turnActive = false
    session.turnText = ''
    session.adapter = { phase: 'starting', pending: [], message: '正在准备 Claude…' }
    const current = () => this.sessions.get(id) === session && session.generation === generation
    const check = () => {
      if (!current() || session.stopping || isWorkbenchQuitting() || this.shutdownRequest) throw new Error('Claude 启动已取消；消息未发送。')
      if (this.store.taskDirectory(id) !== cwd) throw new Error('启动期间工作目录发生变化。')
    }
    let baseline = false
    try {
      await session.finalizing
      check()
      const program = await discoverClaude()
      check()
      baseline = true
      await this.artifacts.begin(id, cwd)
      check() // Never spawn before the task-local baseline, or after cancellation.
      this.store.markStarted(id)
      session.running = true
      session.buffer = ''
      const live = () => current() && session.running && !session.stopping
      const checkAuth = () => {
        if (!live() || session.authWork || !session.adapter) return
        this.failClaudeTurn(session)
        session.turnFailed = true
        session.turnActive = false
        session.turnText = ''
        session.adapter = { phase: 'error', pending: [], message: 'Claude 报告结构化认证问题，正在核对本机账号状态；未自动登录或重发。' }
        const authGeneration = session.authGeneration = (session.authGeneration || 0) + 1
        const authCurrent = () => current() && session.authGeneration === authGeneration && !session.stopping && !isWorkbenchQuitting() && !this.shutdownRequest
        const operation = getClaudeAuthStatus(program, cwd).then((status) => {
          if (!authCurrent()) return
          if (status.state !== 'logged-in') {
            // auth status cannot distinguish absent official credentials from a
            // keyless route in user settings. Login is OPTIONAL, never mandatory.
            session.adapter = { phase: 'login', pending: [], message: '未找到可用凭据。如使用 Claude 账号，可明确点击登录；若使用 CC Switch / 第三方供应商，请修复本机服务与凭据配置后点击取消，再从草稿明确重发。不会自动登录或重放。' }
            this.claudeAction(id, '需要登录')
          } else {
            session.adapter = { phase: 'error', pending: [], message: this.claudeText(status.message) + ' 未自动登录或重放，请核对本机供应商路由与凭据。' }
          }
          try { session.claude?.stop() } catch { /* Explicit stop can be retried. */ }
        }).catch(() => {
          if (authCurrent()) {
            session.adapter = { phase: 'login', pending: [], message: 'Claude 未找到凭据，且无法确认本机账号状态。Claude 账号可明确登录；若使用 CC Switch，请修复本机供应商配置后点击取消并从草稿重发。不会自动登录或重放。' }
            this.claudeAction(id, '需要登录')
          }
        }).finally(() => { if (session.authWork === operation) session.authWork = undefined })
        session.authWork = operation
      }
      const adapter = new ClaudeAdapter({
        program, cwd, env: claudeEnvironment(program.executable, cwd),
        onText: (text) => {
          if (live() && session.turnActive && session.adapter?.phase !== 'login' && typeof text === 'string') {
            session.turnText = ((session.turnText || '') + text).slice(-SCROLLBACK_CHARS)
          }
        },
        onPermission: (request) => {
          if (!live() || !session.turnActive || !session.adapter || (session.adapter.phase !== 'working' && session.adapter.phase !== 'permission')) return
          if (!request || typeof request.id !== 'string' || !request.id || request.id.length > 512 || typeof request.tool !== 'string' || typeof request.detail !== 'string') return
          if (session.adapter.pending.some((item) => item.id === request.id)) return
          if (session.adapter.pending.length >= 64) {
            session.adapter.message = '待授权请求过多，请停止任务后检查。'
            return
          }
          session.adapter.pending.push({ id: request.id, tool: request.tool.slice(0, 200), detail: this.claudeText(request.detail).slice(0, 8192) })
          this.claudeAction(id, '请求授权')
          session.adapter.phase = 'permission'
          session.adapter.message = 'Claude 正在等待你明确允许或拒绝工具请求。'
        },
        onPermissionEnd: (requestId) => {
          if (!live() || !session.adapter) return
          if (session.adapter.pending.some((item) => item.id === requestId)) this.claudeAction(id, '取消授权请求')
          session.adapter.pending = session.adapter.pending.filter((item) => item.id !== requestId)
          if (session.turnActive && (session.adapter.phase === 'working' || session.adapter.phase === 'permission')) {
            session.adapter.phase = session.adapter.pending.length ? 'permission' : 'working'
            session.adapter.message = undefined
          }
        },
        onLogin: () => {
          checkAuth() // no_credential still may refer to a third-party provider route.
        },
        onNotice: (message) => {
          if (!live() || !session.adapter || session.adapter.phase === 'login') return
          // Adapter notices are generated by trusted protocol code, not scraped TUI text.
          // Its supplier 401/403/billing classification is authoritative: retain the
          // safe actionable text and do not perform a second auth probe or infer logout.
          // CLI close can emit these generic diagnostics after a concrete failure.
          if (session.turnFailed && session.adapter.message && /^(?:Claude 进程已退出，当前轮次未正常完成。|Claude 输出在完整协议消息前中断。)/.test(message)) return
          const failed = !/审批已超时|已拒绝(?:需要)?额外问答|已拒绝工具请求|显示上限/.test(message)
          if (failed) {
            this.failClaudeTurn(session)
            session.turnFailed = true
            session.adapter.phase = 'error'
            session.adapter.pending = []
          }
          session.adapter.message = this.claudeText(message).slice(0, 2048)
        },
        onTurnEnd: () => {
          if (!live() || !session.turnActive || !session.adapter || session.adapter.phase === 'login') return
          session.turnActive = false
          const text = session.turnText || ''
          session.turnText = ''
          session.adapter.pending = []
          try {
            if (!session.turnFailed && text.trim()) this.chats.append(id, 'output', this.claudeText(text))
            this.chats.flush()
            session.adapter.phase = session.turnFailed ? 'error' : 'ready'
            if (!session.turnFailed) session.adapter.message = undefined
            if (session.turn?.status === 'working') session.turn.status = session.turnFailed ? 'failed' : 'succeeded'
          } catch {
            this.failClaudeTurn(session)
            session.adapter.phase = 'error'
            session.adapter.message = '聊天记录保存失败；请检查磁盘后再发送。'
          }
          // End-of-turn is NOT process exit. Keep the same adapter alive.
          this.finishClaudeArtifacts(id, session)
        },
        onExit: (code) => {
          if (!current() || !session.running) return
          const stopped = session.stopping
          this.failClaudeTurn(session)
          session.running = false
          session.stopping = false
          session.claude = undefined
          session.turnActive = false
          session.turnText = '' // Incomplete/tool/login output is never committed as a final reply.
          if (session.adapter) {
            if (session.adapter.pending.length) this.claudeAction(id, '取消授权请求')
            session.adapter.pending = []
            if (session.adapter.phase !== 'login' && session.adapter.phase !== 'logging-in') {
              session.adapter.phase = stopped ? 'idle' : session.turnFailed || code !== 0 ? 'error' : 'idle'
              if (stopped) session.adapter.message = 'Claude 已停止；未自动重放消息。'
              else if (!session.turnFailed) session.adapter.message = code === 0 ? 'Claude 已退出；可明确发送新消息。' : 'Claude 进程异常退出；请检查后明确重试，不会自动重放。'
            }
          }
          this.finishClaudeArtifacts(id, session)
          for (const finish of session.exited) finish()
          session.exited.clear()
          this.emit(CH.exit, { id, code: Number.isInteger(code) ? code : -1 })
        }
      })
      if (live()) {
        session.claude = adapter
        if (session.adapter?.phase === 'login') adapter.stop()
        else if (session.adapter?.phase === 'starting') { session.adapter.phase = 'ready'; session.adapter.message = undefined }
      } else adapter.stop()
    } catch (error) {
      this.failClaudeTurn(session)
      session.running = false
      session.claude = undefined
      session.turnActive = false
      session.turnText = ''
      if (session.adapter) session.adapter = { phase: session.stopping ? 'idle' : 'error', pending: [], message: session.stopping ? '启动已取消；消息未发送。' : '无法启动 Claude。请检查安装与登录状态后明确重试。' }
      if (baseline) this.finishClaudeArtifacts(id, session)
      throw new Error(session.adapter?.message || '无法启动 Claude。')
    } finally { session.starting = false }
  }

  private async submitClaude(id: string, text: string): Promise<void> {
    const session = this.session(id)
    this.chats.assertWritable()
    if (session.sending || session.starting || session.stopping) throw new Error('上一条消息正在准备或提交，请稍后重试。')
    if (session.authWork) throw new Error('正在核对本机认证状态，请稍后明确重试或停止。')
    if (session.login || session.adapter?.phase === 'login' || session.adapter?.phase === 'logging-in') throw new Error('请先完成登录；登录后需明确从草稿重发。')
    if (session.running && session.mode !== 'claude') throw new Error('此任务仍有高级终端程序，请明确停止；不会发送到 shell 或自定义程序。')
    if (session.running && session.adapter?.phase !== 'ready') throw new Error('Claude 正在工作、等待授权或处于错误状态，请先处理或停止。')
    session.chat = true
    this.activeId = id
    session.sending = true // Reserve before discovery, scans or any other await.
    try {
      if (!session.running) await this.trackStart(session, this.startClaude(id))
      else {
        const generation = session.generation
        await session.finalizing
        if (!session.running || session.stopping || session.generation !== generation || isWorkbenchQuitting() || this.shutdownRequest) throw new Error('任务已停止，消息未发送。')
        await this.artifacts.begin(id, this.store.taskDirectory(id))
        if (!session.running || session.stopping || session.generation !== generation) throw new Error('任务已停止，消息未发送。')
      }
      if (!session.claude || !session.running || session.stopping || session.authWork || session.adapter?.phase !== 'ready' || isWorkbenchQuitting() || this.shutdownRequest || this.busyTasks.has(id)) throw new Error('Claude 未就绪，消息未发送；不会自动重放。')
      session.turnText = ''
      session.turnActive = true
      session.turnFailed = false
      session.adapter.phase = 'working'
      session.adapter.message = undefined
      // Allocate only after all readiness/cancellation guards. The fallback id also
      // identifies an accepted submit whose user history cannot be appended.
      session.turn = { id: randomUUID(), status: 'working' }
      session.turn.id = this.chats.append(id, 'user', this.claudeText(text))
      this.chats.flush()
      session.claude.send(text)
    } catch (error) {
      if (session.turnActive && session.adapter) {
        this.failClaudeTurn(session)
        session.turnActive = false
        session.turnText = ''
        session.adapter.phase = 'error'
        session.adapter.pending = []
        session.adapter.message = '消息未能完成提交；请检查后从草稿明确重试。'
      }
      throw new Error(session.adapter?.message || 'Claude 消息未提交；请明确重试，不会自动重放。')
    } finally { session.sending = false }
  }

  private async stopClaude(id: string, preserveLogin = false): Promise<void> {
    const session = this.session(id)
    this.failClaudeTurn(session)
    const login = session.login
    if (!preserveLogin && !login && (session.adapter?.phase === 'login' || session.adapter?.phase === 'logging-in')) this.claudeAction(id, '取消登录')
    if (login) {
      ++session.generation // Ignore late OAuth completion, including synchronous stop callbacks.
      session.login = undefined
      if (session.adapter) session.adapter = { phase: preserveLogin ? 'login' : 'idle', pending: [], message: '登录已取消；不会自动发送草稿。' }
      this.claudeAction(id, '取消登录')
      login.stop()
    }
    if (!session.running || !session.claude) {
      if (!preserveLogin && session.adapter) session.adapter = { phase: 'idle', pending: [], message: 'Claude 已停止；不会自动发送或重放草稿。' }
      await session.finalizing
      return
    }
    const adapter = session.claude
    session.stopping = true
    session.turnActive = false
    session.turnText = ''
    if (session.adapter) {
      if (session.adapter.pending.length) this.claudeAction(id, '取消授权请求')
      session.adapter.pending = []
      if (!preserveLogin) { session.adapter.phase = 'idle'; session.adapter.message = '正在停止 Claude…' }
    }
    if (!preserveLogin) this.claudeAction(id, '停止')
    await new Promise<void>((resolve, reject) => {
      const finish = () => { clearTimeout(timer); session.exited.delete(finish); resolve() }
      const timer = setTimeout(() => {
        session.exited.delete(finish)
        reject(new Error('Claude 尚未退出；未创建第二个进程或移除记录，请稍后重试停止。'))
      }, 5000)
      session.exited.add(finish)
      try { adapter.stop() } catch (error) { clearTimeout(timer); session.exited.delete(finish); reject(error) }
    })
    await session.finalizing
  }

  private async loginClaude(id: string): Promise<void> {
    const session = this.session(id)
    if (session.mode !== 'claude' || session.adapter?.phase !== 'login' || session.login || session.starting || session.stopping) throw new Error('此任务没有可处理的登录请求。')
    if ([...this.sessions.values()].some((item) => item.login || item.adapter?.phase === 'logging-in')) throw new Error('已有登录流程进行中，请先完成或取消。')
    if (this.activeCount() >= MAX_RUNNING && !session.running) throw new Error('活动程序过多，请先停止一个。')
    session.starting = true
    session.stopping = false
    session.adapter = { phase: 'logging-in', pending: [], message: '正在打开 Claude 原生登录；DeskCode 不读取凭据。' }
    try {
      await this.stopClaude(id, true)
      if (session.stopping || isWorkbenchQuitting() || this.shutdownRequest) throw new Error('登录已取消。')
      const generation = ++session.generation
      const program = await discoverClaude()
      if (session.stopping || session.generation !== generation || isWorkbenchQuitting() || this.shutdownRequest) throw new Error('登录已取消。')
      const cwd = this.store.taskDirectory(id)
      this.claudeAction(id, '开始登录')
      let completed = false
      const login = startClaudeLogin(program, cwd, (success, message) => {
        completed = true
        if (this.sessions.get(id) !== session || session.generation !== generation || session.stopping) return
        session.login = undefined
        this.claudeAction(id, success ? '登录成功' : '登录未完成')
        session.adapter = { phase: success ? 'idle' : 'login', pending: [], message: this.claudeText(message).slice(0, 2048) + (success ? ' 请从草稿明确重发；未自动提交任何消息。' : ' 未发送草稿。') }
      })
      if (!completed && !session.stopping && session.generation === generation) session.login = login
      else if (!completed) login.stop()
    } catch (error) {
      session.adapter = { phase: session.stopping ? 'idle' : 'login', pending: [], message: session.stopping ? '登录已取消；未发送草稿。' : '无法完成登录；请检查 Claude 安装后明确重试。' }
      throw new Error(session.adapter.message)
    } finally { session.starting = false }
  }

  private async stopSession(id: string): Promise<void> {
    const session = this.session(id)
    this.failClaudeTurn(session)
    const authWork = session.authWork
    session.authGeneration = (session.authGeneration || 0) + 1 // Fence late auth-status results immediately.
    if (session.starting) {
      session.stopping = true // Fence discovery/baseline continuations before waiting for them.
      if (session.adapter?.phase === 'logging-in') this.claudeAction(id, '取消登录')
      if (session.adapter) { session.adapter.phase = 'idle'; session.adapter.pending = []; session.adapter.message = '启动已取消；不会发送或重放草稿。' }
      await session.startingWork?.catch(() => undefined)
      session.stopping = false
      await session.finalizing
    }
    if (session.mode === 'claude') {
      await this.stopClaude(id)
      await authWork // Auth status has no cancellation API; its helper has a fixed 3s timeout.
      return
    }
    if (!session.running || !session.pty) return
    const pty = session.pty
    const generation = session.generation
    session.stopping = true
    try { await session.screen?.beforeStop() } catch (error) {
      if (session.generation === generation && session.running) session.stopping = false
      throw error
    }
    // A natural exit may have happened while pending terminal writes were drained.
    if (!session.running || session.pty !== pty || session.generation !== generation) { await session.finalizing; return }
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const finish = () => { clearTimeout(timer); session.exited.delete(finish); resolve() }
      timer = setTimeout(() => {
        session.exited.delete(finish)
        reject(new Error('终端尚未退出，未移除记录或创建第二个进程。请稍后重试。'))
      }, 5000)
      session.exited.add(finish)
      try { pty.kill() } catch (error) {
        clearTimeout(timer)
        session.exited.delete(finish)
        session.stopping = false
        reject(error)
      }
    })
    await session.finalizing
  }

  activeCount(): number { return [...this.sessions.values()].filter((s) => s.running || s.starting || !!s.login || !!s.authWork).length }

  getDirectories(): { projectPath: string | null; cwd: string | null } {
    if (!this.activeId) return { projectPath: null, cwd: null }
    try {
      const task = this.store.getTask(this.activeId)
      const cwd = this.store.taskDirectory(task.id)
      return { projectPath: this.store.getProject(task.projectId).path, cwd }
    } catch { return { projectPath: null, cwd: null } }
  }

  async confirmQuit(): Promise<boolean> {
    await this.ready
    const live = [...this.sessions].filter(([, session]) => session.running || session.starting || session.login || session.authWork)
    if (!live.length) return true
    if (this.window.isDestroyed()) return false
    if (this.window.isMinimized()) this.window.restore()
    this.window.show()
    const result = await dialog.showMessageBox(this.window, {
      type: 'warning', title: '关闭 DeskCode？', message: `还有 ${live.length} 个活动终端`,
      detail: live.slice(0, 8).map(([id]) => `· ${this.store.getTask(id).title}`).join('\n') + '\n\n关闭会停止活动工具/终端并保存本地聊天与产物索引。原生终端滚屏和键盘输入不写入磁盘；下次不会自动启动或重放消息。项目目录与工作文件保留。',
      buttons: ['取消', '停止终端并关闭'], defaultId: 0, cancelId: 0, noLink: true
    })
    return result.response === 1
  }

  shutdown(): Promise<void> {
    return this.shutdownRequest ||= (async () => {
      await Promise.allSettled([...this.sessions.keys()].map((id) => this.stopSession(id)))
      await Promise.allSettled([...this.sessions.values()].map((session) => session.finalizing))
      try { this.chats.flush() } catch (error) { console.warn(error) }
      try { await this.artifacts.dispose() } catch (error) { console.warn(error) }
    })()
  }

  private async chatState(id: string): Promise<ChatState> {
    const session = this.session(id)
    // Structured polling never starts/discovers a process, scans files or flushes disk.
    if (session.adapter) return {
      running: session.running && !session.stopping && session.mode === 'claude',
      entries: this.chats.entries(id),
      adapter: { ...session.adapter, pending: session.adapter.pending.map((request) => ({ ...request })), turn: session.turn ? { ...session.turn } : undefined }
    }
    await session.screen?.flush()
    if (!session.running) await session.finalizing
    return {
      running: session.running && !session.stopping && session.mode === 'tool', entries: this.chats.entries(id),
      ...(session.turn ? { adapter: { phase: 'idle' as const, pending: [], turn: { ...session.turn } } } : {})
    }
  }

  private registerIpc() {
    const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, ...args: unknown[]) => {
        this.trusted(event)
        await this.ready
        this.trusted(event)
        if (isWorkbenchQuitting() && channel !== CH.list) throw new Error('应用正在确认退出，请稍后重试。')
        return fn(...args)
      })
    }
    handle(CHAT.detect, () => detectClaude())
    handle(CHAT.submit, (value, rawText) => this.submitClaude(this.writableTask(value), validateChatText(rawText)))
    handle(CHAT.decide, (value, requestId, allow) => {
      const id = this.writableTask(value)
      if (typeof requestId !== 'string' || !requestId || requestId.length > 512 || typeof allow !== 'boolean') throw new Error('授权操作无效。')
      const session = this.session(id)
      const state = session.adapter
      if (session.mode !== 'claude' || !session.running || session.stopping || !session.claude || !session.turnActive || state?.phase !== 'permission') throw new Error('此任务没有仍有效的授权请求。')
      const index = state.pending.findIndex((request) => request.id === requestId)
      if (index < 0) throw new Error('授权请求已结束、已处理或不属于此任务。')
      // Remove BEFORE calling into the adapter, preventing double-clicks and sync callbacks.
      state.pending.splice(index, 1)
      state.phase = state.pending.length ? 'permission' : 'working'
      state.message = undefined
      try {
        session.claude.decide(requestId, allow)
        this.claudeAction(id, allow ? '发送允许授权' : '发送拒绝授权')
      } catch {
        this.failClaudeTurn(session)
        state.phase = 'error'
        state.pending = []
        state.message = '授权响应未能提交；请停止任务后检查，不会自动允许或重试。'
        throw new Error(state.message)
      }
    })
    handle(CHAT.login, (value) => {
      const id = this.writableTask(value)
      return this.trackStart(this.session(id), this.loginClaude(id))
    })
    handle(CHAT.cancelLogin, async (value) => {
      const id = this.writableTask(value, true)
      const session = this.session(id)
      if (session.adapter?.phase !== 'login' && session.adapter?.phase !== 'logging-in' && !session.login) throw new Error('此任务没有进行中的登录。')
      this.busyTasks.add(id)
      try { await this.stopSession(id) } finally { this.busyTasks.delete(id) }
    })
    handle(CHAT.attention, () => [...this.sessions].flatMap<{ id: string; count: number; kind: 'permission' | 'login' }>(([id, session]) => {
      if (session.stopping || !session.adapter) return []
      if (session.adapter.phase === 'login') return [{ id, count: 1, kind: 'login' as const }]
      if (session.running && session.turnActive && session.adapter.phase === 'permission' && session.adapter.pending.length) return [{ id, count: session.adapter.pending.length, kind: 'permission' as const }]
      return []
    }))
    handle(CHAT.settings, () => this.chats.settings())
    handle(CHAT.configure, (executable, args) => {
      const program = resolveChatProgram({ executable: executable as string, args: args as string[] })
      this.chats.configure(program)
    })
    handle(CHAT.select, (value) => {
      const id = this.store.getTask(value).id
      this.activeId = id
      this.session(id).chat = true
      return this.chatState(id)
    })
    handle(CHAT.state, (value) => this.chatState(this.store.getTask(value).id))
    handle(CHAT.start, async (value) => {
      const id = this.writableTask(value)
      const session = this.session(id)
      session.chat = true
      this.activeId = id
      if (session.login) throw new Error('请先取消此任务进行中的登录。')
      if (session.running && session.mode === 'tool' && !session.stopping) return this.chatState(id)
      if (session.running) throw new Error('此任务还有旧终端进程，请先明确停止，再启动直属工具。')
      await this.launch(id, 100, 30, true)
      return this.chatState(id)
    })
    handle(CHAT.send, async (value, rawText) => {
      const id = this.writableTask(value)
      const text = validateChatText(rawText)
      const session = this.session(id)
      this.chats.assertWritable()
      if (!session.running || session.stopping || !session.pty || session.mode !== 'tool') throw new Error('直属工具未运行或已经退出；消息未发送。请明确启动工具，不会自动重启或发送到 shell。')
      if (session.sending) throw new Error('上一条消息仍在提交，请稍后重试。')
      const now = Date.now()
      if (now - session.inputAt >= 1000) { session.inputAt = now; session.inputBytes = 0 }
      session.inputBytes += Buffer.byteLength(text, 'utf8')
      if (session.inputBytes > INPUT_BYTES_PER_SECOND) throw new Error('消息发送过快，请稍后重试。')
      session.sending = true
      const pty = session.pty
      const generation = session.generation
      try {
        await session.screen?.beforeMessage()
        const pasted = session.screen?.bracketedPaste === true
        if (text.includes('\n') && !pasted) throw new Error('该工具尚未启用 bracketed paste，不能安全把多行需求作为一次消息。请改为单行，或在原生终端手动操作；不会把多行逐条当作命令/审批发送。')
        if (!session.running || session.stopping || session.generation !== generation) throw new Error('工具已退出，消息未发送。')
        pty.write(pasted ? `\x1b[200~${text}\x1b[201~` : text)
        this.chats.append(id, 'user', text)
        // Separate paste and explicit submit, giving readline/TUI a chance to consume paste.
        await new Promise<void>((resolve) => setTimeout(resolve, 40))
        if (!session.running || session.stopping || session.generation !== generation || isWorkbenchQuitting()) throw new Error('程序在粘贴后退出/停止，未提交回车；请查看原生终端。不会重放这条消息。')
        pty.write('\r')
        this.chats.flush()
      } finally { session.sending = false }
    })
    handle(CHAT.search, (q) => this.chats.search(q, new Set(this.store.list().tasks.map((task) => task.id))))
    handle(CHAT.quickTask, (title) => this.store.quickTask(title))
    handle(CH.list, () => this.store.list())
    handle(CH.addProject, async () => {
      const result = await dialog.showOpenDialog(this.window, { title: '选择或新建普通项目文件夹', buttonLabel: '添加项目', properties: ['openDirectory', 'createDirectory'] })
      if (!result.canceled && result.filePaths[0]) this.store.addProject(result.filePaths[0])
    })
    handle(CH.pickDirectoryImport, async (...args) => {
      if (args.length || this.importPickerBusy) throw new Error('请在已打开的系统目录选择窗口中操作。')
      this.importPickerBusy = true
      try {
        const choice = await dialog.showOpenDialog(this.window, { title: '从已有目录导入', buttonLabel: '预览此目录', properties: ['openDirectory', 'noResolveAliases'] })
        if (choice.canceled || choice.filePaths.length !== 1) { this.auditImport('取消选择导入目录'); return null }
        if (this.window.isDestroyed() || isWorkbenchQuitting()) throw new Error('窗口正在关闭，已取消预览。')
        const preview = await this.store.previewDirectoryImport(choice.filePaths[0])
        this.auditImport('预览已有目录', `列出 ${preview.rows.length} 项。`)
        return preview
      } catch (error) { this.auditImport('目录预览未完成'); throw error }
      finally { this.importPickerBusy = false }
    })
    handle(CH.confirmDirectoryImport, async (token, picks) => {
      if (typeof token !== 'string' || !token || token.length > 128 || !Array.isArray(picks) || !picks.length || picks.length > 1200 || !picks.every(p => p && typeof p === 'object' && typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 128 && (p.kind === 'project' || p.kind === 'task') && Object.keys(p).every(k => k === 'id' || k === 'kind'))) throw new Error('导入选择无效，请重新预览。')
      try {
        const result = await this.store.commitDirectoryImport(token, picks as DirectoryImportPick[])
        this.auditImport('确认导入已有目录', `新增 ${result.projectsAdded} 个项目、${result.tasksAdded} 个任务；跳过 ${result.skipped} 项。`)
        return result
      } catch (error) { this.auditImport('目录导入未完成'); throw error }
    })
    handle(CH.cancelDirectoryImport, (token) => {
      if (typeof token !== 'string' || !token || token.length > 128) throw new Error('预览编号无效。')
      this.store.cancelDirectoryImport(token)
      this.auditImport('取消目录导入')
    })
    handle(CH.newTask, (projectId, title, isolated) => this.store.newTask(projectId, title, isolated))
    handle(CH.open, (value, cols, rows) => {
      const id = this.writableTask(value)
      const [c, r] = dimensions(cols, rows)
      this.activeId = id
      const session = this.session(id)
      if (session.running) {
        if (session.stopping) throw new Error('终端正在停止，请稍后重试。')
        session.pty?.resize(c, r)
        void session.screen?.resize(c, r).catch(console.warn)
        return this.snapshot(session)
      }
      // Opening a task or its native pane is always attach-only. Advanced PTY tools
      // require CHAT.start; a default task must never silently become a shell.
      return this.snapshot(session)
    })
    handle(CH.input, (value, data) => {
      const id = this.writableTask(value)
      if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > INPUT_BYTES) throw new Error('单次终端输入不得超过 64 KiB。')
      const session = this.session(id)
      if (!session.running || session.stopping || !session.pty) throw new Error('终端未运行，请明确重启。')
      if (session.sending) throw new Error('聊天消息正在提交，请稍后再使用原生键盘。')
      const now = Date.now()
      if (now - session.inputAt >= 1000) { session.inputAt = now; session.inputBytes = 0 }
      session.inputBytes += Buffer.byteLength(data, 'utf8')
      if (session.inputBytes > INPUT_BYTES_PER_SECOND) throw new Error('终端输入过快，请稍后重试。')
      // Standard xterm device-query replies are not user input. Never interpret approval UI.
      if (data && !/^(?:\x1b\[\??[\d;]*[Rc])+$/.test(data)) session.screen?.nativeInput(data)
      session.pty.write(data)
    })
    handle(CH.resize, (value, cols, rows) => {
      const id = this.writableTask(value)
      const [c, r] = dimensions(cols, rows)
      const session = this.session(id)
      if (session.running && !session.stopping) { session.pty?.resize(c, r); void session.screen?.resize(c, r).catch(console.warn) }
    })
    handle(CH.stop, async (value) => {
      const id = this.writableTask(value, true)
      this.busyTasks.add(id)
      try { this.store.markStarted(id); await this.stopSession(id) } finally { this.busyTasks.delete(id) }
    })
    handle(CH.restart, async (value, cols, rows) => {
      const id = this.writableTask(value, true)
      const [c, r] = dimensions(cols, rows)
      this.activeId = id
      this.busyTasks.add(id)
      try {
        const advanced = this.session(id).mode === 'tool'
        await this.stopSession(id)
        if (isWorkbenchQuitting()) throw new Error('正在退出，未重启终端。')
        return advanced ? await this.launch(id, c, r, true) : this.snapshot(this.session(id))
      } finally { this.busyTasks.delete(id) }
    })
    handle(CH.reveal, async (value) => {
      const cwd = this.store.taskDirectory(value)
      const error = await shell.openPath(cwd)
      if (error) throw new Error(`无法打开工作文件夹：${error}`)
    })
    handle(CH.openFile, async (value) => {
      const cwd = this.store.taskDirectory(value)
      const result = await dialog.showOpenDialog(this.window, {
        title: '手动打开文档或图片（不执行程序或脚本）', defaultPath: cwd, properties: ['openFile'],
        filters: [{ name: '安全文档和图片', extensions: ['txt', 'md', 'csv', 'json', 'log', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp'] }]
      })
      if (result.canceled || !result.filePaths[0]) return
      const file = ordinaryPath(realpathSync(result.filePaths[0]))
      const extension = extname(file).toLowerCase()
      const allowed = new Set(['.txt', '.md', '.csv', '.json', '.log', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp'])
      if (!allowed.has(extension) || basename(file).toLowerCase() === 'settings.json' || /(?:secret|credential|private[-_]key)/i.test(basename(file))) throw new Error('只允许手动打开普通文档或图片，不允许设置、凭据、程序、脚本、快捷方式或网页。')
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.size > 100 * 1024 * 1024) throw new Error('文件不是普通文档或超过 100 MiB。')
        const head = Buffer.alloc(512)
        const bytes = readSync(fd, head, 0, head.length, 0)
        const magic = head.subarray(0, bytes)
        if (magic.subarray(0, 2).toString() === 'MZ' || magic.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || /^\uFEFF?\s*#!/.test(magic.toString('utf8'))) throw new Error('检测到程序或脚本，拒绝执行。')
        const images: Record<string, boolean> = {
          '.pdf': magic.subarray(0, 5).toString() === '%PDF-',
          '.png': magic.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
          '.jpg': magic[0] === 255 && magic[1] === 216 && magic[2] === 255,
          '.jpeg': magic[0] === 255 && magic[1] === 216 && magic[2] === 255,
          '.gif': /^GIF8[79]a/.test(magic.toString('ascii')),
          '.webp': magic.subarray(0, 4).toString() === 'RIFF' && magic.subarray(8, 12).toString() === 'WEBP'
        }
        if (extension in images ? !images[extension] : magic.includes(0)) throw new Error('文件内容与安全类型不匹配。')
      } finally { closeSync(fd) }
      const error = await shell.openPath(file)
      if (error) throw new Error(`无法打开文件：${error}`)
    })
    handle(CH.renameTask, (id, title) => this.store.renameTask(id, title))
    handle(CH.removeTask, async (value) => {
      const id = this.writableTask(value, true)
      this.busyTasks.add(id)
      try {
        if (this.session(id).running || this.session(id).starting || this.session(id).login) {
          const result = await dialog.showMessageBox(this.window, { type: 'warning', title: '移除任务记录？', message: '此任务有活动终端', detail: '确认后会先停止终端，再仅移除工作台记录。工作目录和里面的文件绝不删除。', buttons: ['取消', '停止终端并移除记录'], defaultId: 0, cancelId: 0, noLink: true })
          if (result.response !== 1) return
          await this.stopSession(id)
        }
        if (isWorkbenchQuitting()) throw new Error('正在退出，任务记录未移除。')
        await this.session(id).finalizing
        await this.artifacts.remove(id)
        this.store.removeTask(id)
        this.chats.remove(id)
        this.sessions.delete(id)
        if (this.activeId === id) this.activeId = null
      } finally { this.busyTasks.delete(id) }
    })
    handle(CH.removeProject, (id) => this.store.removeProject(assertId(id)))
  }
}
