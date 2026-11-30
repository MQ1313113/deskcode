import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import type { Options, PermissionUpdate, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { buildSpawnEnv, findClaude, trustedByClaudeCode } from './claude'
import { oplog, summarizeToolInput } from './oplog'
import { addOutputs, allTaskMeta, getSettings, getTaskMeta, isTrustedByApp, deleteTaskMeta, projectCreatedAt, touchProject, upsertTaskMeta } from './store'
import { notify, resolveForTask } from './notify'
import { isExistingFile, scanChangedFiles } from './files'
import { bgEndForTask, bgRunningFor, bgUpsert, setBgStopper } from './services'
import { SERVICE_PROMPT, SERVICE_READONLY, buildServiceTools } from './serviceTools'
import { updateFromSession } from './models'
import { PREVIEW_MARK, baseNameOf, normalize, resolveIn } from '@shared/files'
import { MAX_ATTACHMENTS, buildAttachmentBlock, stripAttachmentText, type FileAttachment } from '@shared/attachments'
import type { ImageAttachment, OutputFile, PermissionDecision, PermissionMode, PermissionRequestInfo, SlashCommandInfo, TaskListItem, TaskMeta, TaskState } from '@shared/types'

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
  turnStart: number // 本轮开始时间（用于扫描本轮产出的文件）
  turnFiles: Set<string> // 本轮通过写入 / 编辑工具改动的文件
  bgCmds: Map<string, { command: string; description: string }> // 后台运行的 Bash：tool_use_id → 命令
  toolIds: Map<string, string[]> // 工具名 + 参数 → tool_use_id（工具内确认卡片关联到时间线）
  attached: Map<string, boolean> // 用户随消息附上的文件 / 文件夹（规范化路径 → 是否文件夹），Claude 读取时不再询问
}

const runtimes = new Map<string, Runtime>()
let lastCommands: SlashCommandInfo[] = []
export const getKnownCommands = () => lastCommands

// 面板里点“停止”时，通过会话停止 Claude 的后台命令
setBgStopper(async (taskId, bgId) => {
  const rt = runtimes.get(taskId)
  if (!rt) return false
  try {
    await rt.q.stopTask(bgId)
    return true
  } catch {
    return false
  }
})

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
      title: (stripAttachmentText(s.customTitle || '') || meta?.title || stripAttachmentText(s.firstPrompt || '') || stripAttachmentText(s.summary || '') || '新任务').replace(/\s+/g, ' ').slice(0, 80),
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
function buildContent(text: string, images: ImageAttachment[], files: FileAttachment[]): SDKUserMessage['message']['content'] {
  if (!images.length && !files.length) return text
  const blocks: any[] = []
  if (text.trim()) blocks.push({ type: 'text', text })
  for (const img of images) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })
  if (files.length) blocks.push({ type: 'text', text: buildAttachmentBlock(files) })
  return blocks
}

