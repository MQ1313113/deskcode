import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'

export interface ClaudeAdapterOptions {
  program: { executable: string; args: string[] }
  cwd: string
  env: Record<string, string>
  onText: (text: string) => void
  onPermission: (p: { id: string; tool: string; detail: string }) => void
  onPermissionEnd: (id: string) => void
  onLogin: (message: string) => void
  onNotice: (message: string) => void
  onTurnEnd: () => void
  onExit: (code: number) => void
}

type RecordValue = Record<string, unknown>
type Pending = { input: RecordValue; timer: ReturnType<typeof setTimeout> }
const object = (value: unknown): value is RecordValue => !!value && typeof value === 'object' && !Array.isArray(value)
const MAX_LINE = 1024 * 1024
const MAX_TEXT = 128 * 1024
const MAX_DETAIL = 8 * 1024
const MAX_IDS = 8192
// No pass-through flag can replace our transport, resume another task, load a
// project config, persist an allow rule, or enable automatic permission modes.
const RESERVED = /^(?:-p|-c|-r|--(?:print|continue|resume|fork-session|session-id|input-format|output-format|permission.*|allowed-?tools|allowedTools|allow-dangerously.*|dangerously.*|setting-sources|settings|mcp-config|strict-mcp-config|plugin-dir|plugin-url|add-dir|agents|agent|tools|bare|bg|background|cloud|remote-control.*|teleport|from-pr|ide|chrome|no-chrome|debug.*|replay-user-messages|include-partial-messages|forward-subagent-text|no-session-persistence|help|version))(?:=|$)/i
const VALUE_FLAGS = new Set(['--model', '--effort', '--fallback-model', '--max-budget-usd'])

