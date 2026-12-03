import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { basename, extname } from 'node:path'
import { WORKBENCH_CHANNELS as CH, type TerminalExit, type TerminalOutput, type TerminalSnapshot } from '../shared/terminal'
import { openPty, openProgramPty, type TerminalPty } from './terminalPty'
import { assertId, ordinaryPath, WorkbenchStore } from './workbenchStore'
import { CHAT_CHANNELS as CHAT, type ChatState } from '../shared/chat'
import { ChatStore } from './chatStore'
import { ChatScreen } from './chatScreen'
import { chatEnvironment, resolveChatProgram, validateChatText } from './chatProgram'
import { ArtifactTracker } from './artifactTracker'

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
  mode: 'shell' | 'tool'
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

  constructor(readonly window: BrowserWindow, private readonly pageUrl: string) {
    owner = this
    this.ready = Promise.resolve().then(() => this.store.onboarding(window)).catch(async () => {
      if (!window.isDestroyed()) await dialog.showMessageBox(window, { type: 'error', title: 'DeskCode 数据保护', message: '安全索引初始化未完成', detail: '原有数据均未删除。请确认数据目录可写，必要时先备份后重启。' })
    })
    this.registerIpc()
  }

  private trusted(event: IpcMainInvokeEvent) {
    if (this.window.isDestroyed() || event.sender !== this.window.webContents || event.senderFrame !== this.window.webContents.mainFrame || event.senderFrame.url.split('#')[0] !== this.pageUrl) throw new Error('拒绝非本地工作台主页面的 IPC 请求。')
  }

  private writableTask(id: unknown): string {
    const task = this.store.getTask(id)
    if (isWorkbenchQuitting()) throw new Error('正在确认退出，暂不能操作终端。')
    if (this.busyTasks.has(task.id)) throw new Error('该任务正在处理停止或移除请求。')
    if (this.sessions.get(task.id)?.starting) throw new Error('该任务正在准备启动，请稍后重试。')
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

  private async launch(id: string, cols: number, rows: number, tool = false): Promise<TerminalSnapshot> {
    const cwd = this.store.taskDirectory(id)
    const session = this.session(id)
    if (session.running || session.starting) throw new Error('终端仍在运行或启动中，请先停止或稍后重试。')
    if (this.activeCount() >= MAX_RUNNING) throw new Error('同时运行的终端已达到 16 个，请先停止一个终端。')
    const program = tool ? resolveChatProgram(this.chats.settings()) : null
    session.starting = true // Reserve a slot while the asynchronous baseline is prepared.
    try {
      await session.finalizing
      await this.artifacts.begin(id, cwd) // Never spawn before the baseline finishes.
      if (isWorkbenchQuitting() || this.shutdownRequest) throw new Error('正在退出，未启动工具。')
      if (this.store.taskDirectory(id) !== cwd) throw new Error('启动期间工作目录发生变化。')
      this.store.markStarted(id)
      session.buffer = ''
      session.stopping = false
      session.running = true
      session.mode = tool ? 'tool' : 'shell'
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

  private async stopSession(id: string): Promise<void> {
    const session = this.session(id)
    if (session.starting) throw new Error('终端正在准备启动，请稍后重试停止。')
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

  activeCount(): number { return [...this.sessions.values()].filter((s) => s.running || s.starting).length }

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
    const live = [...this.sessions].filter(([, session]) => session.running || session.starting)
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
    await session.screen?.flush()
    if (!session.running) await session.finalizing
    return { running: session.running && !session.stopping && session.mode === 'tool', entries: this.chats.entries(id) }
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
    handle(CH.list, () => this.store.list())
    handle(CH.addProject, async () => {
      const result = await dialog.showOpenDialog(this.window, { title: '选择或新建普通项目文件夹', buttonLabel: '添加项目', properties: ['openDirectory', 'createDirectory'] })
      if (!result.canceled && result.filePaths[0]) this.store.addProject(result.filePaths[0])
    })
    handle(CH.newTask, (projectId, title, isolated) => this.store.newTask(projectId, title, isolated))
    handle(CH.open, (value, cols, rows) => {
      const id = this.writableTask(value)
      const [c, r] = dimensions(cols, rows)
      this.activeId = id
      const task = this.store.getTask(id)
      const session = this.session(id)
      if (session.running) {
        if (session.stopping) throw new Error('终端正在停止，请稍后重试。')
        session.pty?.resize(c, r)
        void session.screen?.resize(c, r).catch(console.warn)
        return this.snapshot(session)
      }
      if (session.chat) return this.snapshot(session) // Attach-only in chat context, never a shell.
      return task.terminalState === 'ready' ? this.launch(id, c, r) : this.snapshot(session)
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
      const id = this.writableTask(value)
      this.busyTasks.add(id)
      try { this.store.markStarted(id); await this.stopSession(id) } finally { this.busyTasks.delete(id) }
    })
    handle(CH.restart, async (value, cols, rows) => {
      const id = this.writableTask(value)
      const [c, r] = dimensions(cols, rows)
      this.activeId = id
      this.busyTasks.add(id)
      try {
        await this.stopSession(id)
        if (isWorkbenchQuitting()) throw new Error('正在退出，未重启终端。')
        return await this.launch(id, c, r, this.session(id).chat)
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
      const id = this.writableTask(value)
      this.busyTasks.add(id)
      try {
        if (this.session(id).running) {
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
