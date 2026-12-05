import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { TextDecoder } from 'node:util'

/** DeskCode's own stdio transport. No model HTTP client, SDK, credential reads,
 * global session lookup or SDK identity/entrypoint is involved. The CLI remains
 * responsible for provider authentication, policy and native tool permissions.
 */
export type PermissionMode = 'default' | 'manual' | 'acceptEdits' | 'plan' | 'bypassPermissions' | 'dontAsk'
export type JSONSchema = Record<string, any>
export type PermissionUpdate =
  | { type: 'addRules' | 'replaceRules' | 'removeRules'; rules: { toolName: string; ruleContent?: string }[]; behavior: 'allow' | 'deny' | 'ask'; destination: string }
  | { type: 'setMode'; mode: PermissionMode; destination: string }
  | { type: 'addDirectories' | 'removeDirectories'; directories: string[]; destination: string }
export type PermissionResult = { behavior: 'allow'; updatedInput?: Record<string, any>; updatedPermissions?: PermissionUpdate[] } | { behavior: 'deny'; message: string; interrupt?: boolean }
export interface SDKUserMessage {
  type: 'user'
  message: { role: 'user'; content: string | any[] }
  session_id?: string
  parent_tool_use_id: string | null
  uuid?: string
  [key: string]: any
}
export type UserMessage = SDKUserMessage
export interface ModelInfo { value: string; displayName?: string; description?: string; resolvedModel?: string; [key: string]: any }
export interface InitializeResult { models: ModelInfo[]; commands: any[]; [key: string]: any }
export interface ToolResult { content: any[]; isError?: boolean; [key: string]: any }
export interface ToolExtra { signal: AbortSignal }
export interface LocalTool<T = any> {
  readonly name: string
  readonly description: string
  readonly inputSchema: JSONSchema
  readonly handler: (args: T, extra: ToolExtra) => ToolResult | Promise<ToolResult>
  readonly meta?: Record<string, any>
}
export interface LocalServer { readonly type: 'deskcode-local'; readonly name: string; readonly version: string; readonly tools: readonly LocalTool[] }
export type HookCallback = (input: any, toolUseID: string | undefined, options: { signal: AbortSignal }) => any | Promise<any>
export interface HookMatcher { matcher?: string; hooks: HookCallback[]; timeout?: number; onFailure?: 'block' | 'continue' }
export interface Options {
  cwd?: string
  env?: Record<string, string | undefined>
  pathToClaudeCodeExecutable?: string
  /** An optional single absolute JS launcher path; never arbitrary CLI flags. */
  executableArgs?: string[]
  permissionMode?: PermissionMode
  allowDangerouslySkipPermissions?: boolean
  includePartialMessages?: boolean
  systemPrompt?: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  appendSystemPrompt?: string
  settingSources?: ('user' | 'project' | 'local')[]
  mcpServers?: Record<string, LocalServer>
  strictMcpConfig?: boolean
  allowedTools?: string[]
  hooks?: Record<string, HookMatcher[]>
  abortController?: AbortController
  stderr?: (data: string) => void
  canUseTool?: (toolName: string, input: Record<string, any>, options: {
    signal: AbortSignal; toolUseID: string; requestId: string; suggestions?: PermissionUpdate[]; blockedPath?: string; decisionReason?: string; agentID?: string
    mcpServer?: { name: string; source: string }; title?: string; displayName?: string; description?: string; defaultToNo?: boolean; suppressAlwaysAllowRule?: boolean; matchedAskRule?: any
  }) => PermissionResult | null | Promise<PermissionResult | null>
  model?: string
  additionalDirectories?: string[]
  settings?: Record<string, unknown> | string
  resume?: string
  sessionId?: string
  persistSession?: boolean
  /** Bounded timeouts. No timeout may turn a denied/missing answer into allow. */
  controlTimeoutMs?: number
  permissionTimeoutMs?: number
  toolTimeoutMs?: number
}
export interface Query extends AsyncIterable<any> {
  /** Resolves only after the CLI and its owned process tree have been reaped. */
  close(): void | Promise<void>
  interrupt(): Promise<void>
  setModel(model?: string): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>
  stopTask(taskId: string): Promise<void>
  supportedModels(): Promise<ModelInfo[]>
  supportedCommands(): Promise<any[]>
  initializationResult(): Promise<InitializeResult>
}

const MAX_LINE = 8 * 1024 * 1024
const MAX_QUEUE = 32 * 1024 * 1024
const MAX_PENDING = 32
const MAX_IDS = 8192
const MAX_PERMISSION = 128 * 1024
const NAME = /^[A-Za-z0-9_-]{1,100}$/
const MODES = new Set(['default', 'manual', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'])
const HOOKS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Notification', 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Stop', 'SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact', 'TaskCompleted', 'TeammateIdle', 'ConfigChange', 'WorktreeCreate', 'WorktreeRemove', 'InstructionsLoaded'])
const OPTION_KEYS = new Set(['cwd', 'env', 'pathToClaudeCodeExecutable', 'executableArgs', 'permissionMode', 'allowDangerouslySkipPermissions', 'includePartialMessages', 'systemPrompt', 'appendSystemPrompt', 'settingSources', 'mcpServers', 'strictMcpConfig', 'allowedTools', 'hooks', 'abortController', 'stderr', 'canUseTool', 'model', 'additionalDirectories', 'settings', 'resume', 'sessionId', 'persistSession', 'controlTimeoutMs', 'permissionTimeoutMs', 'toolTimeoutMs'])
const object = (v: any): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
function fail(message: string): never { throw new Error(message) }
function boundedMs(v: number | undefined, fallback: number, max: number): number {
  if (v === undefined) return fallback
  if (!Number.isInteger(v) || v < 25 || v > max) fail('无效的 CLI 等待时限。')
  return v
}
function stringArg(v: string, name: string): string {
  if (typeof v !== 'string' || !v || v.length > 1024 * 1024 || /\u0000/.test(v)) fail(`${name} 无效。`)
  return v
}
function json(v: any): string {
  let s: string
  try { s = JSON.stringify(v) } catch { return fail('CLI 消息无法序列化。') }
  if (!s! || Buffer.byteLength(s) > MAX_LINE) fail('CLI 消息超过安全上限。')
  return s
}
function snapshot<T>(v: T): T { return JSON.parse(json(v)) }