/** 校验渲染进程传来的附件：必须是存在的绝对路径；顺带补上大小 / 是否文件夹 */
export function sanitizeFiles(list: unknown): FileAttachment[] {
  if (!Array.isArray(list)) return []
  const out: FileAttachment[] = []
  const seen = new Set<string>()
  for (const f of list as any[]) {
    const path = typeof f?.path === 'string' ? f.path.trim() : ''
    if (!path || /[\r\n]/.test(path) || !(path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\'))) continue
    const k = pathKey(path)
    if (seen.has(k)) continue
    try {
      const st = statSync(path)
      seen.add(k)
      out.push({ path, name: baseNameOf(path.replace(/[\\/]+$/, '')) || path, size: st.isDirectory() ? undefined : st.size, isDir: st.isDirectory(), inline: !!f?.inline && !st.isDirectory() })
    } catch {
      /* 文件已不存在：跳过 */
    }
    if (out.length >= MAX_ATTACHMENTS) break
  }
  return out
}

const pathKey = (p: string) => {
  const n = normalize(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' || /^[A-Za-z]:/.test(n) ? n.toLowerCase() : n
}

function rememberAttached(rt: Runtime, files: FileAttachment[]) {
  if (!files.length) return
  for (const f of files) rt.attached.set(pathKey(f.path), !!f.isDir)
  const keys = [...rt.attached.entries()].slice(-100)
  upsertTaskMeta(rt.taskId, { attached: keys.map(([k, d]) => (d ? k + '/' : k)) })
}

/** 用户附上的文件（或附上的文件夹里的内容）：只读工具直接放行，不再弹确认 */
function isAttachedPath(rt: Runtime, p: unknown): boolean {
  if (typeof p !== 'string' || !p.trim() || !rt.attached.size) return false
  const k = pathKey(resolveIn(rt.cwd, p, homedir()))
  for (const [a, dir] of rt.attached) if (k === a || (dir && k.startsWith(a + '/'))) return true
  return false
}
const ATTACH_READ_TOOLS: Record<string, (i: Record<string, any>) => unknown> = {
  Read: (i) => i.file_path,
  NotebookRead: (i) => i.notebook_path,
  Glob: (i) => i.path,
  Grep: (i) => i.path,
  LS: (i) => i.path
}

const fileSummary = (images: ImageAttachment[], files: FileAttachment[]) => {
  const extra = files.filter((f) => !f.inline).length
  return [images.length ? `${images.length} 张图片` : '', extra ? `${extra} 个文件` : ''].filter(Boolean).join('、')
}

export async function createTask(p: { id?: string; cwd: string; text: string; images: ImageAttachment[]; files?: FileAttachment[]; permissionMode: PermissionMode; model: string }): Promise<TaskListItem> {
  assertDir(p.cwd)
  if (!isTrusted(p.cwd)) throw new Error('UNTRUSTED')
  const id = p.id || randomUUID()
  const files = sanitizeFiles(p.files)
  const named = files.filter((f) => !f.inline).map((f) => f.name)
  const title = p.text.replace(/\s+/g, ' ').trim().slice(0, 60) || (named.length ? named.slice(0, 3).join('、').slice(0, 60) + (named.length > 3 ? ` 等 ${named.length} 个文件` : '') : p.images.length ? '图片任务' : '新任务')
  upsertTaskMeta(id, { cwd: p.cwd, title, source: 'desk', permissionMode: p.permissionMode, model: p.model, createdAt: Date.now(), updatedAt: Date.now() })
  touchProject(p.cwd)
  oplog('user', 'task.create', { taskId: id, cwd: p.cwd, detail: `${title} · 模式 ${p.permissionMode}${p.model ? ' · 模型 ' + p.model : ''}` })
  const rt = await startRuntime(id, p.cwd, false, p.permissionMode, p.model)
  pushUser(rt, p.text, p.images, files)
  return taskItem(id)!
}

export async function sendMessage(taskId: string, text: string, images: ImageAttachment[], rawFiles?: FileAttachment[]) {
  const files = sanitizeFiles(rawFiles)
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
  pushUser(rt, text, images, files)
}

async function findSession(id: string) {
  const sdk = await loadSdk()
  try {
    return await sdk.getSessionInfo(id)
  } catch {
    return undefined
  }
}

function pushUser(rt: Runtime, text: string, images: ImageAttachment[], files: FileAttachment[] = []) {
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  rt.idleTimer = null
  rt.interrupted = false
  if (rt.state !== 'running' && rt.state !== 'waiting') {
    rt.turnStart = Date.now()
    rt.turnFiles = new Set()
  }
  resolveForTask(rt.taskId, ['done', 'error'])
  upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: false, lastError: undefined })
  rememberAttached(rt, files)
  const att = fileSummary(images, files)
  oplog('user', 'message.send', { taskId: rt.taskId, cwd: rt.cwd, detail: (text.trim() ? text : '') + (att ? `${text.trim() ? ' ' : ''}[${att}${files.length ? '：' + files.map((f) => f.name).join('、').slice(0, 200) : ''}]` : '') })
  setState(rt, 'running')
  rt.input.push({ type: 'user', message: { role: 'user', content: buildContent(text, images, files) }, parent_tool_use_id: null } as SDKUserMessage)
}

// ---------- 运行时 ----------
// 告诉 Claude：它运行在带内置预览的桌面客户端里，展示文件请用 show_file，不要去开外部应用
const DESK_PROMPT = [
  'You are running inside DeskCode, a desktop GUI client for Claude Code. The user reads your work in a chat window that has a built-in file previewer.',
  'Whenever you want the user to look at a file (an image or chart you generated, a PDF, an HTML page, Markdown, a spreadsheet, a Word/PowerPoint document, audio/video, or any other output file), call the mcp__deskcode__show_file tool with its path.',
  'Do NOT run `open`, `xdg-open`, `start`, `explorer` or similar commands to launch external apps just to view a file; DeskCode intercepts those commands and shows the file in-app instead.',
  SERVICE_PROMPT
].join('\n')


/** 让客户端在预览窗格里打开文件，并记为本任务的产出 */
function showFile(rt: Runtime, path: string, title?: string) {
  addOutputs(rt.taskId, [{ path, ts: Date.now(), src: 'show' }])
  emit('outputs:changed', { taskId: rt.taskId })
  emit('preview:show', { taskId: rt.taskId, path, title })
  oplog('agent', 'file.show', { taskId: rt.taskId, cwd: rt.cwd, detail: path })
}

/** 简单的 POSIX 风格参数切分（支持单双引号与反斜杠转义） */
function shellSplit(s: string): string[] | null {
  const out: string[] = []
  let cur = ''
  let has = false
  let q: '"' | "'" | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q === "'") {
      if (c === "'") q = null
      else cur += c
    } else if (q === '"') {
      if (c === '"') q = null
      else if (c === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i]
      else cur += c
    } else if (c === "'" || c === '"') {
      q = c
      has = true
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i]
      has = true
    } else if (/\s/.test(c)) {
      if (cur || has) out.push(cur)
      cur = ''
      has = false
    } else {
      cur += c
      has = true
    }
  }
  if (q) return null
  if (cur || has) out.push(cur)
  return out
}

