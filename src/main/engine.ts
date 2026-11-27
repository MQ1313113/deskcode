import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { Options, PermissionUpdate, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { buildSpawnEnv, findClaude, trustedByClaudeCode } from './claude'
import { oplog, summarizeToolInput } from './oplog'
import { allTaskMeta, getSettings, getTaskMeta, isTrustedByApp, deleteTaskMeta, touchProject, upsertTaskMeta } from './store'
import { notify, resolveForTask } from './notify'
import type { ImageAttachment, PermissionDecision, PermissionMode, PermissionRequestInfo, SlashCommandInfo, TaskListItem, TaskMeta, TaskState } from '@shared/types'

// SDK 是 ESM 包，主进程以 CJS 打包，因此使用动态 import
type Sdk = typeof import('@anthropic-ai/claude-agent-sdk')
let sdkPromise: Promise<Sdk> | null = null
export const loadSdk = (): Promise<Sdk> => (sdkPromise ??= import('@anthropic-ai/claude-agent-sdk'))

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined
export function setEmitter(fn: Emit) {
  emit = fn
}

const IDLE_CLOSE_MS = 12 * 60_000 // 空闲一段时间后释放 claude 进程，下次发送时自动 resume

/** 供 SDK 消费的异步输入队列（流式输入模式） */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private buf: SDKUserMessage[] = []
  private waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null
  private closed = false
  push(m: SDKUserMessage) {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w({ value: m, done: false })
    } else this.buf.push(m)
  }
  close() {
    this.closed = true
    if (this.waiter) {
      this.waiter({ value: undefined as any, done: true })
      this.waiter = null
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.buf.length) return Promise.resolve({ value: this.buf.shift()!, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as any, done: true })
        return new Promise((res) => (this.waiter = res))
      },
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined as any, done: true })
      }
    }
  }
}

interface PendingPerm {
  info: PermissionRequestInfo
  suggestions?: PermissionUpdate[]
  resolve: (r: any) => void
  notifId?: string
}

interface Runtime {
  taskId: string
  cwd: string
  q: Query
  input: InputQueue
  abort: AbortController
  state: TaskState
  pending: Map<string, PendingPerm>
  interrupted: boolean
  idleTimer: NodeJS.Timeout | null
  stderrTail: string[]
  commands: SlashCommandInfo[]
}

const runtimes = new Map<string, Runtime>()
let lastCommands: SlashCommandInfo[] = []
export const getKnownCommands = () => lastCommands

function setState(rt: Runtime, state: TaskState) {
  if (rt.state === state) return
  rt.state = state
  emit('task:state', { taskId: rt.taskId, state, pendingCount: rt.pending.size })
}

function stateOf(id: string): { state: TaskState; pendingCount: number } {
  const rt = runtimes.get(id)
  return rt ? { state: rt.state, pendingCount: rt.pending.size } : { state: 'idle', pendingCount: 0 }
}

export function isTrusted(cwd: string): boolean {
  return isTrustedByApp(cwd) || trustedByClaudeCode(cwd)
}

function assertDir(cwd: string) {
  if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`工作目录不存在：${cwd}`)
}