/** A deliberately small, fail-closed JSON Schema subset for app-owned tools.
 * Unknown validation keywords are rejected at registration, not ignored. */
function schemaCheck(s: any, depth = 0): void {
  if (!object(s) || depth > 24) fail('本地工具 JSON Schema 无效或过深。')
  const keys = new Set(['type', 'description', 'title', 'default', 'examples', '$schema', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'])
  for (const k of Object.keys(s)) if (!keys.has(k)) fail(`本地工具不支持 JSON Schema 关键字：${k}`)
  if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(s.type)) fail('本地工具 Schema 必须明确声明 type。')
  if (s.properties !== undefined) {
    if (s.type !== 'object' || !object(s.properties)) fail('Schema properties 无效。')
    for (const [k, v] of Object.entries(s.properties)) { if (['__proto__', 'constructor', 'prototype'].includes(k)) fail('不安全的工具字段。'); schemaCheck(v, depth + 1) }
  }
  if (s.required !== undefined && (!Array.isArray(s.required) || !s.required.every((k: any) => typeof k === 'string' && Object.hasOwn(s.properties ?? {}, k)))) fail('Schema required 无效。')
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') schemaCheck(s.additionalProperties, depth + 1)
  if (s.type === 'array') { if (!s.items) fail('数组 Schema 缺少 items。'); schemaCheck(s.items, depth + 1) }
  for (const k of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) if (s[k] !== undefined && (typeof s[k] !== 'number' || !Number.isFinite(s[k]))) fail('Schema 数值约束无效。')
  if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.length)) fail('Schema enum 无效。')
}
function validate(s: JSONSchema, v: any, depth = 0): boolean {
  if (depth > 24) return false
  const match = s.type === 'object' ? object(v) : s.type === 'array' ? Array.isArray(v) : s.type === 'null' ? v === null : s.type === 'integer' ? Number.isInteger(v) : typeof v === s.type && (s.type !== 'number' || Number.isFinite(v))
  if (!match || (s.enum && !s.enum.some((e: any) => json(e) === json(v))) || (Object.hasOwn(s, 'const') && json(s.const) !== json(v))) return false
  if (typeof v === 'number' && ((s.minimum !== undefined && v < s.minimum) || (s.maximum !== undefined && v > s.maximum))) return false
  if (typeof v === 'string' && ((s.minLength !== undefined && [...v].length < s.minLength) || (s.maxLength !== undefined && [...v].length > s.maxLength))) return false
  if (Array.isArray(v) && ((s.minItems !== undefined && v.length < s.minItems) || (s.maxItems !== undefined && v.length > s.maxItems) || !v.every((e) => validate(s.items, e, depth + 1)))) return false
  if (s.type === 'object') {
    if ((s.required ?? []).some((k: string) => !Object.hasOwn(v, k))) return false
    for (const [k, value] of Object.entries(v)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) return false
      if (Object.hasOwn(s.properties ?? {}, k)) { if (!validate(s.properties[k], value, depth + 1)) return false }
      else if (s.additionalProperties === false || (object(s.additionalProperties) && !validate(s.additionalProperties, value, depth + 1))) return false
    }
  }
  return true
}
export function createLocalTool<T = Record<string, any>>(name: string, description: string, inputSchema: JSONSchema, handler: LocalTool<T>['handler'], meta?: Record<string, any>): LocalTool<T> {
  if (!NAME.test(name) || typeof description !== 'string' || !description || typeof handler !== 'function') fail('本地工具定义无效。')
  const schema = snapshot(inputSchema)
  schemaCheck(schema)
  if (schema.type !== 'object') fail('工具的顶层 JSON Schema 必须为 object。')
  if (meta && Object.keys(meta).some((k) => !['annotations', 'title', '_meta'].includes(k))) fail('工具 metadata 不可覆盖工具名称、说明或参数 Schema。')
  return Object.freeze({ name, description, inputSchema: schema, handler, ...(meta ? { meta: snapshot(meta) } : {}) })
}
export function createLocalServer(o: { name: string; version: string; tools: readonly LocalTool[] }): LocalServer {
  if (!NAME.test(o.name) || typeof o.version !== 'string' || !o.version || !Array.isArray(o.tools) || o.tools.length > 100 || new Set(o.tools.map((t) => t.name)).size !== o.tools.length) fail('本地 MCP 服务器定义无效或工具重名。')
  for (const t of o.tools) { if (!NAME.test(t.name) || typeof t.handler !== 'function' || (t.meta && Object.keys(t.meta).some((k) => !['annotations', 'title', '_meta'].includes(k)))) fail('本地 MCP 工具无效。'); schemaCheck(t.inputSchema) }
  return Object.freeze({ type: 'deskcode-local', name: o.name, version: o.version, tools: Object.freeze([...o.tools]) })
}

class OutputQueue {
  private values: { message: any; bytes: number }[] = []
  private bytes = 0
  private waiter?: { resolve: (v: IteratorResult<any>) => void; reject: (e: Error) => void }
  private done = false
  private error?: Error
  push(message: any): void {
    if (this.done) return
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; w.resolve({ value: message, done: false }); return }
    const bytes = Buffer.byteLength(json(message))
    if (this.values.length >= 2048 || this.bytes + bytes > MAX_QUEUE) fail('Claude 消息消费过慢，安全队列已满。')
    this.values.push({ message, bytes }); this.bytes += bytes
  }
  end(error?: Error): void {
    if (this.done) return
    this.done = true; this.error = error
    if (this.waiter) { const w = this.waiter; this.waiter = undefined; if (error) w.reject(error); else w.resolve({ value: undefined, done: true }) }
  }
  next(): Promise<IteratorResult<any>> {
    const item = this.values.shift()
    if (item) { this.bytes -= item.bytes; return Promise.resolve({ value: item.message, done: false }) }
    if (this.done) return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true })
    if (this.waiter) return Promise.reject(new Error('Query 只能有一个消息消费者。'))
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject } })
  }
}