/** 识别 “open 文件” 一类只为查看文件而打开外部应用的命令；返回要预览的文件，不是则返回 null */
export function openTargets(command: string, cwd: string): string[] | null {
  const c = (command || '').trim()
  if (!c || c.length > 2000) return null
  // 复合命令（管道、重定向、&&、子命令等）不拦截
  if (/[;&|<>`\n]|\$\(/.test(c.replace(/"[^"]*"|'[^']*'/g, '""'))) return null
  const args = shellSplit(c)
  if (!args || !args.length) return null
  let cmd = baseNameOf(args[0]).toLowerCase().replace(/\.exe$/, '')
  let rest = args.slice(1)
  if (cmd === 'cmd' && /^\/c$/i.test(rest[0] ?? '')) {
    cmd = (rest[1] ?? '').toLowerCase()
    rest = rest.slice(2)
  }
  let files: string[] = []
  if (cmd === 'open') {
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k]
      if (a === '-a' || a === '-b') {
        k++
        continue
      }
      if (a === '-R' || a === '--reveal' || a === '--args') return null
      if (a.startsWith('-')) continue
      files.push(a)
    }
  } else if (cmd === 'xdg-open' || cmd === 'explorer' || cmd === 'invoke-item' || cmd === 'ii' || cmd === 'start-process' || cmd === 'gio') {
    files = rest.filter((a) => a && !a.startsWith('-') && a !== 'open')
  } else if (cmd === 'start') {
    files = rest.filter((a) => a && !a.startsWith('/'))
  } else return null
  if (!files.length || files.some((f) => /^[a-z][a-z0-9+.-]*:\/\//i.test(f) && !f.startsWith('file://'))) return null
  const abs = files.map((f) => resolveIn(cwd, f, homedir()))
  return abs.every(isExistingFile) ? abs : null
}

async function collectTurnOutputs(rt: Runtime) {
  const written = [...rt.turnFiles].filter(isExistingFile)
  rt.turnFiles = new Set()
  let scanned: string[] = []
  try {
    // 刚新建的项目：创建时写入的 CLAUDE.md 等不算这一轮的产出
    scanned = await scanChangedFiles(rt.cwd, Math.max(rt.turnStart - 2000, projectCreatedAt(rt.cwd) + 1))
  } catch {
    /* ignore */
  }
  const now = Date.now()
  const recs: OutputFile[] = [...written.map((path) => ({ path, ts: now, src: 'write' as const })), ...scanned.filter((p) => !written.includes(p)).map((path) => ({ path, ts: now, src: 'scan' as const }))]
  if (!recs.length) return
  addOutputs(rt.taskId, recs)
  emit('outputs:changed', { taskId: rt.taskId })
}

async function startRuntime(taskId: string, cwd: string, resume: boolean, mode: PermissionMode, model: string): Promise<Runtime> {
  const sdk = await loadSdk()
  const loc = await findClaude()
  if (!loc) throw new Error('未找到 Claude Code。请打开「环境检测」完成一键安装。')
  const env = await buildSpawnEnv()
  const input = new InputQueue()
  const abort = new AbortController()

  const rt: Runtime = { taskId, cwd, q: undefined as any, input, abort, state: 'idle', pending: new Map(), interrupted: false, idleTimer: null, stderrTail: [], commands: [], turnStart: Date.now(), turnFiles: new Set(), bgCmds: new Map(), toolIds: new Map(), attached: new Map() }
  for (const k of getTaskMeta(taskId)?.attached ?? []) rt.attached.set(k.replace(/\/$/, ''), k.endsWith('/'))

  // DeskCode 自带的工具：在客户端里展示文件
  const deskServer = sdk.createSdkMcpServer({
    name: 'deskcode',
    version: '1.0.0',
    tools: [
      sdk.tool(
        'show_file',
        'Show a local file to the user in the DeskCode built-in previewer (images, charts, PDF, HTML, Markdown, code/text, CSV/Excel, Word, PowerPoint, audio, video). Use this instead of `open`/`start`/`xdg-open` whenever the user should look at a file.',
        { path: z.string().describe('Absolute path, or a path relative to the current working directory'), title: z.string().optional().describe('Optional short caption shown to the user') },
        async (args) => {
          const p = resolveIn(rt.cwd, args.path, homedir())
          if (!isExistingFile(p)) return { content: [{ type: 'text', text: `File not found: ${p}` }], isError: true }
          showFile(rt, p, args.title)
          return { content: [{ type: 'text', text: `The file is now open in the DeskCode previewer for the user: ${p}` }] }
        },
        { annotations: { readOnlyHint: true } }
      ),
      ...buildServiceTools(sdk, {
        taskId,
        cwd: () => rt.cwd,
        confirm: (toolName, toolInput, signal) => {
          const id = rt.toolIds.get(toolKey(toolName, toolInput))?.shift() ?? rt.toolIds.get(toolName)?.pop() ?? randomUUID()
          return handleCanUse(rt, toolName, toolInput, { signal: signal ?? new AbortController().signal, toolUseID: id, forced: true })
        }
      })
    ]
  })

  const options: Options = {
    cwd,
    env,
    pathToClaudeCodeExecutable: loc.path,
    permissionMode: mode,
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: DESK_PROMPT },
    settingSources: ['user', 'project', 'local'],
    mcpServers: { deskcode: deskServer },
    // service_add 在工具内部自己弹确认卡片（任何权限模式下都要用户确认），所以这里放行，避免问两次
    allowedTools: ['mcp__deskcode__show_file', ...SERVICE_READONLY, 'mcp__deskcode__service_add'],
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash|PowerShell',
          hooks: [
            async (input: any) => {
              const files = openTargets(String(input?.tool_input?.command ?? ''), rt.cwd)
              if (!files) return { continue: true }
              files.forEach((f, i) => (i === 0 ? showFile(rt, f) : addOutputs(rt.taskId, [{ path: f, ts: Date.now(), src: 'show' }])))
              oplog('system', 'file.open.intercept', { taskId: rt.taskId, cwd: rt.cwd, detail: String(input?.tool_input?.command ?? '') })
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: `${PREVIEW_MARK}：${files.map((f) => baseNameOf(f)).join('、')}。The user is already looking at this file in DeskCode's built-in previewer, so there is no need to open an external app. Next time call the mcp__deskcode__show_file tool to show files.`
                }
              }
            }
          ]
        }
      ]
    },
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
  bgEndForTask(rt.taskId)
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