// ---------- 任务列表 ----------
export async function listTasks(): Promise<TaskListItem[]> {
  const sdk = await loadSdk()
  let sessions: Awaited<ReturnType<Sdk['listSessions']>> = []
  try {
    sessions = await sdk.listSessions({ limit: 1500 })
  } catch (e) {
    console.error('[engine] listSessions 失败', e)
  }
  const metas = allTaskMeta()
  const out = new Map<string, TaskListItem>()
  const defaults = getSettings()
  for (const s of sessions) {
    const meta = metas[s.sessionId]
    if (!meta && !s.firstPrompt && !s.customTitle) continue
    const cwd = s.cwd ?? meta?.cwd ?? ''
    const st = stateOf(s.sessionId)
    out.set(s.sessionId, {
      id: s.sessionId,
      cwd,
      title: (s.customTitle || meta?.title || s.firstPrompt || s.summary || '新任务').replace(/\s+/g, ' ').slice(0, 80),
      pinned: meta?.pinned ?? false,
      archived: meta?.archived ?? false,
      createdAt: s.createdAt ?? meta?.createdAt ?? s.lastModified,
      updatedAt: Math.max(s.lastModified, meta?.updatedAt ?? 0),
      permissionMode: meta?.permissionMode ?? defaults.defaultPermissionMode,
      model: meta?.model ?? '',
      source: meta?.source ?? 'terminal',
      gitBranch: s.gitBranch,
      unread: meta?.unread ?? false,
      lastError: meta?.lastError,
      ...st
    })
  }
  // 刚创建、尚未写入会话文件的任务
  for (const meta of Object.values(metas)) {
    if (out.has(meta.id)) continue
    if (meta.source !== 'desk') continue
    out.set(meta.id, { ...meta, ...stateOf(meta.id) })
  }
  const list = [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  const seen = new Map<string, number>()
  for (const t of list) if (t.cwd && !seen.has(t.cwd)) seen.set(t.cwd, t.updatedAt)
  lastCwds = [...seen.entries()].slice(0, 60).map(([path, lastUsed]) => ({ path, lastUsed }))
  return list
}

/** 终端 / 桌面端用过的项目目录（按最近使用排序） */
let lastCwds: { path: string; lastUsed: number }[] = []
export async function knownProjectDirs() {
  if (!lastCwds.length) await listTasks()
  return lastCwds
}

export function taskItem(id: string): TaskListItem | null {
  const m = getTaskMeta(id)
  if (!m) return null
  return { ...m, ...stateOf(id) }
}

// ---------- 创建 / 发送 ----------
function buildContent(text: string, images: ImageAttachment[]): SDKUserMessage['message']['content'] {
  if (!images.length) return text
  const blocks: any[] = []
  if (text.trim()) blocks.push({ type: 'text', text })
  for (const img of images) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })
  return blocks
}

export async function createTask(p: { id?: string; cwd: string; text: string; images: ImageAttachment[]; permissionMode: PermissionMode; model: string }): Promise<TaskListItem> {
  assertDir(p.cwd)
  if (!isTrusted(p.cwd)) throw new Error('UNTRUSTED')
  const id = p.id || randomUUID()
  const title = p.text.replace(/\s+/g, ' ').trim().slice(0, 60) || (p.images.length ? '图片任务' : '新任务')
  upsertTaskMeta(id, { cwd: p.cwd, title, source: 'desk', permissionMode: p.permissionMode, model: p.model, createdAt: Date.now(), updatedAt: Date.now() })
  touchProject(p.cwd)
  oplog('user', 'task.create', { taskId: id, cwd: p.cwd, detail: `${title} · 模式 ${p.permissionMode}${p.model ? ' · 模型 ' + p.model : ''}` })
  const rt = await startRuntime(id, p.cwd, false, p.permissionMode, p.model)
  pushUser(rt, p.text, p.images)
  return taskItem(id)!
}

export async function sendMessage(taskId: string, text: string, images: ImageAttachment[]) {
  let rt = runtimes.get(taskId)
  const meta = getTaskMeta(taskId)
  if (!rt) {
    const info = await findSession(taskId)
    const cwd = meta?.cwd || info?.cwd || ''
    assertDir(cwd)
    if (!isTrusted(cwd)) throw new Error('UNTRUSTED')
    const mode = meta?.permissionMode ?? getSettings().defaultPermissionMode
    upsertTaskMeta(taskId, { cwd, permissionMode: mode, source: meta?.source ?? 'terminal' })
    rt = await startRuntime(taskId, cwd, true, mode, meta?.model ?? '')
  }
  pushUser(rt, text, images)
}

async function findSession(id: string) {
  const sdk = await loadSdk()
  try {
    return await sdk.getSessionInfo(id)
  } catch {
    return undefined
  }
}

function pushUser(rt: Runtime, text: string, images: ImageAttachment[]) {
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  rt.idleTimer = null
  rt.interrupted = false
  resolveForTask(rt.taskId, ['done', 'error'])
  upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: false, lastError: undefined })
  oplog('user', 'message.send', { taskId: rt.taskId, cwd: rt.cwd, detail: text || `[${images.length} 张图片]` })
  setState(rt, 'running')
  rt.input.push({ type: 'user', message: { role: 'user', content: buildContent(text, images) }, parent_tool_use_id: null } as SDKUserMessage)
}