type Outbound = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; subtype: string }
type Inbound = { abort: AbortController; cancel: () => void; subtype: string }
type HookEntry = { callback: HookCallback; event: string; timeout: number }
class ClassicQuery implements Query {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly out = new OutputQueue()
  private readonly pending = new Map<string, Outbound>()
  private readonly incoming = new Map<string, Inbound>()
  private readonly seen = new Set<string>()
  private readonly hooks = new Map<string, HookEntry>()
  private readonly servers = new Map<string, LocalServer>()
  private readonly serverState = new Map<string, 'initialized' | 'ready'>()
  private readonly mcpActive = new Map<string, AbortController>()
  private readonly secrets: string[]
  private readonly init: Promise<InitializeResult>
  private readonly controlMs: number
  private readonly permissionMs: number
  private readonly toolMs: number
  private readonly session: string
  private lineParts: Buffer[] = []
  private lineBytes = 0
  private stderrParts: Buffer[] = []
  private stderrBytes = 0
  private stderrBudget = 64 * 1024
  private stderrPrivate = false
  private stopped = false
  private exited = false
  private inputDone = false
  private turns = 0
  private consumed = false
  private iterator?: AsyncIterator<SDKUserMessage>
  private killTimer?: NodeJS.Timeout
  private abortListener?: () => void
  private readonly closed: Promise<void>
  private closeResolve!: () => void
  private readonly reaped: Promise<void>
  private reapResolve!: () => void
  private mode: PermissionMode
  private bypassRevoked = false
  private treeKill?: Promise<void>