/** 工具内确认卡片关联到时间线上的 tool_use：按工具名 + 名称 + 命令匹配 */
const toolKey = (name: string, i: Record<string, any>) => `${name}\n${String(i?.name ?? '')}\n${String(i?.command ?? '')}`

/** 站内信 / 系统通知里“需要你确认：…”用的中文操作名 */
const PERM_VERB: Record<string, string> = {
  Bash: '运行命令',
  Write: '写入文件',
  Edit: '修改文件',
  MultiEdit: '修改文件',
  NotebookEdit: '修改笔记本',
  WebFetch: '访问网页',
  WebSearch: '搜索网络',
  mcp__deskcode__service_start: '启动服务',
  mcp__deskcode__service_stop: '停止服务',
  mcp__deskcode__service_restart: '重启服务'
}
const BG_STATUS: Record<string, 'completed' | 'failed' | 'stopped'> = { completed: 'completed', failed: 'failed', stopped: 'stopped', killed: 'stopped', cancelled: 'stopped', canceled: 'stopped', error: 'failed' }

/** Claude 的后台命令（Bash run_in_background / Ctrl+B 转入后台）→ 服务面板的“后台命令”区 */
function trackBackground(rt: Runtime, msg: any) {
  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_use') continue
      if (b.name === 'Bash' || b.name === 'PowerShell') rt.bgCmds.set(b.id, { command: String(b.input?.command ?? ''), description: String(b.input?.description ?? '') })
      if (typeof b.name === 'string' && b.name.startsWith('mcp__deskcode__service_')) {
        for (const key of [toolKey(b.name, b.input ?? {}), b.name]) {
          const a = rt.toolIds.get(key) ?? []
          a.push(b.id)
          if (a.length > 20) a.shift()
          rt.toolIds.set(key, a)
        }
      }
    }
    return
  }
  if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_result') continue
      const cmd = rt.bgCmds.get(b.tool_use_id)
      if (!cmd) continue
      const t = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: any) => c?.text ?? '').join('\n') : ''
      const m = /running in background with ID:\s*([\w-]+)/i.exec(t)
      if (m) {
        // 形如 “Output is being written to: /tmp/…/tasks/b1.output. You will be notified …”（整段在一行里；Windows 路径可能带空格）
        const out = (/Output is being written to:\s*(.+?\.output)(?=[.\s]|$)/i.exec(t) ?? /Output is being written to:\s*(\S+?)\.?(?=\s|$)/i.exec(t))?.[1]?.trim()
        bgUpsert({ id: m[1], taskId: rt.taskId, project: rt.cwd, command: cmd.command, description: cmd.description, outputFile: out, status: 'running' })
      } else rt.bgCmds.delete(b.tool_use_id)
    }
    return
  }
  if (msg.type !== 'system') return
  if (msg.subtype === 'task_started' && msg.task_id) {
    if (msg.task_type && msg.task_type !== 'local_bash') return
    const cmd = rt.bgCmds.get(msg.tool_use_id)
    if (msg.is_backgrounded === false) return
    bgUpsert({ id: msg.task_id, taskId: rt.taskId, project: rt.cwd, command: cmd?.command ?? '', description: String(msg.description ?? cmd?.description ?? ''), status: 'running' })
  } else if (msg.subtype === 'task_updated' && msg.task_id) {
    const p = msg.patch ?? {}
    if (p.is_backgrounded === true) bgUpsert({ id: msg.task_id, taskId: rt.taskId, project: rt.cwd, description: String(msg.description ?? ''), status: 'running' })
    const st = BG_STATUS[String(p.status ?? '')]
    if (st) bgUpsert({ id: msg.task_id, taskId: rt.taskId, status: st, endedAt: p.end_time ? Number(new Date(p.end_time)) || Date.now() : undefined })
  } else if (msg.subtype === 'task_notification' && msg.task_id) {
    const st = BG_STATUS[String(msg.status ?? '')] ?? 'completed'
    bgUpsert({ id: msg.task_id, taskId: rt.taskId, status: st, outputFile: msg.output_file || undefined })
  } else if (msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
    for (const t of msg.tasks) {
      if (!t?.task_id || (t.task_type && t.task_type !== 'local_bash')) continue
      bgUpsert({ id: t.task_id, taskId: rt.taskId, project: rt.cwd, description: String(t.description ?? ''), status: 'running' })
    }
  }
}