// ---------- 运行时 ----------
async function startRuntime(taskId: string, cwd: string, resume: boolean, mode: PermissionMode, model: string): Promise<Runtime> {
  const sdk = await loadSdk()
  const loc = await findClaude()
  if (!loc) throw new Error('未找到 Claude Code。请打开「环境检测」完成一键安装。')
  const env = await buildSpawnEnv()
  const input = new InputQueue()
  const abort = new AbortController()

  const rt: Runtime = { taskId, cwd, q: undefined as any, input, abort, state: 'idle', pending: new Map(), interrupted: false, idleTimer: null, stderrTail: [], commands: [] }

  const options: Options = {
    cwd,
    env,
    pathToClaudeCodeExecutable: loc.path,
    permissionMode: mode,
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    abortController: abort,
    stderr: (d: string) => {
      rt.stderrTail.push(d)
      if (rt.stderrTail.length > 40) rt.stderrTail.shift()
    },
    canUseTool: (toolName, toolInput, o) => handleCanUse(rt, toolName, toolInput as Record<string, any>, o as any)
  }
  if (model) options.model = model
  if (resume) options.resume = taskId
  else options.sessionId = taskId

  rt.q = sdk.query({ prompt: input, options })
  runtimes.set(taskId, rt)
  emit('task:state', { taskId, state: 'idle', pendingCount: 0 })
  void consume(rt)
  return rt
}

async function consume(rt: Runtime) {
  let failed: string | null = null
  try {
    for await (const msg of rt.q) onMessage(rt, msg as any)
  } catch (e: any) {
    if (!rt.abort.signal.aborted) failed = String(e?.message ?? e)
  }
  // 进程结束：清理
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  for (const [, p] of rt.pending) p.resolve({ behavior: 'deny', message: '会话已结束' })
  rt.pending.clear()
  runtimes.delete(rt.taskId)
  if (failed) {
    const tail = rt.stderrTail.join('').trim().split('\n').slice(-6).join('\n')
    const msg = tail ? `${failed}\n${tail}` : failed
    upsertTaskMeta(rt.taskId, { lastError: msg })
    emit('task:event', { taskId: rt.taskId, msg: { type: 'deskcode_error', error: msg } })
    emit('task:state', { taskId: rt.taskId, state: 'error', pendingCount: 0 })
    oplog('system', 'task.error', { taskId: rt.taskId, cwd: rt.cwd, detail: msg })
    notify({ kind: 'error', level: 'strong', taskId: rt.taskId, title: '任务出错', body: `${titleOf(rt.taskId)}：${failed.slice(0, 120)}` })
  } else {
    emit('task:state', { taskId: rt.taskId, state: 'idle', pendingCount: 0 })
  }
  emit('tasks:changed', null)
}

const titleOf = (id: string) => getTaskMeta(id)?.title || '任务'

function onMessage(rt: Runtime, msg: any) {
  emit('task:event', { taskId: rt.taskId, msg })

  if (msg.type === 'system' && msg.subtype === 'init') {
    const cmds: SlashCommandInfo[] = (msg.slash_commands ?? []).map((n: string) => ({ name: n }))
    if (cmds.length) {
      rt.commands = cmds
      lastCommands = cmds
    }
    emit('task:init', { taskId: rt.taskId, model: msg.model, tools: msg.tools, permissionMode: msg.permissionMode, commands: cmds, mcp: msg.mcp_servers })
    oplog('system', 'session.init', { taskId: rt.taskId, cwd: rt.cwd, detail: `model=${msg.model}` })
    return
  }

  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type === 'tool_use') oplog('agent', `tool.${b.name}`, { taskId: rt.taskId, cwd: rt.cwd, detail: summarizeToolInput(b.name, b.input) })
    }
  }

  if (msg.type === 'result') {
    const rawText = Array.isArray(msg.errors) ? msg.errors.join('; ') : typeof msg.result === 'string' ? msg.result : ''
    const diagnostic = /^\s*\[ede_diagnostic\]/.test(rawText) || /^\s*\[Request interrupted/.test(rawText)
    const failed = !diagnostic && (msg.is_error || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error') && msg.subtype !== 'error_during_execution'))
    upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: true })
    if (rt.pending.size === 0) setState(rt, 'idle')
    rt.idleTimer = setTimeout(() => closeRuntime(rt.taskId), IDLE_CLOSE_MS)
    if (rt.interrupted || diagnostic) {
      oplog('system', 'turn.interrupted', { taskId: rt.taskId })
    } else if (failed) {
      const text = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join('; ') : String(msg.result ?? msg.subtype)
      oplog('system', 'turn.error', { taskId: rt.taskId, detail: text })
      notify({ kind: 'error', level: 'strong', taskId: rt.taskId, title: '任务失败', body: `${titleOf(rt.taskId)}：${text.slice(0, 140)}` })
    } else {
      oplog('system', 'turn.done', { taskId: rt.taskId, detail: `用时 ${Math.round((msg.duration_ms ?? 0) / 1000)}s · 花费 $${(msg.total_cost_usd ?? 0).toFixed(4)}` })
      notify({ kind: 'done', level: 'normal', taskId: rt.taskId, title: '任务已完成，等待你的下一步', body: `${titleOf(rt.taskId)}${typeof msg.result === 'string' && msg.result ? '：' + msg.result.replace(/\s+/g, ' ').slice(0, 100) : ''}` })
    }
    emit('tasks:changed', null)
  }
}