function safeArgs(args: string[]): boolean {
  let index = 0
  // The already-resolved Node + real JS entry form needs a single leading path.
  if (args[0] && /^(?:\/|[A-Za-z]:[\\/])/.test(args[0]) && /\.(?:c?js|mjs)$/i.test(args[0])) index++
  for (; index < args.length; index++) {
    const argument = args[index]
    if (typeof argument !== 'string' || argument.length > 8192 || /[\u0000-\u001f\u007f]/.test(argument) || RESERVED.test(argument)) return false
    const equals = argument.indexOf('=')
    const name = equals < 0 ? argument : argument.slice(0, equals)
    if (!VALUE_FLAGS.has(name)) return false
    const value = equals < 0 ? args[++index] : argument.slice(equals + 1)
    if (!value || value.startsWith('-') || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return false
  }
  return true
}

/** A task owns exactly one native CLI process. No SDK, credential-file reads,
 * HTTP client, shell, permission updates, or automatic authorization live here.
 * CLI-native read-only permissions and existing user/managed allow rules still
 * apply: this is not a sandbox and does not promise a prompt for every tool.
 */
export class ClaudeAdapter {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly options: Pick<ClaudeAdapterOptions, 'onText' | 'onPermission' | 'onPermissionEnd' | 'onLogin' | 'onNotice' | 'onTurnEnd' | 'onExit'>
  private readonly session = randomUUID()
  private readonly secrets: string[]
  private readonly pending = new Map<string, Pending>()
  private readonly requests = new Set<string>()
  private readonly seen = new Set<string>()
  private readonly assistantBlocks = new Map<string, string>()
  private buffer = ''
  private active = false
  private stopping = false
  private closed = false
  private failed = false
  private loginReported = false
  private authReported = false
  private turnText = ''
  private rawVisibleText = ''
  private sanitizedVisibleText = ''
  private turnBytes = 0
  private snapshotBytes = 0
  private limitReported = false
  private terminateTimer?: ReturnType<typeof setTimeout>
  private killTimer?: ReturnType<typeof setTimeout>

  constructor(options: ClaudeAdapterOptions) {
    // Retain callbacks only, not the passed environment/configuration object.
    this.options = { onText: options.onText, onPermission: options.onPermission, onPermissionEnd: options.onPermissionEnd, onLogin: options.onLogin, onNotice: options.onNotice, onTurnEnd: options.onTurnEnd, onExit: options.onExit }
    if (!options.program.executable || !safeArgs(options.program.args)) {
      throw new Error('Claude 参数与隔离 stdio 协议冲突，或含自动授权、会话恢复、额外配置/工具启动选项。请只配置本机 CLI 入口及普通模型参数。')
    }
    // Exact-value redaction needs these strings briefly in task memory. They
    // are never logged/persisted and all references are released on exit.
    this.secrets = Object.entries(options.env)
      .filter(([key, value]) => /(?:key|token|password|passwd|secret|credential|authorization)/i.test(key) && value.length >= 4)
      .map(([, value]) => value).sort((a, b) => b.length - a.length)
    this.child = spawn(options.program.executable, [
      ...options.program.args,
      '--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', 'manual',
      '--setting-sources', 'user', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
      '--no-session-persistence', '--session-id', this.session
    ], {
      cwd: options.cwd, env: { ...options.env }, shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.receive(chunk))
    // stderr is deliberately never forwarded or buffered: it can contain raw
    // credentials, thinking, tool output, prompts, or arbitrary project text.
    this.child.stderr.on('data', () => {})
    this.child.stdin.on('error', () => { if (!this.stopping && !this.closed) this.fail('Claude 标准输入已关闭，当前任务已停止。') })
    this.child.on('error', () => {
      this.failed = true
      this.options.onNotice('无法启动或连接本机 Claude CLI。请检查安装、入口、目录及 stream-json 支持；未更改登录或授权设置。')
      this.finish(1)
    })
    this.child.on('close', (code, signal) => {
      if (this.buffer.trim() && !this.stopping) this.options.onNotice('Claude 输出在完整协议消息前中断。')
      if (!this.stopping && ((code ?? 1) !== 0 || this.active)) this.options.onNotice('Claude 进程已退出，当前轮次未正常完成。请检查 CLI 安装及 CC Switch / 模型服务配置，然后重新发送。')
      this.finish(this.failed ? 1 : code ?? (signal ? 130 : 1))
    })
  }

  send(text: string): void {
    if (this.closed || this.stopping) throw new Error('Claude 任务已停止，请重新创建任务。')
    if (this.active) throw new Error('当前轮次或审批尚未结束，请等待或停止。')
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 32 * 1024 || /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text)) throw new Error('消息应为不含控制字符的非空文本，最多 32 KiB。')
    this.active = true
    this.turnText = ''
    this.rawVisibleText = ''
    this.sanitizedVisibleText = ''
    this.turnBytes = 0
    this.snapshotBytes = 0
    this.limitReported = false
    this.loginReported = false
    this.authReported = false
    this.assistantBlocks.clear()
    this.write({ type: 'user', session_id: this.session, uuid: randomUUID(), message: { role: 'user', content: text }, parent_tool_use_id: null })
  }

  decide(id: string, allow: boolean): void {
    if (this.stopping || this.closed || typeof allow !== 'boolean' || !id.startsWith(this.session + ':')) return
    const requestId = id.slice(this.session.length + 1)
    const pending = this.pending.get(requestId)
    if (!pending) return // stale, canceled, duplicate, or another task's id
    this.endPermission(requestId)
    if (this.stopping || this.closed) return
    this.respond(requestId, allow ? { behavior: 'allow', updatedInput: pending.input } : { behavior: 'deny', message: 'The user denied this tool request.' })
  }

  /** Stop terminates this task, not merely its turn. Callers create a new
   * adapter for a new task. Pending permissions are denied before interrupt. */
  stop(): void {
    if (this.stopping || this.closed) return
    this.stopping = true
    this.denyAll('The user stopped this task.')
    this.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } })
    this.child.stdin.end()
    this.endTurn()
    this.terminateTimer = setTimeout(() => this.signal('SIGTERM'), 250)
    this.killTimer = setTimeout(() => this.signal('SIGKILL'), 1500)
    this.terminateTimer.unref()
    this.killTimer.unref()
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.closed) return
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal)
      else this.child.kill(signal)
    } catch { /* exited concurrently */ }
  }

  private write(message: RecordValue): void {
    if (this.closed || this.child.stdin.destroyed || !this.child.stdin.writable) return
    try { this.child.stdin.write(JSON.stringify(message) + '\n') } catch { this.fail('Claude 协议写入失败，任务已停止。') }
  }

  private receive(chunk: string): void {
    if (this.closed || this.stopping) return
    // Check each line before parsing; no unbounded readline buffer is allocated.
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset)
      const part = chunk.slice(offset, newline < 0 ? undefined : newline)
      if (Buffer.byteLength(this.buffer) + Buffer.byteLength(part) > MAX_LINE) { this.fail('Claude 协议消息超过安全上限，任务已停止。'); return }
      this.buffer += part
      if (newline < 0) return
      const line = this.buffer.trim()
      this.buffer = ''
      offset = newline + 1
      if (!line) continue
      let message: unknown
      try { message = JSON.parse(line) } catch { this.fail('Claude 返回了非 stream-json 输出；未将文本猜测为登录或审批。任务已停止。'); return }
      if (!object(message) || typeof message.type !== 'string') { this.fail('Claude 协议消息结构无效，任务已停止。'); return }
      this.handle(message)
      if (this.stopping) return
    }
  }

  private handle(message: RecordValue): void {
    if (message.type === 'control_request') { this.permission(message); return }
    if (message.type === 'system' && message.subtype === 'init' && typeof message.permissionMode === 'string' && !['default', 'manual', 'plan'].includes(message.permissionMode)) {
      this.fail('Claude 实际启用了非人工权限模式，任务已停止；未继续自动授权。')
      return
    }
    if (message.type === 'control_cancel_request') {
      if (typeof message.request_id !== 'string') { this.fail('Claude 取消交互的结构无效。'); return }
      this.endPermission(message.request_id)
      return
    }
    if (typeof message.uuid === 'string') {
      if (this.seen.has(message.uuid)) return
      if (this.seen.size >= MAX_IDS) { this.fail('Claude 消息数超过单任务安全上限，请新建任务。'); return }
      this.seen.add(message.uuid)
    }
    if (message.type === 'assistant') {
      if (!this.active || message.parent_tool_use_id) return
      if (this.authentication(message)) return
      if (message.is_api_error_message === true || message.error) { this.options.onNotice(this.failureNotice(message)); return }
      if (!object(message.message) || !Array.isArray(message.message.content)) return
      const id = typeof message.message.id === 'string' ? message.message.id : typeof message.uuid === 'string' ? message.uuid : undefined
      if (!id) { this.fail('Claude assistant 消息缺少可去重标识。'); return }
      for (let index = 0; index < message.message.content.length; index++) {
        const block: unknown = message.message.content[index]
        // Never emit thinking, redacted_thinking, signatures, tool input/results,
        // partial stream events, subagent output, or raw protocol metadata.
        if (!object(block) || block.type !== 'text' || typeof block.text !== 'string') continue
        const key = id + ':' + index
        const previous = this.assistantBlocks.get(key) ?? ''
        if (block.text === previous) continue
        if (previous && !block.text.startsWith(previous)) { this.fail('Claude 消息快照发生不一致，已停止以免重复或误显示。'); return }
        this.snapshotBytes += Buffer.byteLength(block.text) - Buffer.byteLength(previous)
        if (this.snapshotBytes > MAX_TEXT * 2) { this.fail('Claude 本轮原始文本超过安全缓存上限，任务已停止。'); return }
        this.assistantBlocks.set(key, block.text)
        this.emitText(block.text.slice(previous.length))
      }
      return
    }
    if (message.type === 'result') {
      if (!this.active) return
      const auth = this.authentication(message)
      if (message.is_error === true || (typeof message.subtype === 'string' && message.subtype !== 'success')) {
        if (!auth && !this.authReported) this.options.onNotice(this.failureNotice(message))
      } else if (!auth && typeof message.result === 'string') {
        // Native result repeats the last visible assistant text, not necessarily
        // all preceding assistant/tool cycles. Use it only when none was emitted.
        if (!this.turnText) this.emitText(message.result)
      }
      this.denyAll('This turn has ended; the permission request is no longer valid.')
      this.endTurn()
      return
    }
    if (message.type === 'auth_status') {
      // Auth progress can carry URLs, authorization codes and raw error strings.
      // A progress event is not evidence of being logged out. Do not forward it.
      return
    }
    if (typeof message.type === 'string' && ['system', 'user', 'stream_event', 'control_response', 'command_lifecycle', 'tool_progress', 'tool_use_summary', 'rate_limit_event', 'prompt_suggestion', 'keep_alive'].includes(message.type)) return
    this.fail('Claude 返回当前聊天界面不支持的结构化交互，任务已安全停止，未执行或自动批准。请调整任务描述后重试。')
  }

  private authentication(message: RecordValue): boolean {
    if (message.api_error === 'no_credential') {
      if (!this.loginReported) { this.loginReported = true; this.options.onLogin('Claude CLI 当前未找到可用凭据。如使用 Claude 官方账号，可点击聊天内「登录 Claude」；如使用 CC Switch / 第三方供应商，请检查当前服务配置后重试，也可以取消。此状态不证明必须官方登录，DeskCode 不收集密码、令牌或验证码。') }
      return true
    }
    if (message.error === 'authentication_failed' || (object(message.error) && message.error.type === 'authentication_error')) {
      if (!this.authReported) {
        this.authReported = true
        this.options.onNotice(message.api_error_status === 401 || message.api_error_status === 403 ? this.failureNotice(message) : 'Claude CLI 报告认证失败，但这不等于本机账号已退出登录。请核对 CC Switch / 当前服务的认证配置；DeskCode 不会自动切换账号或要求重新登录。')
      }
      return true
    }
    return false
  }

  private failureNotice(message: RecordValue): string {
    const status = message.api_error_status
    if (status === 401) return '当前模型服务拒绝了认证请求（401）。请检查 CC Switch / 服务凭据配置；这不表示 Claude 本机账号已退出登录。'
    if (status === 402 || message.api_error_type === 'billing_error') return '当前模型服务报告余额或计费问题。请检查供应商账户额度及 CC Switch 当前服务配置；不需要因此重新登录 Claude 官方账号。'
    if (status === 403) return '当前模型服务拒绝访问（403）。请检查服务权限、模型访问权限及 CC Switch 配置。'
    if (status === 429) return '当前模型服务请求受限（429），可能达到速率或配额上限。请稍后重试或检查服务额度。'
    if (typeof status === 'number' && status >= 500 && status <= 599) return '当前模型服务暂时不可用（5xx）。请稍后重试或检查 CC Switch / 服务状态。'
    if (message.subtype === 'error_max_turns') return 'Claude 达到当前任务的工具轮次上限。请拆分任务后重试。'
    if (message.subtype === 'error_max_budget_usd') return 'Claude 达到当前任务的预算上限，已停止继续请求。'
    return 'Claude 当前轮次未成功完成。请检查 CC Switch / 模型服务配置和可用配额后重试；这不表示账号已退出登录。为保护凭据，未直接展示原始错误。'
  }

  private permission(message: RecordValue): void {
    const id = message.request_id
    const request = message.request
    if (typeof id !== 'string' || !id || id.length > 256 || !object(request)) { this.fail('Claude 权限请求结构无效，已停止。'); return }
    if (this.requests.has(id)) return
    if (this.requests.size >= MAX_IDS) { this.fail('Claude 权限请求数超过安全上限。'); return }
    this.requests.add(id)
    if (request.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Unsupported interactive request; no authorization was granted.' } })
      this.fail('Claude 请求了当前聊天界面不支持的交互，任务已停止；未自动回答或批准。请调整任务后重试。')
      return
    }
    if (!this.active || typeof request.tool_name !== 'string' || !/^[A-Za-z0-9_.:/-]{1,160}$/.test(request.tool_name) || !object(request.input)) {
      this.respond(id, { behavior: 'deny', message: 'Malformed or out-of-turn tool permission request.' })
      this.fail('Claude 工具审批结构无效或不属于当前轮次，已拒绝并停止。')
      return
    }
    if (['AskUserQuestion', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree'].includes(request.tool_name)) {
      this.respond(id, { behavior: 'deny', message: 'This UI cannot safely answer this interactive tool. Use the native terminal.' })
      this.options.onNotice('已拒绝额外问答、计划或工作区切换请求；当前界面仅支持一次性工具允许/拒绝。请在聊天中明确所需信息后重试。')
      return
    }
    const detail = JSON.stringify({ input: request.input, ...(typeof request.description === 'string' ? { description: request.description } : {}), ...(typeof request.blocked_path === 'string' ? { blocked_path: request.blocked_path } : {}) }, null, 2)
    if (Buffer.byteLength(detail) > MAX_DETAIL || this.clean(detail) !== detail || this.clean(request.tool_name) !== request.tool_name || this.pending.size >= 16) {
      this.respond(id, { behavior: 'deny', message: 'The complete permission detail cannot be safely displayed in this UI. Use the native terminal.' })
      this.options.onNotice('已拒绝工具请求：完整参数过长、含凭据/控制字符，或并发审批过多，无法安全完整展示。不会提供截断后的批准入口，请把任务拆小或移除敏感信息后重试。')
      return
    }
    const timer = setTimeout(() => {
      if (!this.pending.has(id) || this.closed || this.stopping) return
      this.endPermission(id)
      this.respond(id, { behavior: 'deny', message: 'The user did not approve before the permission request expired.' })
      this.options.onNotice('审批已超时，已拒绝该工具请求。')
    }, 120_000)
    timer.unref()
    this.pending.set(id, { input: request.input, timer })
    this.options.onPermission({ id: this.session + ':' + id, tool: request.tool_name, detail })
  }

  private respond(id: string, response: RecordValue): void {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })
  }

  private endPermission(id: string): void {
    const pending = this.pending.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(id)
    this.options.onPermissionEnd(this.session + ':' + id)
  }

  private denyAll(reason: string): void {
    for (const id of this.pending.keys()) { this.endPermission(id); this.respond(id, { behavior: 'deny', message: reason }) }
  }

  private clean(value: string): string {
    let text = value
    for (const secret of this.secrets) text = text.split(secret).join('[已隐藏凭据]')
    return text
      .replace(/-----BEGIN [^-]*(?:PRIVATE KEY|CREDENTIAL)[^-]*-----[\s\S]*?(?:-----END [^-]+-----|$)/gi, '[已隐藏私密数据]')
      .replace(/\b(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\b/g, '[已隐藏凭据]')
      .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏凭据]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏凭据]@')
      .replace(/((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth(?:orization)?[_-]?token|password|passwd|client[_-]?secret|credential)(?:["']?)\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}]+)/gi, '$1[已隐藏凭据]')
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
  }

  private emitText(raw: string): void {
    if (!raw) return
    const combined = this.rawVisibleText + raw
    if (Buffer.byteLength(combined) > MAX_TEXT * 2) { this.fail('Claude 可见文本超过单轮安全缓存上限。'); return }
    const sanitized = this.clean(combined)
    // Snapshot suffixes or separate text blocks must not complete a credential
    // that was split across messages. Never append the remainder of such a
    // secret when redaction would require retracting already displayed text.
    if (!sanitized.startsWith(this.sanitizedVisibleText)) { this.fail('Claude 文本跨消息形成敏感凭据，已停止转发。请移除敏感信息后重新创建任务。'); return }
    const safe = sanitized.slice(this.sanitizedVisibleText.length)
    this.rawVisibleText = combined
    this.sanitizedVisibleText = sanitized
    // Keep the comparison buffer bounded independently of rendered redactions.
    const remaining = MAX_TEXT - this.turnBytes
    if (remaining <= 0) { this.textLimit(); return }
    let text = safe
    if (Buffer.byteLength(text) > remaining) {
      text = Buffer.from(text).subarray(0, remaining).toString('utf8').replace(/\uFFFD$/, '')
      this.textLimit()
    }
    this.turnBytes += Buffer.byteLength(text)
    this.turnText += text
    if (text) this.options.onText(text)
  }

  private textLimit(): void {
    if (this.limitReported) return
    this.limitReported = true
    this.options.onNotice('本轮可见文本已达到 128 KiB 显示上限，后续文本不再转发。')
  }

  private endTurn(): void {
    if (!this.active) return
    this.active = false
    this.options.onTurnEnd()
  }

  private fail(message: string): void {
    if (this.stopping || this.closed) return
    this.failed = true
    this.options.onNotice(message)
    this.stop()
  }

  private finish(code: number): void {
    if (this.closed) return
    // A tool may have spawned descendants. Closing the leader must not cancel
    // the escalation timer and leave an owned process group running forever.
    this.signal('SIGKILL')
    this.closed = true
    if (this.terminateTimer) clearTimeout(this.terminateTimer)
    if (this.killTimer) clearTimeout(this.killTimer)
    for (const id of this.pending.keys()) this.endPermission(id)
    this.buffer = ''
    this.rawVisibleText = ''
    this.sanitizedVisibleText = ''
    this.assistantBlocks.clear()
    this.secrets.fill('')
    this.secrets.length = 0
    this.endTurn()
    this.options.onExit(code)
  }
}