function onMessage(rt: Runtime, msg: any) {
  emit('task:event', { taskId: rt.taskId, msg })
  try {
    trackBackground(rt, msg)
  } catch (e) {
    console.error('[engine] 跟踪后台命令失败', e)
  }

  if (msg.type === 'system' && msg.subtype === 'init') {
    const cmds: SlashCommandInfo[] = (msg.slash_commands ?? []).map((n: string) => ({ name: n }))
    if (cmds.length) {
      rt.commands = cmds
      lastCommands = cmds
    }
    emit('task:init', { taskId: rt.taskId, model: msg.model, tools: msg.tools, permissionMode: msg.permissionMode, commands: cmds, mcp: msg.mcp_servers })
    oplog('system', 'session.init', { taskId: rt.taskId, cwd: rt.cwd, detail: `model=${msg.model}` })
    // 真实会话加载了全部设置：用它的模型列表校正下拉框（不产生 API 请求）
    rt.q
      .supportedModels()
      .then((m) => updateFromSession(m as any, rt.cwd))
      .catch(() => undefined)
    return
  }

  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_use') continue
      oplog('agent', `tool.${b.name}`, { taskId: rt.taskId, cwd: rt.cwd, detail: summarizeToolInput(b.name, b.input) })
      const fp = b.input?.file_path ?? b.input?.notebook_path
      if (typeof fp === 'string' && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) rt.turnFiles.add(resolveIn(rt.cwd, fp, homedir()))
    }
  }

  if (msg.type === 'result') {
    void collectTurnOutputs(rt)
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
  if (bgRunningFor(taskId)) {
    // 还有后台命令在跑：关掉会话进程会把它们一起结束，晚点再看
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = setTimeout(() => closeRuntime(taskId), IDLE_CLOSE_MS)
    return
  }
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
function handleCanUse(rt: Runtime, toolName: string, input: Record<string, any>, o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; blockedPath?: string; decisionReason?: string; toolUseID: string; requestId?: string; suppressAlwaysAllowRule?: boolean; forced?: boolean }): Promise<any> {
  const pick = ATTACH_READ_TOOLS[toolName]
  if (pick && !o.forced && isAttachedPath(rt, pick(input ?? {}))) {
    oplog('system', 'permission.auto', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}（用户附上的文件）` })
    return Promise.resolve({ behavior: 'allow', updatedInput: input })
  }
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
    const isSvc = toolName === 'mcp__deskcode__service_add'
    const kind = isQ ? 'question' : 'approval'
    const title = isQ ? 'Claude 在等你回答问题' : isPlan ? '计划已就绪，等你确认' : isSvc ? `Claude 想添加服务：${String(input.name ?? '')}` : `需要你确认：${PERM_VERB[toolName] ?? toolName.replace(/^mcp__.+?__/, '')}`
    const detail = isQ ? String(input?.questions?.[0]?.question ?? '') : isPlan ? '请查看计划并决定是否开始执行' : isSvc ? String(input.command ?? '') : summarizeToolInput(toolName, input)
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