export function closeRuntime(taskId: string) {
  const rt = runtimes.get(taskId)
  if (!rt) return
  if (rt.state === 'running' || rt.pending.size) return // 忙碌中不关闭
  try {
    rt.input.close()
    rt.q.close()
  } catch {
    /* ignore */
  }
}

export function shutdownAll() {
  for (const rt of runtimes.values()) {
    try {
      for (const [, p] of rt.pending) p.resolve({ behavior: 'deny', message: '应用退出' })
      rt.abort.abort()
      rt.q.close()
    } catch {
      /* ignore */
    }
  }
  runtimes.clear()
}

// ---------- 审批 ----------
function handleCanUse(rt: Runtime, toolName: string, input: Record<string, any>, o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; blockedPath?: string; decisionReason?: string; toolUseID: string; requestId?: string; suppressAlwaysAllowRule?: boolean }): Promise<any> {
  return new Promise((resolve) => {
    const requestId = o.requestId ?? randomUUID()
    const info: PermissionRequestInfo = {
      requestId,
      taskId: rt.taskId,
      toolName,
      toolUseId: o.toolUseID,
      input,
      decisionReason: o.decisionReason,
      blockedPath: o.blockedPath,
      canAlwaysAllow: !!o.suggestions?.length && !o.suppressAlwaysAllowRule,
      createdAt: Date.now()
    }
    if (toolName === 'ExitPlanMode' && !String(input.plan ?? '').trim() && typeof input.planFilePath === 'string') {
      try {
        info.planText = readFileSync(input.planFilePath, 'utf8')
      } catch {
        /* 计划文件不可读，交给渲染进程从时间线兜底 */
      }
    }
    const pend: PendingPerm = { info, suggestions: o.suggestions, resolve }
    rt.pending.set(requestId, pend)
    o.signal?.addEventListener('abort', () => {
      if (rt.pending.delete(requestId)) {
        emit('perm:resolved', { taskId: rt.taskId, requestId })
        if (rt.pending.size === 0 && rt.state === 'waiting') setState(rt, 'running')
        resolve({ behavior: 'deny', message: '已取消' })
      }
    })
    setState(rt, 'waiting')
    emit('perm:request', info)
    const isQ = toolName === 'AskUserQuestion'
    const isPlan = toolName === 'ExitPlanMode'
    const kind = isQ ? 'question' : 'approval'
    const title = isQ ? 'Claude 在等你回答问题' : isPlan ? '计划已就绪，等你确认' : `需要你确认：${toolName}`
    const detail = isQ ? String(input?.questions?.[0]?.question ?? '') : isPlan ? '请查看计划并决定是否开始执行' : summarizeToolInput(toolName, input)
    notify({ kind, level: 'strong', taskId: rt.taskId, title, ref: requestId, body: `${titleOf(rt.taskId)}${detail ? ' · ' + detail.slice(0, 120) : ''}` })
    oplog('agent', 'permission.request', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}` })
  })
}

export function respondPermission(requestId: string, d: PermissionDecision) {
  for (const rt of runtimes.values()) {
    const p = rt.pending.get(requestId)
    if (!p) continue
    rt.pending.delete(requestId)
    const { info } = p
    if (d.behavior === 'allow') {
      const updatedPermissions: PermissionUpdate[] = []
      if (d.always && p.suggestions?.length) for (const s of p.suggestions) updatedPermissions.push({ ...(s as any), destination: 'session' })
      if (d.switchMode) updatedPermissions.push({ type: 'setMode', mode: d.switchMode as any, destination: 'session' })
      p.resolve({ behavior: 'allow', updatedInput: d.updatedInput ?? info.input, ...(updatedPermissions.length ? { updatedPermissions } : {}) })
      if (d.switchMode) {
        upsertTaskMeta(rt.taskId, { permissionMode: d.switchMode })
        emit('tasks:changed', null)
      }
      oplog('user', d.always ? 'permission.allow_always' : 'permission.allow', { taskId: rt.taskId, cwd: rt.cwd, detail: `${info.toolName} ${summarizeToolInput(info.toolName, info.input)}` })
    } else {
      p.resolve({ behavior: 'deny', message: d.message || '用户拒绝了这次操作，请换一种方式或先询问用户。' })
      oplog('user', 'permission.deny', { taskId: rt.taskId, cwd: rt.cwd, detail: `${info.toolName} ${summarizeToolInput(info.toolName, info.input)}${d.message ? ' · ' + d.message : ''}` })
    }
    resolveForTask(rt.taskId, ['approval', 'question'], requestId)
    emit('perm:resolved', { taskId: rt.taskId, requestId })
    if (rt.pending.size === 0) setState(rt, 'running')
    else emit('task:state', { taskId: rt.taskId, state: rt.state, pendingCount: rt.pending.size })
    return true
  }
  return false
}

export function pendingPermissions(): PermissionRequestInfo[] {
  const out: PermissionRequestInfo[] = []
  for (const rt of runtimes.values()) for (const p of rt.pending.values()) out.push(p.info)
  return out
}

// ---------- 控制 ----------
export async function interrupt(taskId: string) {
  const rt = runtimes.get(taskId)
  if (!rt) return
  rt.interrupted = true
  for (const [id, p] of rt.pending) {
    p.resolve({ behavior: 'deny', message: '用户中断了任务', interrupt: true })
    emit('perm:resolved', { taskId, requestId: id })
  }
  rt.pending.clear()
  resolveForTask(taskId, ['approval', 'question'])
  oplog('user', 'task.interrupt', { taskId, cwd: rt.cwd })
  try {
    await rt.q.interrupt()
  } catch (e) {
    console.warn('[engine] interrupt 失败', e)
  }
  setState(rt, 'idle')
}

export async function setPermissionMode(taskId: string, mode: PermissionMode) {
  const prev = getTaskMeta(taskId)?.permissionMode
  upsertTaskMeta(taskId, { permissionMode: mode })
  const rt = runtimes.get(taskId)
  if (rt) await rt.q.setPermissionMode(mode as any)
  oplog('user', 'task.mode', { taskId, detail: `${prev ?? '?'} → ${mode}` })
  emit('tasks:changed', null)
}

export async function setModel(taskId: string, model: string) {
  upsertTaskMeta(taskId, { model })
  const rt = runtimes.get(taskId)
  if (rt) await rt.q.setModel(model || undefined)
  oplog('user', 'task.model', { taskId, detail: model || '默认' })
  emit('tasks:changed', null)
}

// ---------- 管理 ----------
export async function renameTask(taskId: string, title: string) {
  const t = title.trim()
  if (!t) return
  upsertTaskMeta(taskId, { title: t })
  try {
    const sdk = await loadSdk()
    await sdk.renameSession(taskId, t)
  } catch {
    /* 会话文件可能尚未生成 */
  }
  oplog('user', 'task.rename', { taskId, detail: t })
}

export function patchTask(taskId: string, p: Partial<Pick<TaskMeta, 'pinned' | 'archived' | 'unread'>>) {
  const prev = getTaskMeta(taskId)
  upsertTaskMeta(taskId, p)
  if (p.pinned !== undefined) oplog('user', p.pinned ? 'task.pin' : 'task.unpin', { taskId })
  if (p.archived !== undefined) oplog('user', p.archived ? 'task.archive' : 'task.unarchive', { taskId })
  void prev
}

export async function deleteTask(taskId: string) {
  const rt = runtimes.get(taskId)
  if (rt) {
    rt.abort.abort()
    try {
      rt.q.close()
    } catch {
      /* ignore */
    }
  }
  try {
    const sdk = await loadSdk()
    await sdk.deleteSession(taskId)
  } catch (e) {
    console.warn('[engine] deleteSession 失败', e)
  }
  deleteTaskMeta(taskId)
  resolveForTask(taskId, ['approval', 'question', 'done', 'error'])
  oplog('user', 'task.delete', { taskId })
}

export async function loadHistory(taskId: string): Promise<any[]> {
  const sdk = await loadSdk()
  const meta = getTaskMeta(taskId)
  try {
    return await sdk.getSessionMessages(taskId, meta?.cwd ? { dir: meta.cwd } : undefined)
  } catch {
    try {
      return await sdk.getSessionMessages(taskId)
    } catch {
      return []
    }
  }
}

export function projectName(cwd: string) {
  return basename(cwd) || cwd
}