  constructor(private readonly options: Options, prompt: string | AsyncIterable<SDKUserMessage>) {
    for (const key of Object.keys(options)) if (!OPTION_KEYS.has(key)) fail(`当前 Classic transport 不支持选项：${key}`)
    this.controlMs = boundedMs(options.controlTimeoutMs, 30_000, 120_000)
    this.permissionMs = boundedMs(options.permissionTimeoutMs, 120_000, 10 * 60_000)
    this.toolMs = boundedMs(options.toolTimeoutMs, 120_000, 10 * 60_000)
    if (options.strictMcpConfig === false) fail('Classic transport 只支持严格 MCP 配置隔离。')
    this.assertMode(options.permissionMode ?? 'default')
    this.mode = options.permissionMode ?? 'default'
    if (options.allowDangerouslySkipPermissions === true && this.mode !== 'bypassPermissions') fail('不可为非完全允许会话预留跳过审批能力。')
    if (options.resume && options.sessionId) fail('resume 与 sessionId 不可同时提供。')
    this.session = options.resume || options.sessionId || randomUUID()
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(this.session)) fail('Claude 会话 ID 必须为 UUID。')
    if (options.abortController?.signal.aborted) fail('Claude 任务在启动前已取消。')
    if (typeof prompt !== 'string' && (!prompt || typeof prompt[Symbol.asyncIterator] !== 'function')) fail('prompt 必须为字符串或异步用户消息流。')
    const env = { ...(options.env ?? process.env) }
    // The legacy caller used to add an SDK identity. We are not that SDK.
    delete env.CLAUDE_AGENT_SDK_CLIENT_APP
    delete env.CLAUDE_CODE_ENTRYPOINT
    this.secrets = [...new Set(Object.entries(env).filter(([k, v]) => /key|token|password|passwd|secret|credential|authorization/i.test(k) && typeof v === 'string' && v.length >= 4).flatMap(([, v]) => [v!, ...v!.split(/[\r\n]+/).filter((s) => s.length >= 4)]))].sort((a, b) => b.length - a.length)
    const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--permission-prompt-tool', 'stdio', '--strict-mcp-config', '--permission-mode', options.permissionMode ?? 'default']
    if (options.permissionMode === 'bypassPermissions') args.push('--allow-dangerously-skip-permissions')
    if (options.includePartialMessages) args.push('--include-partial-messages')
    if (options.persistSession === false) args.push('--no-session-persistence')
    args.push(options.resume ? '--resume' : '--session-id', this.session)
    if (options.model) args.push('--model', stringArg(options.model, 'model'))
    const sources = options.settingSources ?? ['user', 'project', 'local']
    if (!Array.isArray(sources) || sources.some((s) => !['user', 'project', 'local'].includes(s))) fail('settingSources 无效。')
    args.push('--setting-sources', sources.join(','))
    for (const dir of options.additionalDirectories ?? []) args.push('--add-dir', stringArg(dir, 'additionalDirectories'))
    if (options.allowedTools?.length) args.push('--allowedTools', options.allowedTools.map((s) => stringArg(s, 'allowedTools')).join(','))
    if (options.settings !== undefined) {
      const settings = typeof options.settings === 'string' ? JSON.parse(options.settings) : options.settings
      if (!object(settings) || settings.disableAllHooks === true || (object(settings.permissions) && ['bypassPermissions', 'auto', 'dontAsk'].includes(settings.permissions.defaultMode))) fail('settings 不可禁用隔离 hooks 或隐式提升权限。')
      args.push('--settings', json(settings))
    }
    const initialize: Record<string, any> = { subtype: 'initialize', sdkMcpServers: [] }
    if (typeof options.systemPrompt === 'string') initialize.systemPrompt = [options.systemPrompt]
    else if (options.systemPrompt) {
      if (options.systemPrompt.type !== 'preset' || options.systemPrompt.preset !== 'claude_code') fail('不支持的 systemPrompt preset。')
      if (options.systemPrompt.append && options.appendSystemPrompt) fail('系统提示追加内容不可重复设置。')
      if (options.systemPrompt.append) initialize.appendSystemPrompt = options.systemPrompt.append
    }
    if (options.appendSystemPrompt) initialize.appendSystemPrompt = options.appendSystemPrompt
    const hookPayload: Record<string, any[]> = {}
    for (const [event, matchers] of Object.entries(options.hooks ?? {})) {
      if (!HOOKS.has(event) || !Array.isArray(matchers)) fail(`不支持的 hook：${event}`)
      hookPayload[event] = matchers.map((m) => {
        if (!Array.isArray(m.hooks) || !m.hooks.length || m.onFailure === 'continue') fail('隔离 hooks 必须存在且失败时阻止操作。')
        const timeout = m.timeout === undefined ? 30 : m.timeout
        if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0.025 || timeout > 120) fail('hook timeout 无效。')
        if (m.matcher !== undefined && (typeof m.matcher !== 'string' || m.matcher.length > 2048)) fail('hook matcher 无效。')
        const hookCallbackIds = m.hooks.map((callback) => {
          if (typeof callback !== 'function' || this.hooks.size >= 128) fail('hook callback 无效或过多。')
          const id = randomUUID(); this.hooks.set(id, { callback, event, timeout: Math.round(timeout * 1000) }); return id
        })
        return { ...(m.matcher === undefined ? {} : { matcher: m.matcher }), hookCallbackIds, timeout, onFailure: 'block' }
      })
    }
    if (this.hooks.size) initialize.hooks = hookPayload
    for (const [name, server] of Object.entries(options.mcpServers ?? {})) {
      if (!NAME.test(name) || !server || server.type !== 'deskcode-local' || this.servers.size >= 16) fail('仅支持本任务的 createLocalServer MCP 定义。')
      this.servers.set(name, server); initialize.sdkMcpServers.push(name)
    }
    let executable = options.pathToClaudeCodeExecutable || 'claude'
    const prefix = options.executableArgs ?? []
    if (prefix.length > 1 || prefix.some((p) => !isAbsolute(p) || !/\.(?:cjs|mjs|js)$/i.test(p))) fail('executableArgs 仅接受一个绝对 JS launcher 路径。')
    if (/\.(?:cmd|bat)$/i.test(executable)) fail('请将 Claude npm shim 解析为原生可执行文件或 cli.js；不通过 shell 启动。')
    if (/\.(?:cjs|mjs|js)$/i.test(executable)) {
      if (prefix.length) fail('JS CLI 入口不可与 launcher 重复。')
      prefix.push(executable); executable = process.execPath; env.ELECTRON_RUN_AS_NODE = '1'
    } else if (prefix.length && process.versions.electron && executable === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
    this.closed = new Promise((resolve) => { this.closeResolve = resolve })
    this.reaped = new Promise((resolve) => { this.reapResolve = resolve })
    this.child = spawn(executable, [...prefix, ...args], { cwd: options.cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    this.child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    this.child.stderr.on('data', (chunk: Buffer) => this.stderr(chunk))
    this.child.stdout.on('error', () => this.error('Claude 输出通道断开。'))
    this.child.stdin.on('error', () => { if (!this.stopped) this.error('Claude 输入通道断开，未授权任何未完成的交互。') })
    this.child.on('error', () => this.error('无法启动本机 Claude CLI，请检查可执行入口、工作目录与安装。'))
    this.child.on('close', (code, signal) => {
      this.exited = true
      if (this.killTimer) clearTimeout(this.killTimer)
      this.flushStderr()
      if (!this.stopped) {
        if (this.lineBytes) this.error('Claude 在完整 JSON 帧之前断开。')
        else if (code !== 0 || signal || this.turns || this.pending.size || !this.inputDone) this.error(`Claude 会话意外退出（${signal || code || '断连'}），未完成的操作没有被视为成功。`)
        else this.shutdown()
      }
      void (this.treeKill ?? this.signal('SIGKILL')).then(() => this.reapResolve()) // Reap descendants before allowing a replacement session.
      this.secrets.fill(''); this.secrets.length = 0
    })
    this.init = this.request(initialize).then(async (r) => {
      if (!object(r) || !Array.isArray(r.models) || !Array.isArray(r.commands)) fail('Claude initialize 未返回受支持的 models/commands 数据。')
      if (this.hooks.size && (r.hook_on_failure_supported !== true || r.hooks_applied !== true)) fail('本机 Claude 未明确确认失败时阻止操作的隔离 hooks 已应用；未发送任何任务消息。请更新官方 CLI。')
      if (this.hooks.size) await this.verifyHookPolicy()
      return r as InitializeResult
    })
    this.init.catch((e) => { if (!this.stopped) this.error(e.message) })
    if (options.abortController) {
      this.abortListener = () => this.close()
      options.abortController.signal.addEventListener('abort', this.abortListener, { once: true })
    }
    void this.pump(prompt)
  }

  private assertMode(mode: string): void {
    if (!MODES.has(mode)) fail(`当前传输不支持权限模式：${mode}`)
    if (mode === 'bypassPermissions' && (this.bypassRevoked || !(this.options.allowDangerouslySkipPermissions === true && this.options.permissionMode === 'bypassPermissions'))) fail('仅在本任务启动时显式选择并授权 bypassPermissions 才能启用；请重新启动任务。')
  }
  initializationResult(): Promise<InitializeResult> { return this.init }
  async supportedModels(): Promise<ModelInfo[]> { return (await this.init).models }
  async supportedCommands(): Promise<any[]> { return (await this.init).commands }
  async interrupt(): Promise<void> { await this.init; this.cancelIncoming('用户停止了当前轮次。'); await this.request({ subtype: 'interrupt' }) }
  async setModel(model?: string): Promise<void> { await this.init; if (model !== undefined && model !== '') stringArg(model, 'model'); await this.request({ subtype: 'set_model', model: model || undefined }) }
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.assertMode(mode)
    await this.init
    if (this.mode === 'bypassPermissions' && mode !== 'bypassPermissions') this.bypassRevoked = true
    await this.request({ subtype: 'set_permission_mode', mode })
    this.mode = mode
  }
  async stopTask(taskId: string): Promise<void> { stringArg(taskId, 'taskId'); await this.init; await this.request({ subtype: 'stop_task', task_id: taskId }) }
  private async verifyHookPolicy(): Promise<void> {
    const listing = await this.request({ subtype: 'get_hooks_listing' })
    const policy = listing?.policy
    if (!object(policy) || typeof policy.allDisabled !== 'boolean' || typeof policy.disabledByPolicy !== 'boolean' || typeof policy.managedOnly !== 'boolean' || policy.allDisabled || policy.disabledByPolicy || policy.managedOnly || policy.pluginOnly || policy.policyUnreadable || listing.safeMode) fail('Claude 当前设置或组织策略禁用了本地隔离 hooks，或无法确认其生效；未发送任务消息，也不会绕过策略。')
  }
  close(): Promise<void> { this.shutdown(); return this.reaped }
  [Symbol.asyncIterator](): AsyncIterator<any> {
    if (this.consumed) fail('Query 只能有一个消息消费者。')
    this.consumed = true
    return { next: () => this.out.next(), return: async () => { this.close(); return { value: undefined, done: true } } }
  }
  private async pump(prompt: string | AsyncIterable<SDKUserMessage>): Promise<void> {
    try {
      await this.init
      if (this.stopped) return
      if (typeof prompt === 'string') {
        this.sendUser({ type: 'user', session_id: this.session, message: { role: 'user', content: prompt }, parent_tool_use_id: null, uuid: randomUUID() })
      } else {
        this.iterator = prompt[Symbol.asyncIterator]()
        while (!this.stopped) {
          const next = await Promise.race([this.iterator.next(), this.closed.then(() => ({ done: true as const, value: undefined }))])
          if (next.done || this.stopped) break
          if (this.hooks.size) await this.verifyHookPolicy()
          this.sendUser(next.value)
          if (this.child.stdin.writableLength > MAX_LINE) await Promise.race([new Promise<void>((resolve) => this.child.stdin.once('drain', resolve)), this.closed])
        }
      }
      this.inputDone = true; this.endInputIfDone()
    } catch { if (!this.stopped) this.error('用户输入流异常或无法完整写入 Claude；任务已停止。') }
  }
  private sendUser(m: SDKUserMessage): void {
    if (!object(m) || m.type !== 'user' || !object(m.message) || m.message.role !== 'user' || !(typeof m.message.content === 'string' || Array.isArray(m.message.content)) || m.parent_tool_use_id !== null || (m.session_id && m.session_id !== this.session)) fail('用户消息无效或不属于本任务。')
    if (++this.turns > 32) fail('等待处理的用户轮次过多。')
    this.write({ ...m, session_id: this.session, uuid: m.uuid || randomUUID() })
  }
  private endInputIfDone(): void {
    if (!this.stopped && this.inputDone && !this.turns && !this.incoming.size && !this.pending.size) this.child.stdin.end()
  }
  private write(message: any): void {
    if (this.stopped || !this.child.stdin.writable || this.child.stdin.destroyed) fail('Claude 输入已关闭。')
    const line = json(message) + '\n'
    if (this.child.stdin.writableLength + Buffer.byteLength(line) > MAX_QUEUE) fail('Claude 输入背压超过安全上限。')
    this.child.stdin.write(line)
  }
  private request(request: Record<string, any>): Promise<any> {
    if (this.stopped) return Promise.reject(new Error('Claude 任务已关闭。'))
    if (this.pending.size >= MAX_PENDING) { this.error('待响应的 CLI 控制请求过多。'); return Promise.reject(new Error('CLI 控制队列已满。')) }
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const error = new Error(`Claude 控制请求 ${request.subtype} 未返回确认，任务已安全停止。`)
        reject(error); this.error(error.message)
      }, this.controlMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer, subtype: request.subtype })
      try { this.write({ type: 'control_request', request_id: id, request }) }
      catch { this.pending.delete(id); clearTimeout(timer); reject(new Error('Claude 控制请求写入失败。')); this.error('Claude 控制请求写入失败。') }
    })
  }
  private receive(chunk: Buffer): void {
    if (this.stopped) return
    let start = 0
    try {
      while (start < chunk.length) {
        const nl = chunk.indexOf(10, start)
        const part = chunk.subarray(start, nl < 0 ? chunk.length : nl)
        if (this.lineBytes + part.length > MAX_LINE) fail('Claude JSON 行超过 8 MiB 安全上限。')
        if (part.length) { this.lineParts.push(part); this.lineBytes += part.length }
        if (nl < 0) return
        const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(this.lineParts, this.lineBytes)).trim()
        this.lineParts = []; this.lineBytes = 0; start = nl + 1
        if (!line) continue
        let message: any
        try { message = JSON.parse(line) } catch { return this.error('Claude 返回非 stream-json 或无效 UTF-8 帧，任务已停止。') }
        if (!object(message) || typeof message.type !== 'string') fail('Claude 帧缺少结构化消息类型。')
        this.handle(message)
        if (this.stopped) return
      }
    } catch (e: any) { this.error(e instanceof SyntaxError || e?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ? 'Claude 返回无效 JSON / UTF-8 帧。' : this.clean(String(e?.message ?? 'Claude 协议异常。'))) }
  }
  private handle(m: Record<string, any>): void {
    if (m.type === 'control_response') {
      const r = m.response
      if (!object(r) || typeof r.request_id !== 'string' || !['success', 'error'].includes(r.subtype)) fail('Claude 控制响应结构异常。')
      const p = this.pending.get(r.request_id)
      if (!p) fail('Claude 返回未知或重复的控制响应。')
      this.pending.delete(r.request_id); clearTimeout(p.timer)
      if (r.subtype === 'error') { const e = new Error(`Claude 不支持或拒绝控制请求 ${p.subtype}；未继续执行。`); p.reject(e); this.error(e.message) }
      else { p.resolve(r.response ?? {}); this.endInputIfDone() }
      return
    }
    if (m.type === 'control_cancel_request') {
      if (typeof m.request_id !== 'string') fail('Claude 取消控制帧无效。')
      const p = this.incoming.get(m.request_id)
      if (p) { p.abort.abort(); p.cancel(); this.incoming.delete(m.request_id) }
      return
    }
    if (m.type === 'control_request') { this.control(m); return }
    if (!['assistant', 'user', 'tool_result', 'result', 'stream_event', 'stream', 'system', 'tool_progress', 'tool_use_summary', 'rate_limit_event', 'auth_status', 'prompt_suggestion', 'keep_alive', 'command_lifecycle'].includes(m.type)) fail(`Claude 返回不支持的消息类型：${String(m.type).slice(0, 80)}`)
    if (typeof m.session_id === 'string' && m.session_id && m.session_id !== this.session) fail('Claude 输出属于其他会话，已停止以避免任务串线。')
    const reportedMode = m.permissionMode ?? m.permission_mode
    if (reportedMode !== undefined) {
      if (typeof reportedMode !== 'string' || !MODES.has(reportedMode) || (reportedMode === 'bypassPermissions' && (this.mode !== 'bypassPermissions' || this.bypassRevoked)) || (reportedMode === 'dontAsk' && this.mode !== 'dontAsk')) fail('Claude 意外提升或返回不支持的权限模式，任务已停止。')
    }
    if (m.type === 'system' && m.subtype === 'init') {
      if (m.session_id !== this.session) fail('Claude initialize 会话标识不匹配。')
      for (const [name, server] of this.servers) {
        if (!Array.isArray(m.mcp_servers) || !m.mcp_servers.some((s: any) => s?.name === name && s.status === 'connected') || !Array.isArray(m.tools) || server.tools.some((t) => !m.tools.includes(`mcp__${name}__${t.name}`))) fail('Claude 未确认完整的 DeskCode 本地工具桥连接，已停止而非降级或声称工具可用。')
      }
    }
    this.out.push(m) // Preserve the original data event, including tool blocks.
    if (m.type === 'result') {
      this.turns = Math.max(0, this.turns - 1)
      this.cancelIncoming('该轮次已经结束，审批不再有效。')
      if (m.is_error === true || (typeof m.subtype === 'string' && m.subtype !== 'success')) { this.error(this.failureNotice(m)); return }
      this.endInputIfDone()
    } else if (m.type === 'assistant' && (m.is_api_error_message === true || m.error || m.api_error)) this.error(this.failureNotice(m))
  }
  private respond(id: string, response: any, error = false): void {
    this.write({ type: 'control_response', response: error ? { subtype: 'error', request_id: id, error: response } : { subtype: 'success', request_id: id, response } })
  }
  private control(m: Record<string, any>): void {
    const id = m.request_id, r = m.request
    if (typeof id !== 'string' || !id || id.length > 256 || !object(r) || typeof r.subtype !== 'string') fail('Claude 控制请求结构异常。')
    if (this.seen.has(id) || this.seen.size >= MAX_IDS) fail('Claude 控制请求重复或超过任务上限。')
    this.seen.add(id)
    if (this.incoming.size >= MAX_PENDING) { this.respond(id, 'Too many pending interactions; no approval was granted.', true); fail('Claude 交互队列已满。') }
    if (!['can_use_tool', 'hook_callback', 'mcp_message'].includes(r.subtype)) { this.respond(id, 'Unsupported control request; no authorization was granted.', true); fail('Claude 请求了不支持的交互，已拒绝并停止。') }
    const ac = new AbortController()
    const hook = r.subtype === 'hook_callback' ? this.hooks.get(r.callback_id) : undefined
    const ms = r.subtype === 'can_use_tool' ? this.permissionMs : hook?.timeout ?? this.toolMs
    let cancel!: () => void
    const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(new Error('交互已取消。')) })
    this.incoming.set(id, { abort: ac, cancel, subtype: r.subtype })
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('交互等待超时。')), ms); timer.unref() })
    void Promise.race([this.dispatch(r, id, ac.signal, hook), deadline, cancelled]).then((response) => {
      if (this.stopped || ac.signal.aborted || !this.incoming.has(id)) return
      this.respond(id, response)
    }).catch(() => {
      if (this.stopped || ac.signal.aborted || !this.incoming.has(id)) return
      ac.abort()
      if (r.subtype === 'can_use_tool') this.respond(id, { behavior: 'deny', message: 'Permission callback failed, expired, or could not display the complete request. No approval was granted.' })
      else { this.respond(id, 'Local hook/tool interaction failed; operation blocked.', true); this.error('本地 hook 或工具桥异常，已停止任务，未绕过隔离。') }
    }).finally(() => { if (timer) clearTimeout(timer); this.incoming.delete(id); this.endInputIfDone() }).catch(() => this.error('Claude 控制响应写入失败。'))
  }
  private async dispatch(r: Record<string, any>, id: string, signal: AbortSignal, hook?: HookEntry): Promise<any> {
    if (r.subtype === 'can_use_tool') {
      if (typeof r.tool_name !== 'string' || !/^[A-Za-z0-9_.:/-]{1,200}$/.test(r.tool_name) || !object(r.input) || typeof r.tool_use_id !== 'string' || !r.tool_use_id) fail('权限请求缺少工具或完整参数。')
      const detail = json({ tool: r.tool_name, input: r.input, description: r.description, decisionReason: r.decision_reason, blockedPath: r.blocked_path })
      if (Buffer.byteLength(detail) > MAX_PERMISSION || this.clean(detail) !== detail || !this.displaySafe(r.input) || !this.displaySafe(r.description) || !this.displaySafe(r.decision_reason) || !this.displaySafe(r.blocked_path) || !this.options.canUseTool) return { behavior: 'deny', message: 'The complete permission request could not be safely displayed; no approval was granted.' }
      const d = await this.options.canUseTool(r.tool_name, snapshot(r.input), {
        signal, toolUseID: r.tool_use_id, requestId: id, suggestions: r.permission_suggestions, blockedPath: r.blocked_path, decisionReason: r.decision_reason, agentID: r.agent_id,
        mcpServer: r.mcp_server, title: r.title, displayName: r.display_name, description: r.description, defaultToNo: r.default_to_no, suppressAlwaysAllowRule: r.suppress_always_allow_rule, matchedAskRule: r.matched_ask_rule
      })
      if (signal.aborted || !d || !object(d)) return { behavior: 'deny', message: 'No valid permission decision was received.' }
      if (d.behavior === 'deny') return { behavior: 'deny', message: typeof d.message === 'string' ? d.message : 'The user denied this request.', ...(d.interrupt === true ? { interrupt: true } : {}) }
      if (d.behavior !== 'allow' || (d.updatedInput !== undefined && !object(d.updatedInput))) fail('权限决策无效。')
      for (const u of d.updatedPermissions ?? []) {
        if (!object(u) || u.destination !== 'session') fail('只允许本任务 session 作用域的权限变更。')
        if (u.type === 'setMode') fail('工具审批建议不能改变权限模式，请使用真实计划审批或显式任务模式切换。')
        else if (u.type === 'addRules' || u.type === 'replaceRules' || u.type === 'removeRules') { if (!Array.isArray(u.rules) || !u.rules.length || u.rules.some((rule: any) => !object(rule) || rule.toolName !== r.tool_name) || !['allow', 'deny', 'ask'].includes(u.behavior)) fail('权限规则只能针对当前请求的工具，不能授予其它工具或全局通配权限。') }
        else if (u.type === 'addDirectories' || u.type === 'removeDirectories') { if (!Array.isArray(u.directories) || u.directories.some((p: any) => typeof p !== 'string')) fail('权限目录无效。') }
        else fail('不支持的权限变更。')
      }
      return { behavior: 'allow', updatedInput: d.updatedInput ?? r.input, ...(d.updatedPermissions ? { updatedPermissions: d.updatedPermissions } : {}) }
    }
    if (r.subtype === 'hook_callback') {
      if (!hook || !object(r.input) || r.input.hook_event_name !== hook.event) fail('未知 hook callback 或事件不匹配。')
      const result = await hook.callback(snapshot(r.input), r.tool_use_id, { signal })
      if (!object(result) || result.async === true || (result.hookSpecificOutput && result.hookSpecificOutput.hookEventName !== hook.event)) fail('隔离 hook 必须同步完成并返回当前事件的有效结果。')
      return result
    }
    return { mcp_response: await this.mcp(r, signal) }
  }
  private async mcp(r: Record<string, any>, signal: AbortSignal): Promise<any> {
    const server = this.servers.get(r.server_name), m = r.message
    if (!server || !object(m) || m.jsonrpc !== '2.0' || typeof m.method !== 'string') fail('MCP 服务器或 JSON-RPC 帧无效。')
    const hasId = Object.hasOwn(m, 'id')
    if (hasId && !(typeof m.id === 'string' || (typeof m.id === 'number' && Number.isFinite(m.id)))) fail('MCP request id 无效。')
    const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } })
    const success = (result: any) => ({ jsonrpc: '2.0', id: m.id, result })
    if (!hasId) {
      if (m.method === 'notifications/initialized' && this.serverState.get(r.server_name) === 'initialized') this.serverState.set(r.server_name, 'ready')
      else if (m.method === 'notifications/cancelled' && (typeof m.params?.requestId === 'string' || typeof m.params?.requestId === 'number')) this.mcpActive.get(json([r.server_name, m.params.requestId]))?.abort()
      else fail('不支持的 MCP notification。')
      // The official stdio bridge acknowledges notifications with this envelope.
      return { jsonrpc: '2.0', id: 0, result: {} }
    }
    if (m.method === 'initialize') {
      if (!object(m.params) || !['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(m.params.protocolVersion)) return error(-32602, 'Unsupported MCP protocol version')
      this.serverState.set(r.server_name, 'initialized')
      return success({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: server.name, version: server.version } })
    }
    if (m.method === 'ping') return success({})
    if (this.serverState.get(r.server_name) !== 'ready') return error(-32002, 'MCP server not initialized')
    if (m.method === 'tools/list') {
      if (m.params?.cursor) return error(-32602, 'Pagination not supported')
      return success({ tools: server.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, ...(t.meta ?? {}) })) })
    }
    if (m.method !== 'tools/call') return error(-32601, 'Method not found')
    const tool = server.tools.find((t) => t.name === m.params?.name)
    if (!tool) return error(-32602, 'Unknown local tool')
    const args = m.params?.arguments ?? {}
    if (!validate(tool.inputSchema, args)) return error(-32602, 'Local tool arguments do not match JSON Schema')
    if (signal.aborted) return error(-32000, 'Local tool call cancelled')
    const key = json([r.server_name, m.id])
    if (this.mcpActive.has(key)) fail('MCP 工具 request id 重复。')
    const ac = new AbortController(), abort = () => ac.abort()
    signal.addEventListener('abort', abort, { once: true })
    this.mcpActive.set(key, ac)
    try {
      const result = await tool.handler(snapshot(args), { signal: ac.signal })
      if (ac.signal.aborted) return error(-32000, 'Local tool call cancelled')
      if (!object(result) || !Array.isArray(result.content)) fail('工具结果结构无效。')
      json(result)
      return success(result)
    } catch { return success({ content: [{ type: 'text', text: 'The local tool failed. No successful completion is claimed.' }], isError: true }) }
    finally { signal.removeEventListener('abort', abort); this.mcpActive.delete(key) }
  }
  private cancelIncoming(reason: string): void {
    for (const [id, p] of this.incoming) {
      p.abort.abort(); p.cancel()
      if (p.subtype === 'can_use_tool') { try { this.respond(id, { behavior: 'deny', message: reason }) } catch { /* transport is already closing */ } }
    }
    this.incoming.clear()
  }
  private error(message: string): void { this.shutdown(new Error(this.clean(message))) }
  private shutdown(error?: Error): void {
    if (this.stopped) return
    this.cancelIncoming(error ? '会话异常，未授予权限。' : '任务已关闭，未授予权限。')
    this.stopped = true
    this.closeResolve()
    if (this.abortListener) this.options.abortController?.signal.removeEventListener('abort', this.abortListener)
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error ?? new Error('Claude 任务已关闭。')) }
    this.pending.clear(); this.hooks.clear(); this.servers.clear(); this.serverState.clear(); this.lineParts = []; this.lineBytes = 0
    for (const ac of this.mcpActive.values()) ac.abort()
    this.mcpActive.clear()
    try { const done = this.iterator?.return?.(); if (done) void Promise.resolve(done).catch(() => {}) } catch { /* untrusted input iterator */ }
    // On Windows killing only the leader first loses taskkill's descendant lookup.
    if (process.platform === 'win32') this.treeKill = this.signal('SIGKILL')
    this.child.stdin.destroy()
    if (process.platform !== 'win32') {
      void this.signal('SIGTERM')
      if (!this.exited) { this.killTimer = setTimeout(() => { void this.signal('SIGKILL') }, 1000); this.killTimer.unref() }
    }
    this.out.end(error)
  }
  private signal(signal: NodeJS.Signals): Promise<void> {
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal)
      else if (process.platform === 'win32' && signal === 'SIGKILL' && this.child.pid) {
        return new Promise((resolve) => {
          const killer = spawn('taskkill.exe', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' })
          killer.on('error', () => {}) // Keep the closing barrier if termination cannot be verified.
          killer.on('close', (code) => { if (code === 0) resolve() })
        })
      } else this.child.kill(signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return new Promise(() => {})
    }
    return Promise.resolve()
  }
  private displaySafe(value: any, depth = 0): boolean {
    if (depth > 24) return false
    if (typeof value === 'string') return this.clean(value) === value
    if (Array.isArray(value)) return value.every((v) => this.displaySafe(v, depth + 1))
    if (object(value)) return Object.entries(value).every(([k, v]) => this.clean(k) === k && this.displaySafe(v, depth + 1))
    return true
  }
  private clean(text: string): string {
    for (const secret of this.secrets) text = text.split(secret).join('[已隐藏凭据]')
    return text.replace(/\b(?:sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\b/g, '[已隐藏凭据]')
      .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏凭据]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏凭据]@')
      .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth(?:orization)?[_-]?token|password|passwd|client[_-]?secret|credential)\s*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, '$1[已隐藏凭据]')
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
  }
  private stderr(chunk: Buffer): void {
    // Redact complete bounded lines, never chunk-by-chunk (secrets may split).
    for (let start = 0; start < chunk.length;) {
      const nl = chunk.indexOf(10, start), part = chunk.subarray(start, nl < 0 ? chunk.length : nl)
      if (this.stderrBytes + part.length > 8192) { this.stderrParts = []; this.stderrBytes = -1 }
      if (this.stderrBytes >= 0) { this.stderrParts.push(part); this.stderrBytes += part.length }
      if (nl < 0) break
      this.flushStderr(); start = nl + 1
    }
  }
  private flushStderr(): void {
    if (this.stderrBytes && this.stderrBudget > 0 && this.options.stderr) {
      const raw = this.stderrBytes < 0 ? '' : Buffer.concat(this.stderrParts, this.stderrBytes).toString('utf8')
      if (/-----BEGIN [^-]*(?:PRIVATE KEY|CREDENTIAL)[^-]*-----/i.test(raw)) this.stderrPrivate = true
      const line = this.stderrBytes < 0 ? '[Claude stderr 行超过安全上限，已隐藏]' : this.stderrPrivate ? '[已隐藏私密数据]' : this.clean(raw)
      if (/-----END [^-]*(?:PRIVATE KEY|CREDENTIAL)[^-]*-----/i.test(raw)) this.stderrPrivate = false
      const safe = line + '\n'
      if (Buffer.byteLength(safe) <= this.stderrBudget) { this.stderrBudget -= Buffer.byteLength(safe); try { this.options.stderr(safe) } catch { /* logging must never grant permission */ } }
    }
    this.stderrParts = []; this.stderrBytes = 0
  }
  private failureNotice(m: Record<string, any>): string {
    if (m.api_error === 'no_credential') return 'Claude CLI 当前没有可用凭据。官方账号可在终端登录；使用 CC Switch / 第三方服务时请检查该服务配置。此状态不证明必须登录官方账号。'
    const status = m.api_error_status ?? m.error?.status ?? m.status
    if (status === 403 || m.api_error_type === 'permission_error' || m.error?.type === 'permission_error') return '当前模型服务拒绝访问（403）。请检查服务权限、模型访问权限与 CC Switch 配置；这不表示 Claude 本机账号已退出登录。'
    if (status === 401 || m.error === 'authentication_failed' || m.error?.type === 'authentication_error') return '当前模型服务认证失败（401 或凭据无效）。请核对当前服务配置；这不表示本机账号已退出登录。'
    if (status === 402 || m.api_error_type === 'billing_error') return '当前模型服务报告余额或计费问题；请检查供应商额度，不要因此自动重新登录官方账号。'
    if (status === 429) return '当前模型服务达到速率或配额限制（429），请稍后重试或检查服务额度。'
    return 'Claude 当前轮次未成功完成。请检查本机 CLI 与当前模型服务配置；失败没有被记为成功，也不会自动切换账号或重放消息。'
  }
}

export function query({ prompt, options = {} }: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query {
  return new ClassicQuery({ ...options }, prompt)
}
