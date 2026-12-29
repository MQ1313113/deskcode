import { randomUUID } from 'node:crypto'
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Options, PermissionUpdate, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { buildSpawnEnv, findClaude, loadShellEnv, NONESSENTIAL_OFF, resolveClaudeConnection, trustedByClaudeCode } from './claude'
import { oplog, summarizeToolInput } from './oplog'
import type { SessionAction, SessionKind, SessionPart, ContextInfo } from '@shared/context'
import { riskDetails } from '@shared/context'
import { summarizeContext, getParts, sessionOwners, readConversation, sessionOf, configureSessionReader } from './sessions'
import { commitTaskSession, addOutputs, setDeliveryOutputs, allTaskMeta, getSettings, getTaskMeta, isTrustedByApp, deleteTaskMeta, myProjects, projectCreatedAt, projectNames, projectPrefs, touchProject, trustPath, upsertTaskMeta } from './store'
import { carryProjectMemory, clearMemory, copyMemory, createTaskDir, listMemory, memoryZoneOf, projectMemoryDir, readMemoryFile, samePlace, taskMemoryDir } from './taskdir'
import { closeStale, notify, resolveForTask } from './notify'
import { isExistingFile, scanChangedFiles } from './files'
import { bgEndForTask, bgRunningFor, bgUpsert, setBgStopper } from './services'
import { SERVICE_PROMPT, SERVICE_READONLY, buildServiceTools } from './serviceTools'
import { captureModelContext, captureResolvedModelContext, listModels, updateFromSession, type ModelContext } from './models'
import { mapMoved, movesOf, onFolderMoved, replacePrefix, setTaskDirs, syncFolders } from './folders'
import { PREVIEW_MARK, baseNameOf, isAbsPath, normalize, resolveIn } from '@shared/files'
import { MAX_ATTACHMENTS, buildAttachmentBlock, stripAttachmentText, type FileAttachment } from '@shared/attachments'
import { effortError, effortModelFor, isTaskEffort, type SetEffortResult, type TaskEffort } from '@shared/effort'
import { toEntries } from '@shared/models'
import type { ImageAttachment, LostPerm, MemScope, MemoryInfo, MemoryMode, OutputFile, PermissionDecision, PermissionMode, PermissionRequestInfo, SlashCommandInfo, TaskListItem, TaskMeta, TaskSetup, TaskState } from '@shared/types'
import { isPermissionMode, normalizePermissionMode } from '@shared/permissions'
import { deriveTaskState, type TaskStateSnapshot } from '@shared/task-state'
import { TaskTurns } from './taskTurns'
import { validateDeliveryPaths } from '@shared/delivery-records'
import { recordConversationMessage, deleteArchivedConversation, configureArchiveJSON } from './conversationArchive'
import { HistoryPageService } from './historyPages'
import type { HistoryPage, HistoryRequest } from '@shared/history'
import { HistoryDiskCache } from './historyDiskCache'
import { historySourceFingerprint } from './historySources'
import { parseHistoryJSON, stringifyHistoryJSON, canonicalHistoryJSON, readLocalSessionMessages, restoreHistoryInBackground } from './historyWork'
import { configureHistoryParsing } from './compactHistory'

configureArchiveJSON({ parse: parseHistoryJSON, stringify: stringifyHistoryJSON, canonical: canonicalHistoryJSON })
configureSessionReader(async (sessionId, options) => readLocalSessionMessages(sessionId, options, await historyClaudeRoot()))
configureHistoryParsing({ parse: parseHistoryJSON, restore: restoreHistoryInBackground })
async function historyClaudeRoot(): Promise<string> {
  try { return process.env.CLAUDE_CONFIG_DIR || (await loadShellEnv()).CLAUDE_CONFIG_DIR || join(homedir(), '.claude') }
  catch { return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') }
}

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
    if (this.closed) throw new Error('会话输入队列已关闭，本条消息未发送。')
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w({ value: m, done: false })
    } else this.buf.push(m)
  }
  close() {
    this.closed = true
    this.buf = []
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

interface QueuedInput {
  uuid: string
  message: SDKUserMessage
  files: FileAttachment[]
  compact: boolean
}

interface PendingPerm {
  info: PermissionRequestInfo
  suggestions?: PermissionUpdate[]
  resolve: (r: any) => void
  notifId?: string
  cleanup?: () => void
  signal?: AbortSignal
}

interface Runtime {
  sessionId: string
  usageRevision: number
  manualCompact?: boolean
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
  pendingWrites: Map<string, string> // 收到成功回执后才记为写入
  turnFiles: Set<string> // 本轮通过写入 / 编辑工具改动的文件
  deliveryCalls?: { id: string; turnId?: string; child: boolean; key: string }[]
  deliverySeenIds?: Set<string> // 整个 runtime 保留，消费后不能重放并重新绑定到下一轮。
  bgCmds: Map<string, { command: string; description: string }> // 后台运行的 Bash：tool_use_id → 命令
  toolIds: Map<string, string[]> // 工具名 + 参数 → tool_use_id（工具内确认卡片关联到时间线）
  attached: Map<string, boolean> // 用户随消息附上的文件 / 文件夹（规范化路径 → 是否文件夹），Claude 读取时不再询问
  restartSoon?: boolean // 文件夹改名 / 项目归属或项目说明变了：这一轮结束后关掉进程，下次按新的设置继续
  extraDir?: string // 作为附加目录交给 Claude 的项目文件夹（任务被移进了别的项目）
  memKey?: string // 这个会话进程用的记忆位置：目录路径 / off / default（沿用 Claude Code 原来的位置）
  memDir?: string // 记忆文件夹（按项目 / 按任务时；default 与 off 为空）
  env: Record<string, string> // 启动这个会话时用的环境变量（找 Claude Code 配置文件夹用）
  notes?: Note[] // 下一条用户消息里要捎给 Claude 的说明（文件夹改过名、移进了项目……）
  mode: PermissionMode
  serviceActions: number // 内部服务 handler 仍在执行时，不可重建会话
  model: string // 这个进程创建时的模型；用户的新选择只作用于下一条输入
  effort: TaskEffort
  modelContext: ModelContext
  connectionNoticeFp?: string // 配置变更只提醒一次，不打断当前执行
  turns: TaskTurns<QueuedInput>
  readonly queuedInputs: number // 本地排队 + 已派发 + SDK 明示的排队；不能在中间重建
  stopping?: boolean
  retired?: boolean // 旧 runtime 退出后不能删掉/污染同任务新 runtime
}
/** 捎给 Claude 的说明；送出后把 patch 写进任务记录（记下已经说过，下次不再重复） */
interface Note {
  text: string
  patch?: Partial<TaskMeta>
}

const runtimes = new Map<string, Runtime>()
const modeSwitching = new Set<string>()
const inputLocks = new Map<string, Promise<unknown>>()
const inputEpochs = new Map<string, number>() // 停止也撤销尚在输入锁/启动检查里等待的旧发送。
/** 同任务的发送与选择按 IPC 到达顺序执行，不能在异步启动间隙偷换已发输入的配置。 */
function withTaskInput<T>(taskId: string, action: () => Promise<T>): Promise<T> {
  const previous = inputLocks.get(taskId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(action)
  inputLocks.set(taskId, next)
  void next.finally(() => { if (inputLocks.get(taskId) === next) inputLocks.delete(taskId) }).catch(() => undefined)
  return next
}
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
  if (rt.retired || runtimes.get(rt.taskId) !== rt) return
  rt.state = state
  emit('task:state', { taskId: rt.taskId, ...snapshot(rt) })
}

function snapshot(rt: Runtime): TaskStateSnapshot {
  return { state: rt.state, pendingCount: rt.pending.size, queuedCount: rt.turns.queuedCount, turnActive: rt.turns.turnActive }
}
function syncState(rt: Runtime) {
  setState(rt, deriveTaskState(rt.pending.size, rt.turns.turnActive, rt.turns.queuedCount))
}
function stateOf(id: string): TaskStateSnapshot {
  const rt = runtimes.get(id)
  return rt ? snapshot(rt) : { state: 'idle', pendingCount: 0, queuedCount: 0, turnActive: false }
}

export function isTrusted(cwd: string): boolean {
  return isTrustedByApp(cwd) || trustedByClaudeCode(cwd)
}

function assertDir(cwd: string) {
  if (!isDir(cwd)) throw new Error(`项目文件夹不存在：${cwd}。如果是在访达 / 资源管理器里改了文件夹名，可在左侧该项目的菜单里选「找到改名后的文件夹…」；如果文件夹已经删了，可以把这个任务移到别的项目，之后就在那个项目的文件夹里继续对话`)
}
const isDir = (p: string | undefined) => {
  try {
    return !!p && existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * 没有移到别的项目时任务所在的分组：包含任务文件夹的、你新建 / 添加的项目（取最深的那个），否则就是任务文件夹本身。
 * 这样在项目的子文件夹里（例如终端里 cd 进去）开始的会话，也归到这个项目下。主文件夹和磁盘根目录不算“上级项目”。
 */
export function homeOf(cwd: string): string {
  if (!cwd) return cwd
  const k = pathKey(cwd)
  const home = pathKey(homedir())
  let best = ''
  let bestLen = -1
  for (const p of myProjects()) {
    const pk = pathKey(p.path)
    if (k === pk) return p.path
    if (pk === home || pk.split('/').filter(Boolean).length < 2) continue
    if (k.startsWith(pk + '/') && pk.length > bestLen) {
      best = p.path
      bestLen = pk.length
    }
  }
  return best || cwd
}
/** 任务所在的分组：专属文件夹 / 独立副本归到建它的项目，其余按工作文件夹所在的位置 */
export function homeFor(meta: Pick<TaskMeta, 'dirOf'> | undefined, cwd: string): string {
  const d = meta?.dirOf
  if (d && cwd && pathKey(cwd).startsWith(pathKey(d) + '/')) return d
  return homeOf(cwd)
}
const groupOf = (m: Pick<TaskMeta, 'project'>, home: string) => m.project || home

// ---------- 任务列表 ----------
export async function listTasks(): Promise<TaskListItem[]> {
  const sdk = await loadSdk()
  syncFolders()
  let sessions: Awaited<ReturnType<Sdk['listSessions']>> = []
  try {
    sessions = await sdk.listSessions({ limit: 1500 })
  } catch (e) {
    console.error('[engine] listSessions 失败', e)
  }
  const metas = allTaskMeta()
  const out = new Map<string, TaskListItem>()
  const defaults = getSettings()
  const owners = sessionOwners(metas)
  for (const s of sessions) {
    const id = owners.get(s.sessionId) ?? s.sessionId
    const meta = metas[id]
    if (meta?.activeSessionId && s.sessionId !== meta.activeSessionId) continue
    if (!meta && !s.firstPrompt && !s.customTitle) continue
    // 文件夹改过名：改名前开始的会话归到新文件夹；原文件夹删了、改在项目文件夹里继续的，以记下的为准
    const cwd = (meta?.activeSessionId || meta?.orphanFrom || meta?.workDirFrom || meta?.dirMode) && meta.cwd ? meta.cwd : mapMoved(s.cwd ?? meta?.cwd ?? '', s.createdAt)
    const home = homeFor(meta, cwd)
    const st = stateOf(id)
    out.set(id, {
      id, activeSessionId: meta?.activeSessionId, sessions: meta?.sessions, sessionPending: meta?.sessionPending,
      cwd,
      title: ((meta?.activeSessionId && meta.title) || stripAttachmentText(s.customTitle || '') || meta?.title || stripAttachmentText(s.firstPrompt || '') || stripAttachmentText(s.summary || '') || '新任务').replace(/\s+/g, ' ').slice(0, 80),
      pinned: meta?.pinned ?? false,
      archived: meta?.archived ?? false,
      createdAt: (meta?.activeSessionId ? meta.createdAt : s.createdAt) ?? meta?.createdAt ?? s.lastModified,
      updatedAt: Math.max(s.lastModified, meta?.updatedAt ?? 0),
      permissionMode: normalizePermissionMode(meta ? meta.permissionMode : defaults.defaultPermissionMode),
      model: meta?.model ?? '',
      effort: isTaskEffort(meta?.effort) ? meta.effort : '',
      source: meta?.source ?? 'terminal',
      gitBranch: s.gitBranch,
      unread: meta?.unread ?? false,
      lastError: meta?.lastError,
      project: meta?.project,
      orphanFrom: meta?.orphanFrom,
      lostPerm: meta?.lostPerm,
      dirMode: meta?.dirMode,
      dirOf: meta?.dirOf,
      dirBranch: meta?.dirBranch,
      dirShared: meta?.dirShared,
      workDirFrom: meta?.workDirFrom,
      workDirNoted: meta?.workDirNoted,
      memory: meta?.memory,
      group: groupOf(meta ?? {}, home),
      home,
      ...st
    })
  }
  // 刚创建、尚未写入会话文件的任务
  for (const meta of Object.values(metas)) {
    if (out.has(meta.id)) continue
    if (meta.source !== 'desk' && !meta.activeSessionId) continue
    const home = homeFor(meta, meta.cwd)
    out.set(meta.id, { ...meta, group: groupOf(meta, home), home, ...stateOf(meta.id) })
  }
  const list = [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  const seen = new Map<string, number>()
  // 任务的专属文件夹 / 独立副本不单独算一个项目：记在它所属的项目文件夹名下
  for (const t of list) {
    const c = t.dirMode && t.dirOf ? t.dirOf : t.cwd
    if (c && !seen.has(c)) seen.set(c, t.updatedAt)
  }
  lastCwds = [...seen.entries()].slice(0, 60).map(([path, lastUsed]) => ({ path, lastUsed }))
  return list
}

/** 终端 / 桌面端用过的项目目录（按最近使用排序） */
let lastCwds: { path: string; lastUsed: number }[] = []
setTaskDirs(() => lastCwds.map((x) => x.path))

// 项目文件夹被改名：任务列表缓存跟着换；空闲的会话进程直接关掉，忙碌的这一轮结束后再关（下次在新文件夹里继续）
onFolderMoved((m) => {
  // 项目记忆是 Claude Code 按文件夹路径存放的，改名后跟过去，免得“记忆没了”
  try {
    const n = carryProjectMemory(m.from, m.to)
    if (n) oplog('system', 'memory.carry', { cwd: m.to, detail: `项目文件夹改名，项目共用的记忆跟着过来了（${n} 个文件）｜${m.from} → ${m.to}` })
  } catch {
    /* 记忆没复制成不影响改名 */
  }
  lastCwds = lastCwds.map((x) => ({ ...x, path: replacePrefix(x.path, m.from, m.to) ?? x.path }))
  for (const rt of runtimes.values()) {
    const n = replacePrefix(rt.cwd, m.from, m.to)
    if (n === null) continue
    rt.cwd = n
    rt.attached = new Map([...rt.attached].map(([k, d]) => [pathKey(replacePrefix(k, m.from, m.to) ?? k), d]))
    restartLater(rt)
  }
})

/** 让会话进程按新的设置重新启动：空闲的直接关掉（下次发消息时自动续接），忙碌的等这一轮结束再关 */
function restartLater(rt: Runtime) {
  if (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size) rt.restartSoon = true
  else closeRuntime(rt.taskId)
}

export async function knownProjectDirs() {
  if (!lastCwds.length) await listTasks()
  return lastCwds
}

export function taskItem(id: string): TaskListItem | null {
  const m = getTaskMeta(id)
  if (!m) return null
  const home = homeFor(m, m.cwd)
  return { ...m, group: groupOf(m, home), home, ...stateOf(id) }
}

const samePath = (a: string, b: string) => pathKey(a) === pathKey(b)
const nameOf = (p: string) => projectNames()[p] || basename(p) || p

/** 移进别的项目的任务：项目文件夹作为附加目录交给 Claude（读取其中的 CLAUDE.md 和文件），工作文件夹不变 */
function extraDirOf(meta: TaskMeta | undefined, cwd: string): string | undefined {
  // 移进别的项目的任务用项目文件夹；有专属文件夹的任务用建它的项目文件夹（读项目里的共用资料）
  const p = meta?.project || (meta?.dirMode === 'folder' ? meta.dirOf : undefined)
  if (!p || samePath(p, cwd) || !isDir(p)) return undefined
  // 项目文件夹在工作文件夹里面：本来就能访问
  if (pathKey(p).startsWith(pathKey(cwd) + '/')) return undefined
  // 没被信任的文件夹不交给 Claude（里面的 CLAUDE.md 会被当作指令）
  return isTrusted(p) ? p : undefined
}

/**
 * 把任务放进另一个项目分组：只改 DeskCode 记下的归属，不移动会话记录、不换工作文件夹——
 * 任务继续在原来的文件夹里运行，终端里 claude --resume 也照常能恢复。
 * 移进去之后，项目文件夹会作为附加目录交给 Claude（从下一条消息起）。
 */
export async function moveTasks(ids: string[], project: string, names: (p: string) => string): Promise<{ ok: boolean; moved?: number; error?: string }> {
  if (typeof project !== 'string' || !isAbsPath(project)) return { ok: false, error: '无效的项目' }
  if (!Array.isArray(ids) || !ids.length) return { ok: true, moved: 0 }
  const all = new Map((await listTasks()).map((t) => [t.id, t]))
  const moved: TaskListItem[] = []
  for (const id of new Set(ids)) {
    const t = all.get(id)
    if (!t || samePath(t.group, project)) continue
    const prev = getTaskMeta(id)
    // 放回它原本所在的分组（任务文件夹，或包含它的项目）：清掉归属，恢复自动归组
    const back = samePath(project, t.home)
    const meta = upsertTaskMeta(id, {
      // 终端里开始的任务第一次有记录：沿用它现在的状态，不要因此跳到列表最上面
      ...(prev ? {} : { cwd: t.cwd, createdAt: t.createdAt, updatedAt: t.updatedAt, permissionMode: t.permissionMode, source: t.source }),
      project: back ? undefined : project,
      projectNotedFor: undefined
    })
    moved.push(t)
    // 附加的项目文件夹变了：会话进程按新的设置重新启动
    const rt = runtimes.get(id)
    if (rt && (rt.extraDir ?? '') !== (extraDirOf(meta, rt.cwd) ?? '')) restartLater(rt)
  }
  if (!moved.length) return { ok: true, moved: 0 }
  const t = moved[0]
  const where = (x: TaskListItem) => (samePath(project, x.home) ? '' : `（仍在 ${x.cwd} 里运行）`)
  if (moved.length === 1) oplog('user', 'task.move', { taskId: t.id, cwd: project, detail: `「${t.title}」：${names(t.group)} → ${names(project)}${where(t)}` })
  else oplog('user', 'task.move', { cwd: project, detail: `${moved.length} 个任务 → ${names(project)}：${moved.map((x) => `「${x.title}」`).join('').slice(0, 300)}` })
  emit('tasks:changed', null)
  return { ok: true, moved: moved.length }
}

/** 置顶 / 归档 / 标记已读（可一次处理多个任务） */
export async function patchTasks(ids: string[], raw: Partial<Pick<TaskMeta, 'pinned' | 'archived' | 'unread'>>) {
  const list = [...new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === 'string' && x) : [])]
  const p: Partial<TaskMeta> = {}
  for (const k of ['pinned', 'archived', 'unread'] as const) if (typeof raw?.[k] === 'boolean') p[k] = raw[k]
  if (!list.length || !Object.keys(p).length) return
  // 终端里开始的任务第一次有记录：沿用它现在的状态，不要因此跳到列表最上面
  const all = list.some((id) => !getTaskMeta(id)) ? new Map((await listTasks()).map((t) => [t.id, t])) : new Map<string, TaskListItem>()
  const titles: string[] = []
  for (const id of list) {
    const t = all.get(id)
    const seed = getTaskMeta(id) || !t ? {} : { cwd: t.cwd, createdAt: t.createdAt, updatedAt: t.updatedAt, permissionMode: t.permissionMode, source: t.source }
    upsertTaskMeta(id, { ...seed, ...p })
    titles.push(`「${t?.title || titleOf(id)}」`)
  }
  const one = list.length === 1 ? { taskId: list[0] } : { detail: `${list.length} 个任务：${titles.join('').slice(0, 300)}` }
  if (p.pinned !== undefined) oplog('user', p.pinned ? 'task.pin' : 'task.unpin', one)
  if (p.archived !== undefined) oplog('user', p.archived ? 'task.archive' : 'task.unarchive', one)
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

/** 范围太大的目录（主文件夹、磁盘根目录）：不在里面给每个任务建文件夹，沿用直接在这个目录里工作 */
export const isBroadDir = (dir: string) => {
  const k = pathKey(dir)
  return k === pathKey(homedir()) || k.split('/').filter(Boolean).length < 2
}
type CreateTaskParams = { id?: string; cwd: string; text: string; images: ImageAttachment[]; files?: FileAttachment[]; permissionMode: PermissionMode; model: string; effort?: TaskEffort; setup?: TaskSetup }
export function createTask(p: CreateTaskParams): Promise<{ task: TaskListItem; warning?: string; messageId: string }> {
  const id = p.id || randomUUID()
  return withTaskInput(id, () => createTaskUnlocked({ ...p, id }))
}
function taskEffort(value: unknown): TaskEffort {
  if (value === undefined) return ''
  if (!isTaskEffort(value)) throw new Error('无效的推理强度，请选择默认或当前模型支持的档位。')
  return value
}
async function validateEffortChoice(cwd: string, model: string, effort: TaskEffort) {
  if (!effort) return
  const list = await listModels({ cwd })
  const error = effortError(effort, list.source === 'cli' ? effortModelFor(model, list.models) : undefined)
  if (error) throw new Error(error)
}
async function createTaskUnlocked(p: CreateTaskParams): Promise<{ task: TaskListItem; warning?: string; messageId: string }> {
  if (!isPermissionMode(p.permissionMode)) throw new Error('无效的权限模式，请选择每次询问、自动接受编辑、计划模式或完全放行。')
  assertDir(p.cwd)
  if (!isTrusted(p.cwd)) throw new Error('UNTRUSTED')
  const effort = taskEffort(p.effort)
  await validateEffortChoice(p.cwd, p.model, effort)
  const id = p.id || randomUUID()
  const files = sanitizeFiles(p.files)
  const named = files.filter((f) => !f.inline).map((f) => f.name)
  const title = p.text.replace(/\s+/g, ' ').trim().slice(0, 60) || (named.length ? named.slice(0, 3).join('、').slice(0, 60) + (named.length > 3 ? ` 等 ${named.length} 个文件` : '') : p.images.length ? '图片任务' : '新任务')
  // 工作文件夹和记忆：新建时的选择优先，没选的用项目的默认设置
  const prefs = projectPrefs(p.cwd)
  const want = isBroadDir(p.cwd) ? 'shared' : p.setup?.dir ?? prefs.dir
  const memory: MemoryMode = p.setup?.memory ?? prefs.memory
  let cwd = p.cwd
  let warning: string | undefined
  const patch: Partial<TaskMeta> = {}
  if (want !== 'shared') {
    const r = await createTaskDir(p.cwd, want, title, id)
    cwd = r.cwd
    warning = r.warning
    trustPath(cwd) // 建在已信任的项目里的专属文件夹，直接信任
    Object.assign(patch, { dirMode: r.mode, dirOf: p.cwd, dirBranch: r.branch, dirReadyAt: Date.now() })
    oplog('system', 'task.dir', { taskId: id, cwd, detail: `${r.mode === 'worktree' ? `独立副本（分支 ${r.branch}）` : '专属文件夹'}：${cwd}${warning ? '｜' + warning : ''}` })
  }
  if (want === 'shared') patch.dirShared = true
  upsertTaskMeta(id, { cwd, title, source: 'desk', permissionMode: p.permissionMode, model: p.model, effort, memory, createdAt: Date.now(), updatedAt: Date.now(), ...patch })
  touchProject(p.cwd)
  oplog('user', 'task.create', { taskId: id, cwd, detail: `${title} · 模式 ${p.permissionMode}${p.model ? ' · 模型 ' + p.model : ''}${effort ? ' · 推理强度 ' + effort : ''} · 记忆${MEMORY_LABEL[memory]}${cwd !== p.cwd ? '' : ' · 直接在项目文件夹里'}` })
  const rt = await startRuntime(id, cwd, false, p.permissionMode, p.model)
  let messageId: string
  try { messageId = await pushUser(rt, p.text, p.images, files) } catch (error) {
    retireRuntime(rt, '首条消息未通过发送前检查。')
    emit('tasks:changed', null)
    throw error
  }
  return { task: taskItem(id)!, warning, messageId }
}
const MEMORY_LABEL: Record<MemoryMode, string> = { project: '按项目', task: '按任务', off: '不记' }
/** 下一条消息会在哪个文件夹里运行（发送前检查是否已信任用）。原文件夹已经不在、也没法改到项目文件夹里继续时返回 null */
export async function runDirOf(taskId: string): Promise<string | null> {
  const rt = runtimes.get(taskId)
  if (rt) return rt.cwd
  const meta = getTaskMeta(taskId)
  let cwd = meta?.cwd
  if (!cwd) {
    const info = await findSession(taskId)
    cwd = mapMoved(info?.cwd ?? '', info?.createdAt)
  }
  if (!cwd) return null
  if (isDir(cwd)) return cwd
  if (meta?.project && !samePath(meta.project, cwd) && isDir(meta.project)) return meta.project
  return null
}

export function sendMessage(taskId: string, text: string, images: ImageAttachment[], rawFiles?: FileAttachment[]) {
  if (switching.has(taskId)) return Promise.reject(new Error('正在切换会话，本条消息未发送。'))
  const epoch = inputEpochs.get(taskId) ?? 0
  return withTaskInput(taskId, () => sendMessageUnlocked(taskId, text, images, rawFiles, false, epoch))
}
async function sendMessageUnlocked(taskId: string, text: string, images: ImageAttachment[], rawFiles?: FileAttachment[], compact = false, epoch = inputEpochs.get(taskId) ?? 0) {
  if ((inputEpochs.get(taskId) ?? 0) !== epoch) throw new Error('任务已被停止，本条消息未发送。')
  const currentRuntime = runtimes.get(taskId)
  if (currentRuntime?.manualCompact && !currentRuntime.stopping) throw new Error('请等本次压缩结束后再发送。')
  const files = sanitizeFiles(rawFiles)
  let rt = runtimes.get(taskId)
  const meta = getTaskMeta(taskId)
  if (rt?.stopping) {
    // 新输入不能交给正停止的进程；旧停止回执只属于旧 runtime。
    retireRuntime(rt, '用户停止了旧轮次，新的用户输入续接会话。')
    bgEndForTask(taskId)
    rt = undefined
    // 续接启动可能失败；旧停止回执已失效，必须在异步启动前发布真实终态。
    emit('task:state', { taskId, ...stateOf(taskId) })
    emit('tasks:changed', null)
  }
  if (rt) {
    const loc = await findClaude()
    const connection = await resolveClaudeConnection(rt.cwd, true)
    const current = loc ? captureResolvedModelContext(rt.cwd, connection, loc) : undefined
    const changed = !current || current.fp !== rt.modelContext.fp
    if (changed) {
      // 包括审批、排队、后台命令和内部服务动作；不向旧配置再追加输入。
      if (isTaskBusy(taskId) || rt.serviceActions > 0) {
        noteConnectionChange(rt, current?.fp || 'missing-claude')
        throw new Error('本机 Claude / CC Switch 配置已变更，当前任务仍在使用旧配置。请等执行、审批、排队输入及后台动作完成后再发送；本条消息未发送。')
      }
      retireRuntime(rt, '连接配置已更新，下一条消息在原会话中采用新配置。')
      oplog('system', 'task.connection.refresh', { taskId, cwd: rt.cwd, detail: '连接配置变化，空闲引擎安全重建；未重发旧消息' })
      rt = undefined
    }
  }
  const effort = taskEffort(meta?.effort)
  if (rt && (rt.effort !== effort || rt.model !== (meta?.model ?? ''))) {
    if (rt.queuedInputs > 0 || isTaskBusy(taskId) || rt.serviceActions > 0) throw new Error('模型或推理强度已保存，将在下一条消息生效。请等当前输入与后台动作完成后再发送，以免改变在途输入。')
    // 不能用 effortLevel:null 恢复“跟随本机”（它只恢复模型默认）。全新启动配置才能继承 env/settings。
    retireRuntime(rt, '下一条消息采用新的模型或推理强度。')
    rt = undefined
  }
  if (!rt) {
    const info = await findSession(sessionOf(taskId, meta))
    const createFresh = !!meta?.sessionPending && !info
    let cwd = meta?.cwd || mapMoved(info?.cwd ?? '', info?.createdAt)
    const notes: Note[] = []
    // 原来的文件夹已经删了、任务又被移进了某个项目：改在项目文件夹里继续对话
    if (!isDir(cwd) && meta?.project && !samePath(meta.project, cwd) && isDir(meta.project)) {
      const from = cwd
      const to = meta.project
      if (!isTrusted(to)) throw new Error('UNTRUSTED')
      cwd = to
      upsertTaskMeta(taskId, { cwd: to, orphanFrom: meta.orphanFrom || from, project: samePath(homeOf(to), to) ? undefined : to, projectNotedFor: undefined })
      oplog('system', 'task.continue_in_project', { taskId, cwd: to, detail: `原文件夹 ${from} 已不存在，改在项目「${nameOf(to)}」的文件夹里继续` })
      notes.push({ text: orphanNote(from, to) })
      emit('tasks:changed', null)
    }
    assertDir(cwd)
    if (!isTrusted(cwd)) throw new Error('UNTRUSTED')
    const mode = normalizePermissionMode(meta ? meta.permissionMode : getSettings().defaultPermissionMode)
    upsertTaskMeta(taskId, { cwd, permissionMode: mode, source: meta?.source ?? 'terminal' })
    rt = await startRuntime(taskId, cwd, !createFresh, mode, meta?.model ?? '')
    // 续接的会话沿用开始时的系统提示（Claude Code 在会话里存了快照），所以改名说明放进这次的用户消息里
    const mv = movedNote(info?.cwd, info?.createdAt, cwd, meta?.movedNotedAt)
    if (mv) notes.push({ text: mv.text, patch: { movedNotedAt: mv.at } })
    const fresh = getTaskMeta(taskId)
    if (rt.extraDir && fresh?.project && samePath(rt.extraDir, fresh.project) && !samePath(fresh.projectNotedFor ?? '', rt.extraDir)) notes.push({ text: projectNote(rt.extraDir, cwd), patch: { projectNotedFor: rt.extraDir } })
    // 整理 / 撤销整理后工作文件夹换了：告诉 Claude 一次，以前做的文件在哪里
    if (fresh?.workDirFrom && !fresh.workDirNoted) notes.push({ text: workDirNote(fresh.workDirFrom, cwd, fresh.dirMode === 'folder'), patch: { workDirNoted: true } })
    // 记忆位置和会话开始时不一样（整理 / 撤销整理、中途改了记忆方式、项目文件夹改名）：系统提示里写的还是旧的，要明确告诉 Claude
    if (rt.memKey && rt.memKey !== (fresh?.memoryNotedFor ?? 'default')) notes.push({ text: memoryNote(rt, cwd, rt.env), patch: { memoryNotedFor: rt.memKey } })
    if (notes.length) rt.notes = notes
  }
  if ((inputEpochs.get(taskId) ?? 0) !== epoch) {
    if (runtimes.get(taskId) === rt) {
      retireRuntime(rt, '发送前任务已被停止，本条消息未发送。')
      emit('task:state', { taskId, ...stateOf(taskId) })
    }
    throw new Error('任务已被停止，本条消息未发送。')
  }
  if (compact) {
    // 原生命令必须是单个字符串；工作目录变更提醒留到下一条普通输入。
    const commands = await rt.q.supportedCommands()
    if (!commands.some((c) => c.name === 'compact')) throw new Error('当前 Claude Code 未提供原生压缩命令。')
    rt.manualCompact = true
  }
  try { return await pushUser(rt, text, images, files) } catch (error) {
    rt.manualCompact = false
    throw error
  }
}

/** 任务被移进了别的项目：告诉 Claude 项目文件夹在哪、项目说明在哪 */
function projectNote(project: string, cwd: string): string {
  return [
    `Note from DeskCode: the user moved this conversation into the DeskCode project "${nameOf(project)}" (folder \`${project}\`).`,
    `That folder is now available as an additional working directory. Its CLAUDE.md, if present, holds the project's instructions and conventions; follow them, and use the project's files when relevant.`,
    `The working directory is still \`${cwd}\`; keep creating and editing this task's own files there unless the user asks otherwise.`
  ].join('\n')
}

/** 工作文件夹换了（一键整理 / 撤销整理）：以前做的文件还在原来的文件夹里 */
function workDirNote(from: string, cwd: string, own: boolean): string {
  return [
    `Note from DeskCode: the working directory of this conversation has changed. It is now \`${cwd}\` (it used to be \`${from}\`).`,
    `Files created earlier in this conversation are still under \`${from}\`; use their absolute paths when you need to read or edit them. Put new files in the current working directory.`,
    own ? `This folder belongs to this task only. Other tasks in the project have their own folders next to it; do not modify those.` : ''
  ].filter(Boolean).join('\n')
}
/** 原文件夹已删除，改在项目文件夹里继续 */
function orphanNote(from: string, to: string): string {
  return [
    `Note from DeskCode: this conversation's original working directory \`${from}\` no longer exists (it was deleted, moved or renamed).`,
    `The user moved the conversation into the DeskCode project "${nameOf(to)}", so it now continues in that project's folder \`${to}\`, which is the current working directory.`,
    `Files mentioned earlier under \`${from}\` are not available unless they also exist here. Do not recreate the old folder; if something from it is needed, ask the user.`
  ].join('\n')
}

/** 会话开始后项目文件夹改过名：告诉 Claude 历史里的旧路径现在在哪，免得它去读不存在的路径、或在旧位置重新建出文件夹 */
function movedNote(origCwd: string | undefined, createdAt: number | undefined, cwd: string, since = 0): { text: string; at: number } | undefined {
  if (!origCwd) return undefined
  // 已经告诉过的改名不再重复说
  const moves = movesOf(origCwd, createdAt).filter((m) => m.at > since)
  if (!moves.length || !samePath(mapMoved(origCwd, createdAt), cwd)) return undefined
  const lines = moves.map((m) => `- \`${m.from}\` → \`${m.to}\``)
  return {
    at: Math.max(...moves.map((m) => m.at)),
    text: [
      'Note from DeskCode: the project folder was renamed after the earlier messages in this conversation:',
      ...lines,
      `The current working directory is now \`${cwd}\`. Paths under the old location that appear earlier in this conversation now live under the new location; always use the new paths, and never recreate the old folder.`
    ].join('\n')
  }
}

async function findSession(id: string) {
  const sdk = await loadSdk()
  try {
    return await sdk.getSessionInfo(id)
  } catch {
    return undefined
  }
}

async function verifyAppliedEffort(rt: Runtime) {
  if (!rt.effort) return // 默认完全不覆盖原配置，也不要求老 CLI 支持核验接口。
  const inspect = rt.q as Query & { getSettings?: () => Promise<{ applied?: { effort?: unknown } }> }
  if (typeof inspect.getSettings !== 'function') throw new Error('当前 Claude Code 无法核验实际推理强度，本条消息未发送；请升级 Claude Code 或选择默认。')
  let timer: NodeJS.Timeout | undefined
  try {
    const [raw, settings] = await Promise.race([
      Promise.all([rt.q.supportedModels(), inspect.getSettings()]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('推理强度核验超时，本条消息未发送；请稍后重试或选择默认。')), 15000) })
    ])
    const error = effortError(rt.effort, effortModelFor(rt.model, toEntries(raw)))
    if (error) throw new Error(`${error}本条消息未发送。`)
    const applied = settings?.applied?.effort
    if (applied !== rt.effort) {
      const actual = isTaskEffort(applied) && applied ? applied : '未确认/未启用'
      throw new Error(`已选推理强度 ${rt.effort}，但 Claude Code 实际应用 ${actual}（可能受环境、模型或组织限档影响）。本条消息未发送；请检查本机配置或选择默认。`)
    }
  } catch (error) {
    // 只暴露受控说明，不把 getSettings 的完整配置、凭据或底层协议错误送到日志/UI。
    if (error instanceof Error && /本条消息未发送/.test(error.message)) throw error
    throw new Error('无法核验 Claude Code 实际推理强度，本条消息未发送；请刷新环境或选择默认。')
  } finally { clearTimeout(timer) }
}
async function pushUser(rt: Runtime, text: string, images: ImageAttachment[], files: FileAttachment[] = []) {
  if (modeSwitching.has(rt.taskId)) throw new Error('权限模式正在切换，请稍后重试发送。')
  if (rt.retired || rt.abort.signal.aborted) throw new Error('会话已关闭，请重新发送消息以续接任务。')
  await verifyAppliedEffort(rt)
  if (modeSwitching.has(rt.taskId)) throw new Error('权限模式正在切换，请稍后重试发送。')
  if (rt.stopping || rt.retired || rt.abort.signal.aborted || runtimes.get(rt.taskId) !== rt) throw new Error('会话正在停止或已关闭，本条消息未发送，请重试。')
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  rt.idleTimer = null
  resolveForTask(rt.taskId, ['done', 'error'])
  upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: false, lastError: undefined, lostPerm: undefined })
  const att = fileSummary(images, files)
  oplog('user', 'message.send', { taskId: rt.taskId, cwd: rt.cwd, detail: (text.trim() ? text : '') + (att ? `${text.trim() ? ' ' : ''}[${att}${files.length ? '：' + files.map((f) => f.name).join('、').slice(0, 200) : ''}]` : '') })
  const uuid = randomUUID()
  rt.turns.enqueue({ uuid, message: { type: 'user', uuid, message: { role: 'user', content: buildContent(text, images, files) }, parent_tool_use_id: null }, files, compact: !!rt.manualCompact })
  dispatchNext(rt)
  syncState(rt)
  return uuid
}

/** 运行中补充只在下轮执行：一个 SDK 输入对应一个 result，兼容无 uuid 的旧 CLI。 */
function dispatchNext(rt: Runtime) {
  if (!runtimeActive(rt) || rt.stopping || rt.pending.size) return
  const next = rt.turns.takeNext()
  if (!next) return
  rt.interrupted = false
  rt.turnStart = Date.now()
  rt.pendingWrites.clear()
  rt.turnFiles = new Set()
  rt.manualCompact = next.compact
  rememberAttached(rt, next.files)
  if (rt.notes?.length && !next.compact) {
    // 以 system-reminder 形式放在消息最前面：只在真正派发后才记为已告知。
    const content = next.message.message.content
    const reminder = { type: 'text' as const, text: `<system-reminder>\n${rt.notes.map((n) => n.text).join('\n\n')}\n</system-reminder>` }
    next.message.message.content = [reminder, ...(typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content)]
  }
  rt.input.push(next.message)
  saveConversationEvent(rt, { ...next.message, session_id: rt.sessionId })
  if (rt.notes?.length && !next.compact) {
    upsertTaskMeta(rt.taskId, Object.assign({}, ...rt.notes.map((n) => n.patch ?? {})))
    rt.notes = undefined
  }
}

// ---------- 运行时 ----------
// 告诉 Claude：它运行在带内置预览的桌面客户端里，展示文件请用 show_file，不要去开外部应用
const DESK_PROMPT = [
  'You are running inside DeskCode, a desktop GUI client for Claude Code. The user reads your work in a chat window that has a built-in file previewer.',
  'Whenever you want the user to look at a file (an image or chart you generated, a PDF, an HTML page, Markdown, a spreadsheet, a Word/PowerPoint document, audio/video, or any other output file), call the mcp__deskcode__show_file tool with its path.',
  'Previewing or writing a file does NOT deliver it. Before your final reply, call mcp__deskcode__publish_files once with the complete list of final files you are handing to the user. Include actual finished artifacts (including firmware .bin files) and requested documentation, not build intermediates, hashed tool-output text, logs, or files you only inspected. Do not guess or list nonexistent files. An empty paths list explicitly means no file delivery. A later successful call replaces the entire earlier list for this user turn. Only the main agent may publish; subagents should report candidates to the main agent. If publishing fails, fix the paths and retry before claiming delivery.',
  'Do NOT run `open`, `xdg-open`, `start`, `explorer` or similar commands to launch external apps just to view a file; DeskCode intercepts those commands and shows the file in-app instead.',
  SERVICE_PROMPT
].join('\n')


/** 让客户端在预览窗格里打开文件，仅记为过程文件。 */
function showFile(rt: Runtime, path: string, title?: string) {
  addOutputs(rt.taskId, [{ path, ts: Date.now(), src: 'show' }])
  emit('outputs:changed', { taskId: rt.taskId })
  emit('preview:show', { taskId: rt.taskId, path, title })
  oplog('agent', 'file.show', { taskId: rt.taskId, cwd: rt.cwd, detail: path })
}

/** 显式清单必须归属当前主代理输入；整单校验失败不覆盖已有交付。 */
function publishFiles(rt: Runtime, paths: string[]) {
  const key = JSON.stringify(paths)
  const index = rt.deliveryCalls?.findIndex(c => c.key === key) ?? -1
  const call = index >= 0 ? rt.deliveryCalls!.splice(index, 1)[0] : undefined
  if (!runtimeActive(rt) || rt.stopping || !rt.turns.active) throw new Error('当前会话已停止或没有执行中的输入，不能提交交付清单。')
  if (!call || typeof call.id !== 'string' || !call.id.trim() || call.child || call.turnId !== rt.turns.active.uuid) throw new Error('交付清单未关联当前主代理输入，请由主代理重新提交。')
  const files = validateDeliveryPaths(paths, rt.cwd, homedir(), isExistingFile, p => !!memoryZoneOf(p, rt.env))
  setDeliveryOutputs(rt.taskId, files, call.turnId, call.id)
  emit('outputs:changed', { taskId: rt.taskId })
  oplog('agent', 'file.deliver', { taskId: rt.taskId, cwd: rt.cwd, detail: files.length ? files.join('、') : '本轮无交付文件' })
  return files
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
  // Claude 自己记的记忆文件（MEMORY.md 等）不算这一轮的产出，不进“文件”列表
  const written = [...rt.turnFiles].filter((f) => isExistingFile(f) && !memoryZoneOf(f, rt.env))
  rt.turnFiles = new Set()
  rt.pendingWrites.clear()
  let scanned: string[] = []
  try {
    // 刚新建的项目：创建时写入的 CLAUDE.md 等不算这一轮的产出
    scanned = await scanChangedFiles(rt.cwd, Math.max(rt.turnStart - 2000, projectCreatedAt(rt.cwd) + 1, (getTaskMeta(rt.taskId)?.dirReadyAt ?? 0) + 1))
  } catch {
    /* ignore */
  }
  const now = Date.now()
  const recs: OutputFile[] = [...written.map((path) => ({ path, ts: now, src: 'write' as const })), ...scanned.filter((p) => !written.includes(p)).map((path) => ({ path, ts: now, src: 'scan' as const }))]
  if (!recs.length) return
  addOutputs(rt.taskId, recs)
  emit('outputs:changed', { taskId: rt.taskId })
}

/** Claude 自己记的记忆放在哪：按项目 / 按任务 / 不记（以前的任务没有设置，沿用 Claude Code 原来的位置） */
function memoryPlan(meta: TaskMeta | undefined, env: Record<string, string>): { mode: MemoryMode; dir: string | null; key: string; env: Record<string, string>; settings?: Record<string, unknown> } {
  const mode: MemoryMode = meta?.memory ?? 'project'
  if (mode === 'off') return { mode, dir: '', key: 'off', env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }, settings: { autoMemoryEnabled: false } }
  let dir: string | null = null
  if (mode === 'task' && meta) dir = taskMemoryDir(meta.id)
  else if (meta?.dirMode && meta.dirOf) dir = projectMemoryDir(meta.dirOf, env) // 共用项目的那一份，任务虽然在子文件夹 / 副本里
  if (dir) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* 建不了就沿用默认位置 */
    }
  }
  return { mode, dir, key: dir || 'default', env: {}, settings: dir ? { autoMemoryDirectory: dir } : undefined }
}
/** 续接的会话沿用开始时的系统提示（里面写着旧的记忆位置），记忆位置变了就要在消息里明确告诉 Claude */
function memoryNote(rt: Runtime, cwd: string, env: Record<string, string>): string {
  if (rt.memKey === 'off') {
    return [
      `Note from DeskCode: the user has turned off automatic memory for this conversation. Ignore the "Memory" section of the system prompt.`,
      `Do not save anything to any memory directory and do not create or update MEMORY.md or topic files. Previously saved memory is no longer loaded. If the user asks you to remember something, say that memory is turned off for this task.`
    ].join('\n')
  }
  const dir = rt.memDir || projectMemoryDir(cwd, env)
  const own = !!rt.memDir && rt.memDir.replace(/\\/g, '/').includes('/memory/tasks/')
  return [
    `Note from DeskCode: the persistent memory directory of this conversation has changed. It is now \`${dir}\`. The "Memory" section of the system prompt may still name an older directory; that path is outdated, ignore it.`,
    `From now on read and write memory files (MEMORY.md and the topic files) only in \`${dir}\`, and do not modify any other memory directory. The contents of its MEMORY.md are already loaded into this conversation.`,
    own ? `This memory belongs to this task only; other tasks in the project keep their own.` : `This memory is shared by the tasks of the project that use project-wide memory.`
  ].join('\n')
}
/** 新任务的专属文件夹 / 独立副本：告诉 Claude 它在哪、该往哪放文件 */
function taskDirPrompt(meta: TaskMeta | undefined, cwd: string): string {
  if (!meta?.dirOf || !meta.dirMode) return ''
  if (meta.dirMode === 'worktree') {
    return [
      `This task has its own isolated Git worktree at \`${cwd}\` (branch \`${meta.dirBranch ?? ''}\`), created from the project repository at \`${meta.dirOf}\`. Work and commit here; other tasks have their own worktrees.`,
      `Do not switch branches or edit files in the main checkout at \`${meta.dirOf}\`. Merging this branch back is the user's decision: only do it when asked.`
    ].join('\n')
  }
  return [
    `This task has its own working folder \`${cwd}\`, inside the project folder \`${meta.dirOf}\`. Create and edit this task's files here.`,
    `Other tasks in the project have their own folders next to this one; do not modify them. The project folder is available as an additional directory: read shared material from it, follow the project's CLAUDE.md, and only write there when the user explicitly asks you to.`
  ].join('\n')
}

const runtimeActive = (rt: Runtime) => !rt.retired && !rt.abort.signal.aborted && !rt.interrupted && runtimes.get(rt.taskId) === rt

function cancelRuntimeInputs(rt: Runtime, reason: string) {
  const queued = rt.turns.queuedCount
  rt.turns.close()
  if (queued) {
    const message = `${reason}，${queued} 条排队输入已取消，未自动重发。请确认后重新发送。`
    emit('task:event', { taskId: rt.taskId, msg: { type: 'deskcode_error', error: message } })
    oplog('system', 'message.queue.cancelled', { taskId: rt.taskId, detail: message })
  }
}
function retireRuntime(rt: Runtime, why: string) {
  rt.retired = true
  dropPending(rt, 'ended', why)
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  cancelRuntimeInputs(rt, why)
  rt.input.close()
  rt.abort.abort()
  try { rt.q?.close() } catch { /* 已退出 */ }
  if (runtimes.get(rt.taskId) === rt) runtimes.delete(rt.taskId)
}

function noteConnectionChange(rt: Runtime, fp: string) {
  if (rt.connectionNoticeFp === fp) return
  rt.connectionNoticeFp = fp
  oplog('system', 'task.connection.changed', { taskId: rt.taskId, cwd: rt.cwd, detail: '本机连接配置已变化；不打断当前任务，不自动重发' })
  emit('connection:changed', { taskId: rt.taskId, busy: isTaskBusy(rt.taskId) || rt.serviceActions > 0 })
}
let connectionRefresh: Promise<void> | null = null
/** 仅在窗口恢复前台/设置改变时本地核对；不启动探测、不高频轮询、不关闭忙碌任务。 */
export function refreshConnectionRuntimes(): Promise<void> {
  if (connectionRefresh) return connectionRefresh
  connectionRefresh = (async () => {
    if (!runtimes.size) return
    const base = await buildSpawnEnv(true)
    const loc = await findClaude()
    if (!loc) return
    for (const rt of runtimes.values()) {
      if (rt.retired) continue
      const current = captureModelContext(rt.cwd, base, loc)
      if (current.fp !== rt.modelContext.fp) noteConnectionChange(rt, current.fp)
    }
  })().finally(() => { connectionRefresh = null })
  return connectionRefresh
}

async function startRuntime(taskId: string, cwd: string, resume: boolean, mode: PermissionMode, model: string): Promise<Runtime> {
  mode = normalizePermissionMode(mode)
  const sdk = await loadSdk()
  const loc = await findClaude()
  if (!loc) throw new Error('未找到 Claude Code。请打开「环境检测」完成一键安装。')
  const connection = await resolveClaudeConnection(cwd, true)
  if (connection.issues.length) throw new Error('本地 Claude 连接配置无法确认，请打开环境检测查看；本条消息未发送，未回退到官方接口。')
  if (connection.credential === 'conflict') throw new Error('检测到多种 API 凭据同时生效，请在 Claude / CC Switch 中保留所需的凭据；本条消息未发送。')
  if (getSettings().connectionMode === 'custom' && !connection.gateway && !connection.cloud) throw new Error('自定义连接缺少有效网关地址，请在设置中填写，或切回跟随本机配置；本条消息未发送，未回退到官方接口。')
  const env = connection.env
  const effort = taskEffort(getTaskMeta(taskId)?.effort)
  const modelContext = captureResolvedModelContext(cwd, connection, loc)
  const input = new InputQueue()
  const abort = new AbortController()

  const sessionId = sessionOf(taskId, getTaskMeta(taskId))
  const rt: Runtime = { taskId, sessionId, usageRevision: 0, cwd, env, q: undefined as any, input, abort, state: 'idle', pending: new Map(), interrupted: false, idleTimer: null, stderrTail: [], commands: [], turnStart: Date.now(), turnFiles: new Set(), pendingWrites: new Map(), bgCmds: new Map(), toolIds: new Map(), attached: new Map(), mode, serviceActions: 0, model, effort, modelContext, turns: new TaskTurns(), get queuedInputs() { return this.turns.count } }
  for (const k of getTaskMeta(taskId)?.attached ?? []) rt.attached.set(k.replace(/\/$/, ''), k.endsWith('/'))
  // 移进别的项目的任务：项目文件夹作为附加目录，并读取其中的 CLAUDE.md（项目说明），工作文件夹不变
  const meta0 = getTaskMeta(taskId)
  rt.extraDir = extraDirOf(meta0, cwd)
  // 只有“移进别的项目”的任务才需要另外读项目文件夹里的 CLAUDE.md；专属文件夹在项目里面，上级目录的 CLAUDE.md 本来就会被读到
  if (rt.extraDir && meta0?.project && samePath(rt.extraDir, meta0.project)) env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1'
  const mem = memoryPlan(meta0, env)
  Object.assign(env, mem.env)
  rt.memKey = mem.key
  rt.memDir = mem.dir || undefined
  // 全新的会话：系统提示里的记忆位置就是现在这个，记下来；续接的会话在 sendMessage 里对比
  if (!resume) upsertTaskMeta(taskId, { memoryNotedFor: mem.key })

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
      sdk.tool(
        'publish_files',
        'Declare the complete final file delivery for the current user turn. Call before your final reply. Only finished files explicitly handed to the user belong here, including .bin firmware, documents and archives; never include logs, hashed tool-output files or build intermediates. This replaces the previous delivery list, does not open or modify files, and rejects the whole list if any file is invalid. Only the main agent may call it.',
        { paths: z.array(z.string()).max(100).describe('Complete final delivery paths, absolute or relative to the working directory. Use [] for no file delivery.') },
        async (args) => {
          try {
            const files = publishFiles(rt, args.paths)
            return { content: [{ type: 'text', text: files.length ? `已登记本轮交付文件：\n${files.join('\n')}` : '已登记本轮无交付文件。' }] }
          } catch (error) {
            return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true }
          }
        },
        { annotations: { readOnlyHint: true } }
      ),
      ...buildServiceTools(sdk, {
        taskId,
        cwd: () => rt.cwd,
        also: () => getTaskMeta(taskId)?.workDirFrom,
        active: () => !rt.retired && !rt.abort.signal.aborted && !rt.interrupted,
        action: (delta) => { rt.serviceActions += delta },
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
    permissionPrompts: 'host',
    includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: [DESK_PROMPT, resume ? '' : taskDirPrompt(meta0, cwd)].filter(Boolean).join('\n') },
    settingSources: ['user', 'project', 'local'],
    mcpServers: { deskcode: deskServer },
    // service_add 在工具内部自己弹确认卡片（任何权限模式下都要用户确认），所以这里放行，避免问两次
    allowedTools: ['mcp__deskcode__show_file', 'mcp__deskcode__publish_files', ...SERVICE_READONLY, 'mcp__deskcode__service_add'],
    hooks: {
      PreToolUse: [
        {
          // 记忆隔离的兜底：续接的会话系统提示里可能还是旧的记忆位置，Claude 要是照着写进去就会串。写进“不是这个任务的记忆文件夹”的一律拦下
          matcher: 'Write|Edit|MultiEdit|NotebookEdit',
          hooks: [
            async (input: any) => {
              const target = String(input?.tool_input?.file_path ?? input?.tool_input?.notebook_path ?? '')
              if (!target || !rt.memKey || rt.memKey === 'default') return { continue: true }
              const zone = memoryZoneOf(resolveIn(rt.cwd, target, homedir()), rt.env)
              if (!zone || (rt.memDir && samePlace(zone, rt.memDir))) return { continue: true }
              oplog('system', 'memory.guard', { taskId: rt.taskId, cwd: rt.cwd, detail: `拦下了写入别处的记忆：${target}` })
              return {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: rt.memKey === 'off' ? `The user turned off automatic memory for this task, so memory files must not be written. Do not save memory.` : `That is not this task's memory directory. This task's memory directory is \`${rt.memDir}\`; write memory files there instead.`
                }
              }
            }
          ]
        },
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
  if (effort) options.effort = effort
  if (rt.extraDir) options.additionalDirectories = [rt.extraDir]
  // 凭据只通过子进程环境传递，绝不写入 --settings 启动参数或临时文件。
  // 原生 user/project/local 继续加载 hooks/MCP/权限；仅固定关闭非必要流量。
  options.settings = { ...mem.settings, env: { ...NONESSENTIAL_OFF } } as Options['settings']
  if (resume) options.resume = sessionId
  else options.sessionId = sessionId

  rt.q = sdk.query({ prompt: input, options })
  runtimes.set(taskId, rt)
  if (resume) {
    // 会话历史可能保存了旧模式。恢复只续接历史，不把旧许可当成本次用户的选择；
    // 在任何新输入入队前重申当前模式，SDK 不接受或回报不一致时停止而非降级放行。
    try {
      const reply = await rt.q.setPermissionMode(mode)
      if (reply?.mode !== undefined && reply.mode !== mode) throw new Error('恢复会话未采用当前任务的权限模式。')
    } catch {
      retireRuntime(rt, '恢复会话权限核验失败，本条消息未发送。')
      throw new Error('无法恢复当前任务的权限模式，本条消息未发送；请检查 Claude Code 后重试。')
    }
  }
  syncState(rt)
  void consume(rt)
  return rt
}

const archiveWarnings = new WeakSet<Runtime>()
function saveConversationEvent(rt: Runtime, msg: any) {
  if (rt.retired || runtimes.get(rt.taskId) !== rt || msg.parent_tool_use_id || msg.parent_agent_id) return
  // 仅保存完整原文和压缩边界，不写流增量、计费结果或状态心跳。
  if (msg.type !== 'user' && msg.type !== 'assistant' && !(msg.type === 'system' && msg.subtype === 'compact_boundary')) return
  if (msg.type !== 'system' && (msg.isCompactSummary || msg.isMeta || msg.is_meta)) return
  try { recordConversationMessage(rt.sessionId, { ...msg, session_id: msg.session_id || rt.sessionId }) }
  catch (error) {
    console.error('[history] 独立存档写入失败', rt.sessionId, error)
    if (!archiveWarnings.has(rt)) {
      archiveWarnings.add(rt)
      emit('task:event', { taskId: rt.taskId, msg: { type: 'deskcode_history_warning', message: '本地聊天存档写入失败，任务仍会继续。请检查磁盘空间及目录权限；原有存档未被清空。' } })
      oplog('system', 'history.archive.fail', { taskId: rt.taskId, detail: '本地聊天存档写入失败；原件已保留。' })
    }
  }
}

async function consume(rt: Runtime) {
  let failed: string | null = null
  try {
    for await (const msg of rt.q) {
      saveConversationEvent(rt, msg)
      onMessage(rt, msg as any)
    }
  } catch (e: any) {
    if (!rt.abort.signal.aborted) failed = String(e?.message ?? e)
  }
  // 进程结束：清理
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  dropPending(rt, 'ended', '会话已结束')
  if (rt.retired || runtimes.get(rt.taskId) !== rt) return
  cancelRuntimeInputs(rt, '会话已结束')
  rt.input.close()
  runtimes.delete(rt.taskId)
  bgEndForTask(rt.taskId)
  if (failed) {
    const tail = rt.stderrTail.join('').trim().split('\n').slice(-6).join('\n')
    const msg = tail ? `${failed}\n${tail}` : failed
    upsertTaskMeta(rt.taskId, { lastError: msg })
    emit('task:event', { taskId: rt.taskId, msg: { type: 'deskcode_error', error: msg } })
    emit('task:state', { taskId: rt.taskId, state: 'error', pendingCount: 0, queuedCount: 0, turnActive: false })
    oplog('system', 'task.error', { taskId: rt.taskId, cwd: rt.cwd, detail: msg })
    notify({ kind: 'error', level: 'strong', taskId: rt.taskId, title: '任务出错', body: `${titleOf(rt.taskId)}：${failed.slice(0, 120)}` })
  } else {
    emit('task:state', { taskId: rt.taskId, ...stateOf(rt.taskId) })
  }
  emit('tasks:changed', null)
}

const titleOf = (id: string) => getTaskMeta(id)?.title || '任务'

/** 为什么没等到你处理就取消了（写在站内信的“已取消”上） */
const LOST_WHY: Record<LostPerm['reason'], string> = {
  quit: '你退出应用时，这项确认还没处理，已取消',
  ended: '会话中断了，这项确认已取消',
  restart: '应用重新启动时，这项确认已取消'
}
/** 站内信 / 提醒里用的标题和一句话说明 */
function permTexts(toolName: string, input: Record<string, any>): { title: string; detail: string } {
  const isQ = toolName === 'AskUserQuestion'
  const isPlan = toolName === 'ExitPlanMode'
  const isSvc = toolName === 'mcp__deskcode__service_add'
  const title = isQ ? 'Claude 在等你回答问题' : isPlan ? '计划已就绪，等你确认' : isSvc ? `Claude 想添加服务：${String(input.name ?? '')}` : `需要你确认：${PERM_VERB[toolName] ?? toolName.replace(/^mcp__.+?__/, '')}`
  const detail = isQ ? String(input?.questions?.[0]?.question ?? '') : isPlan ? '请查看计划并决定是否开始执行' : isSvc ? String(input.command ?? '') : summarizeToolInput(toolName, input)
  return { title, detail }
}
export const describePermission = (p: PermissionRequestInfo) => permTexts(p.toolName, p.input ?? {})
/** 在任务里记一笔：有确认没等到你处理就取消了（回到任务时提醒一次，可以让 Claude 重新执行） */
function rememberLost(taskId: string, reason: LostPerm['reason'], items: LostPerm['items']) {
  if (!items.length || !getTaskMeta(taskId)) return
  const prev = getTaskMeta(taskId)?.lostPerm
  const merged = [...(prev?.items ?? []), ...items].slice(-6)
  upsertTaskMeta(taskId, { lostPerm: { ts: Date.now(), reason, items: merged } })
}
/** 还在等你确认的事项没有等到你就取消了（退出应用 / 会话中断）：拒绝掉请求，站内信标为“已取消”，并在任务里留下提醒 */
function dropPending(rt: Runtime, reason: LostPerm['reason'], deny: string) {
  if (!rt.pending.size) return
  const items: LostPerm['items'] = []
  for (const [id, p] of rt.pending) {
    const t = permTexts(p.info.toolName, p.info.input ?? {})
    items.push({ title: t.title, detail: t.detail.slice(0, 200) })
    p.cleanup?.()
    p.resolve({ behavior: 'deny', message: deny })
    emit('perm:resolved', { taskId: rt.taskId, requestId: id })
  }
  rt.pending.clear()
  resolveForTask(rt.taskId, ['approval', 'question'], undefined, LOST_WHY[reason])
  rememberLost(rt.taskId, reason, items)
  oplog('system', 'permission.dropped', { taskId: rt.taskId, cwd: rt.cwd, detail: `${LOST_WHY[reason]}：${items.map((i) => `${i.title}${i.detail ? ' · ' + i.detail.slice(0, 80) : ''}`).join('；')}` })
}
/**
 * 启动时（以及每次读站内信时）对一遍账：还显示“待处理”的审批 / 提问，如果现在已经没有对应的请求，
 * 说明是上次退出、崩溃或会话中断时留下的 —— 标为已取消，并在对应的任务里提醒
 */
export function reconcileStale(): number {
  const live = new Set(pendingPermissions().map((p) => p.requestId))
  const list = closeStale(live, LOST_WHY.restart)
  const byTask = new Map<string, LostPerm['items']>()
  for (const n of list) {
    if (!n.taskId) continue
    const arr = byTask.get(n.taskId) ?? []
    arr.push({ title: n.title, detail: n.body.split(' · ').slice(1).join(' · ') })
    byTask.set(n.taskId, arr)
  }
  for (const [id, items] of byTask) rememberLost(id, 'restart', items)
  if (list.length) {
    oplog('system', 'permission.stale', { detail: `${list.length} 项等你确认的事项已经没有对应的请求，已标为已取消` })
    emit('tasks:changed', null)
  }
  return list.length
}
/** 知道了：不再在任务里提醒“有确认被取消” */
export function dismissLost(ids: string[]) {
  for (const id of ids) if (getTaskMeta(id)?.lostPerm) upsertTaskMeta(id, { lostPerm: undefined })
}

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
      if (b.name === 'mcp__deskcode__publish_files') {
        const calls = rt.deliveryCalls ??= []
        const seen = rt.deliverySeenIds ??= new Set<string>()
        if (typeof b.id === 'string' && b.id.trim() && !seen.has(b.id)) {
          seen.add(b.id)
          calls.push({ id: b.id, turnId: rt.turns.active?.uuid, child: !!msg.parent_tool_use_id, key: JSON.stringify(b.input?.paths) })
        }
        if (calls.length > 100) calls.shift()
      }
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
  if (rt.retired || runtimes.get(rt.taskId) !== rt) return
  if (msg.type === 'system' && msg.subtype === 'compact_boundary' && !msg.parent_tool_use_id) {
    const count = (getTaskMeta(rt.taskId)?.compactCount ?? 0) + 1
    upsertTaskMeta(rt.taskId, { compactCount: count, contextSnapshot: undefined })
    rt.usageRevision++
  }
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
    emit('task:init', { taskId: rt.taskId, model: msg.model, tools: msg.tools, permissionMode: isPermissionMode(msg.permissionMode) ? msg.permissionMode : rt.mode, commands: cmds, mcp: msg.mcp_servers })
    oplog('system', 'session.init', { taskId: rt.taskId, cwd: rt.cwd, detail: `model=${msg.model}` })
    // 真实会话加载了全部设置：用它的模型列表校正下拉框（不产生 API 请求）
    rt.q
      .supportedModels()
      .then((m) => { if (!rt.retired) return updateFromSession(m, rt.modelContext) })
      .catch(() => undefined)
    return
  }

  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_use') continue
      oplog('agent', `tool.${b.name}`, { taskId: rt.taskId, cwd: rt.cwd, detail: summarizeToolInput(b.name, b.input) })
      const fp = b.input?.file_path ?? b.input?.notebook_path
      if (typeof fp === 'string' && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) rt.pendingWrites.set(b.id, resolveIn(rt.cwd, fp, homedir()))
    }
  }

  if (msg.type === 'user' && Array.isArray(msg.message?.content) && rt.pendingWrites.size) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_result') continue
      const path = rt.pendingWrites.get(b.tool_use_id)
      if (path && !b.is_error) rt.turnFiles.add(path)
      rt.pendingWrites.delete(b.tool_use_id)
    }
  }

  if (msg.type === 'result') {
    const completed = rt.turns.finish(msg)
    if (!completed.accepted) return // 重复/迟到/别的 uuid，不能清当前轮次或尚未派发输入。
    void collectTurnOutputs(rt)
    const rawText = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join('; ') : typeof msg.result === 'string' ? msg.result : ''
    const diagnostic = /^\s*\[ede_diagnostic\]/.test(rawText) || /^\s*\[Request interrupted/.test(rawText)
    const failed = !diagnostic && (msg.is_error || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error') && msg.subtype !== 'error_during_execution'))
    rt.manualCompact = false
    upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: true, sessionPending: false,
      lastError: failed && riskDetails(rawText) ? rawText.slice(0, 4000) : undefined })
    if (!failed && !rt.interrupted) void contextUsage(rt.taskId)
    dispatchNext(rt)
    syncState(rt)
    const finished = rt.pending.size === 0 && rt.queuedInputs === 0 && !rt.stopping
    // 这一轮进行中项目文件夹被改了名 / 项目归属或项目说明变了：稍后关掉进程，下次按新的设置继续
    if (finished) rt.idleTimer = setTimeout(() => { if (runtimes.get(rt.taskId) === rt) closeRuntime(rt.taskId) }, rt.restartSoon ? 1500 : IDLE_CLOSE_MS)
    if (rt.interrupted || diagnostic) {
      oplog('system', 'turn.interrupted', { taskId: rt.taskId })
    } else if (failed) {
      const text = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join('; ') : String(msg.result ?? msg.subtype)
      oplog('system', 'turn.error', { taskId: rt.taskId, detail: text })
      notify({ kind: 'error', level: 'strong', taskId: rt.taskId, title: '任务失败', body: `${titleOf(rt.taskId)}：${text.slice(0, 140)}` })
    } else {
      oplog('system', 'turn.done', { taskId: rt.taskId, detail: `用时 ${Math.round((msg.duration_ms ?? 0) / 1000)}s · 花费 $${(msg.total_cost_usd ?? 0).toFixed(4)}` })
      if (finished) notify({ kind: 'done', level: 'normal', taskId: rt.taskId, title: '任务已完成，等待你的下一步', body: `${titleOf(rt.taskId)}${typeof msg.result === 'string' && msg.result ? '：' + msg.result.replace(/\s+/g, ' ').slice(0, 100) : ''}` })
    }
    emit('tasks:changed', null)
  }
}

export function closeRuntime(taskId: string) {
  const rt = runtimes.get(taskId)
  if (!rt) return
  if (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size || rt.queuedInputs > 0) return // 忙碌中不关闭
  if (bgRunningFor(taskId)) {
    // 还有后台命令在跑：关掉会话进程会把它们一起结束，晚点再看
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = setTimeout(() => closeRuntime(taskId), IDLE_CLOSE_MS)
    return
  }
  try {
    rt.retired = true
    rt.turns.close()
    rt.input.close()
    rt.q.close()
    if (runtimes.get(taskId) === rt) runtimes.delete(taskId)
  } catch {
    /* ignore */
  }
}

/** 任务列表变了（一键整理等在引擎之外改了任务记录后通知界面刷新） */
export const tasksChanged = () => emit('tasks:changed', null)
/** 任务现在忙不忙：正在运行、等你确认、还有后台命令在跑 */
export function isTaskBusy(id: string): boolean {
  const rt = runtimes.get(id)
  return !!rt && (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size > 0 || rt.queuedInputs > 0 || !!bgRunningFor(id))
}
/** 关掉任务空闲着的会话进程，下一条消息按最新的设置重新启动；忙着的不关，返回 false */
export async function releaseRuntime(id: string): Promise<boolean> {
  if (!runtimes.has(id)) return true
  if (isTaskBusy(id)) return false
  closeRuntime(id)
  for (let i = 0; i < 40; i++) {
    if (!runtimes.has(id)) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return !runtimes.has(id)
}

// ---------- 记忆 ----------
async function metaOf(id: string): Promise<TaskMeta | undefined> {
  return getTaskMeta(id) ?? (await listTasks()).find((t) => t.id === id)
}
async function memTarget(scope: MemScope): Promise<{ dir: string; mode: MemoryMode; project: string; legacy: boolean } | null> {
  if (scope.taskId) {
    const m = await metaOf(scope.taskId)
    if (!m) return null
    const mode: MemoryMode = m.memory ?? 'project'
    const project = m.dirOf || homeFor(m, m.cwd)
    const dir = mode === 'off' ? '' : mode === 'task' ? taskMemoryDir(m.id) : projectMemoryDir(m.dirMode && m.dirOf ? m.dirOf : m.cwd)
    return { dir, mode, project, legacy: !m.memory }
  }
  if (scope.project && isAbsPath(scope.project)) return { dir: projectMemoryDir(scope.project), mode: 'project', project: scope.project, legacy: false }
  return null
}
export async function memoryInfo(scope: MemScope): Promise<MemoryInfo | null> {
  const t = await memTarget(scope)
  if (!t) return null
  return { mode: t.mode, dir: t.dir, files: t.dir ? listMemory(t.dir) : [], projectFiles: listMemory(projectMemoryDir(t.project)).length, legacy: t.legacy }
}
export async function memoryRead(scope: MemScope, name: string) {
  const t = await memTarget(scope)
  if (!t?.dir) return { ok: false, error: '没有记忆文件夹' }
  return readMemoryFile(t.dir, name)
}
/** 记忆文件夹的位置（用于在访达里打开）；不存在就先建好 */
export async function memoryDirOf(scope: MemScope): Promise<string> {
  const t = await memTarget(scope)
  if (!t?.dir) return ''
  try {
    mkdirSync(t.dir, { recursive: true })
  } catch {
    /* ignore */
  }
  return t.dir
}
export async function memoryClear(scope: MemScope): Promise<number> {
  const t = await memTarget(scope)
  if (!t?.dir) return 0
  const n = clearMemory(t.dir)
  oplog('user', 'memory.clear', { taskId: scope.taskId, cwd: t.project, detail: `${scope.taskId ? '这个任务的记忆' : '项目共用的记忆'}已清空（${n} 项）｜${t.dir}` })
  return n
}
/** 把项目共用的记忆复制一份给这个任务（已有的同名文件不覆盖） */
export async function memoryCopyFromProject(taskId: string): Promise<number> {
  const t = await memTarget({ taskId })
  if (!t?.dir || t.mode !== 'task') return 0
  const n = copyMemory(projectMemoryDir(t.project), t.dir)
  oplog('user', 'memory.copy', { taskId, cwd: t.project, detail: `从项目共用的记忆复制了 ${n} 个文件到这个任务` })
  return n
}
/** 改这个任务的记忆方式：从下一条消息起生效（会话进程按新的设置重新启动） */
export async function setTaskMemory(id: string, mode: MemoryMode): Promise<{ ok: boolean; error?: string }> {
  if (!['project', 'task', 'off'].includes(mode)) return { ok: false, error: '无效的记忆方式' }
  const prev = getTaskMeta(id)
  const t = prev ? undefined : (await listTasks()).find((x) => x.id === id)
  if (!prev && !t) return { ok: false, error: '找不到这个任务' }
  if ((prev?.memory ?? 'project') === mode && prev?.memory) return { ok: true }
  upsertTaskMeta(id, { ...(prev || !t ? {} : { cwd: t.cwd, createdAt: t.createdAt, updatedAt: t.updatedAt, permissionMode: t.permissionMode, source: t.source, title: t.title }), memory: mode })
  oplog('user', 'task.memory', { taskId: id, cwd: prev?.cwd ?? t?.cwd, detail: `记忆：${MEMORY_LABEL[prev?.memory ?? 'project']} → ${MEMORY_LABEL[mode]}（从下一条消息起生效）` })
  const rt = runtimes.get(id)
  if (rt) restartLater(rt)
  emit('tasks:changed', null)
  return { ok: true }
}
export function shutdownAll() {
  for (const rt of runtimes.values()) {
    try {
      rt.retired = true
      dropPending(rt, 'quit', '应用退出')
      cancelRuntimeInputs(rt, '应用退出')
      rt.input.close()
      rt.abort.abort()
      rt.q.close()
    } catch {
      /* ignore */
    }
  }
  runtimes.clear()
}

/** 项目说明（CLAUDE.md）改了：这个项目里的任务（含子文件夹里的、移进来的）从下一条消息起按新的说明来 */
export function reloadProjectNote(dir: string): number {
  const k = pathKey(dir)
  let n = 0
  for (const rt of runtimes.values()) {
    const c = pathKey(rt.cwd)
    if (c === k || c.startsWith(k + '/') || (rt.extraDir && samePath(rt.extraDir, dir))) {
      restartLater(rt)
      n++
    }
  }
  return n
}

// ---------- 审批 ----------
function handleCanUse(rt: Runtime, toolName: string, input: Record<string, any>, o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; blockedPath?: string; decisionReason?: string; toolUseID: string; requestId?: string; suppressAlwaysAllowRule?: boolean; forced?: boolean }): Promise<any> {
  if (!runtimeActive(rt) || o.signal?.aborted) return Promise.resolve({ behavior: 'deny', message: '任务或请求已取消，未执行。' })
  if (modeSwitching.has(rt.taskId)) return Promise.resolve({ behavior: 'deny', message: '权限模式正在切换，请在切换完成后重新发起操作。' })
  const pick = ATTACH_READ_TOOLS[toolName]
  if (pick && !o.forced && isAttachedPath(rt, pick(input ?? {}))) {
    oplog('system', 'permission.auto', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}（用户附上的文件）` })
    return Promise.resolve({ behavior: 'allow', updatedInput: input })
  }
  if (o.requestId && rt.pending.has(o.requestId)) return Promise.resolve({ behavior: 'deny', message: '该请求已经在等待处理，不接受重复请求。' })
  return new Promise((resolve) => {
    const requestId = o.requestId ?? randomUUID()
    const info: PermissionRequestInfo = {
      requestId,
      taskId: rt.taskId,
      toolName,
      toolUseId: o.toolUseID,
      input: structuredClone(input),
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
    const pend: PendingPerm = { info, suggestions: o.suggestions, resolve, signal: o.signal }
    rt.pending.set(requestId, pend)
    const cancel = (message = '已取消') => {
      if (rt.pending.delete(requestId)) {
        pend.cleanup?.()
        emit('perm:resolved', { taskId: rt.taskId, requestId })
        resolveForTask(rt.taskId, ['approval', 'question'], requestId, message)
        dispatchNext(rt)
        syncState(rt)
        resolve({ behavior: 'deny', message })
      }
    }
    const abortRequest = () => cancel('这项请求已被取消')
    o.signal?.addEventListener('abort', abortRequest, { once: true })
    rt.abort.signal.addEventListener('abort', abortRequest, { once: true })
    pend.cleanup = () => { o.signal?.removeEventListener('abort', abortRequest); rt.abort.signal.removeEventListener('abort', abortRequest) }
    if (o.signal?.aborted || rt.abort.signal.aborted) { cancel(); return }
    syncState(rt)
    emit('perm:request', info)
    const kind = toolName === 'AskUserQuestion' ? 'question' : 'approval'
    const { title, detail } = permTexts(toolName, input)
    notify({ kind, level: 'strong', taskId: rt.taskId, title, ref: requestId, body: `${titleOf(rt.taskId)}${detail ? ' · ' + detail.slice(0, 120) : ''}` })
    oplog('agent', 'permission.request', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}` })
  })
}

export function respondPermission(requestId: string, d: PermissionDecision) {
  if (!d || (d.behavior !== 'allow' && d.behavior !== 'deny')) return false
  if (d.behavior === 'allow' && d.switchMode !== undefined && !isPermissionMode(d.switchMode)) return false
  if (d.behavior === 'allow' && d.updatedInput !== undefined && (!d.updatedInput || typeof d.updatedInput !== 'object' || Array.isArray(d.updatedInput))) return false
  for (const rt of runtimes.values()) {
    const p = rt.pending.get(requestId)
    if (!p) continue
    // 切权限不能替其它尚未处理的卡片作决定；本次卡片也保留供用户重新选择。
    if (d.behavior === 'allow' && d.switchMode && rt.pending.size > 1) return false
    if (d.behavior === 'allow' && d.always && rt.pending.size > 1 && p.suggestions?.some((s) => s.type === 'setMode')) return false
    if (!runtimeActive(rt) || p.signal?.aborted) d = { behavior: 'deny', message: '任务或请求已取消，未执行。' }
    rt.pending.delete(requestId)
    p.cleanup?.()
    const { info } = p
    if (d.behavior === 'allow') {
      const updatedPermissions: PermissionUpdate[] = []
      if (d.always && info.canAlwaysAllow && p.suggestions?.length) for (const s of p.suggestions) {
        if (s.type === 'setMode' && !isPermissionMode(s.mode)) continue
        updatedPermissions.push({ ...s, destination: 'session' })
      }
      if (d.switchMode) updatedPermissions.push({ type: 'setMode', mode: d.switchMode, destination: 'session' })
      p.resolve({ behavior: 'allow', updatedInput: d.updatedInput ?? info.input, ...(updatedPermissions.length ? { updatedPermissions } : {}) })
      if (d.switchMode) {
        rt.mode = d.switchMode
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
    dispatchNext(rt)
    syncState(rt)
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
  inputEpochs.set(taskId, (inputEpochs.get(taskId) ?? 0) + 1)
  const rt = runtimes.get(taskId)
  if (!rt) { emit('task:state', { taskId, ...stateOf(taskId) }); return }
  if (rt.stopping) return
  rt.stopping = true
  rt.interrupted = true
  for (const [id, p] of rt.pending) {
    p.cleanup?.()
    p.resolve({ behavior: 'deny', message: '用户中断了任务', interrupt: true })
    emit('perm:resolved', { taskId, requestId: id })
  }
  rt.pending.clear()
  resolveForTask(taskId, ['approval', 'question'], undefined, '你中断了任务，这项确认已取消')
  oplog('user', 'task.interrupt', { taskId, cwd: rt.cwd })
  syncState(rt)
  try {
    const receipt = await rt.q.interrupt()
    if (receipt?.still_queued?.length && !rt.retired) {
      oplog('system', 'task.interrupt.queued', { taskId, detail: 'CLI 回执仍有排队输入；关闭旧会话取消，不自动重发。' })
    }
  } catch (e) {
    console.warn('[engine] interrupt 失败', e)
    // 不假报 idle：下面关闭旧 runtime，终止未被 SDK 接受的停止操作。
  }
  if (rt.retired || runtimes.get(taskId) !== rt) return
  retireRuntime(rt, '用户停止了任务')
  bgEndForTask(taskId)
  emit('task:state', { taskId, ...stateOf(taskId) })
  emit('tasks:changed', null)
}

export function setPermissionMode(taskId: string, mode: PermissionMode) {
  if (!isPermissionMode(mode)) return Promise.reject(new Error('无效的权限模式。'))
  return withTaskInput(taskId, async () => {
    if (modeSwitching.has(taskId)) throw new Error('权限模式正在切换，请稍后重试。')
    const rt = runtimes.get(taskId)
    const prev = rt?.mode ?? getTaskMeta(taskId)?.permissionMode ?? getSettings().defaultPermissionMode
    if (prev === mode) return
    // SDK 切到完全放行可能处理挂起审批；已有卡片必须由用户逐项处理，不以切模式代答。
    if (rt?.pending.size) throw new Error('还有待处理的确认，请先逐项处理或停止任务，再切换权限模式。')
    modeSwitching.add(taskId)
    try {
      const reply = rt ? await rt.q.setPermissionMode(mode) : undefined
      const effective = reply?.mode ?? mode
      if (!isPermissionMode(effective)) {
        if (rt) retireRuntime(rt, 'Claude Code 返回了不支持的权限模式，会话已停止。')
        throw new Error('Claude Code 返回了此客户端不支持的权限模式，请重新开启任务。')
      }
      if (rt && (rt.retired || rt.abort.signal.aborted || runtimes.get(taskId) !== rt)) throw new Error('会话已结束，权限模式未保存，请重试。')
      if (rt) rt.mode = effective
      upsertTaskMeta(taskId, { permissionMode: effective })
      oplog('user', 'task.mode', { taskId, detail: `${prev ?? '?'} → ${effective}` })
      emit('tasks:changed', null)
    } finally { modeSwitching.delete(taskId) }
  })
}

export function setModel(taskId: string, model: string) {
  return withTaskInput(taskId, async () => {
    if (typeof model !== 'string' || model.length > 500 || /[\r\n\0]/.test(model)) throw new Error('无效的模型。')
    const meta = await metaOf(taskId)
    const cwd = await runDirOf(taskId)
    if (!meta || !cwd) throw new Error('找不到这个任务的工作目录，模型未修改。')
    const previous = isTaskEffort(meta.effort) ? meta.effort : ''
    let effort = previous
    if (effort) {
      const list = await listModels({ cwd })
      if (effortError(effort, list.source === 'cli' ? effortModelFor(model, list.models) : undefined)) effort = ''
    }
    // 不在运行中 setModel：新模型可能不支持旧 effort，且不能改变已入队的输入。
    upsertTaskMeta(taskId, { cwd, model, effort, contextSnapshot: undefined })
    emit('task:context', { taskId, info: null })
    if (previous !== effort) oplog('system', 'task.effort', { taskId, cwd, detail: `${previous} → 默认（新模型未明确支持原档位）；下一条消息生效` })
    oplog('user', 'task.model', { taskId, cwd, detail: `${model || '默认'}；下一条消息生效` })
    emit('tasks:changed', null)
  })
}

export function setEffort(taskId: string, value: TaskEffort): Promise<SetEffortResult> {
  return withTaskInput(taskId, async () => {
    try {
      if (!isTaskEffort(value)) return { ok: false, error: '无效的推理强度。' }
      const meta = await metaOf(taskId)
      const cwd = await runDirOf(taskId)
      if (!meta || !cwd) return { ok: false, error: '找不到这个任务的工作目录，推理强度未修改。' }
      await validateEffortChoice(cwd, meta.model ?? '', value)
      const previous = isTaskEffort(meta.effort) ? meta.effort : ''
      upsertTaskMeta(taskId, { cwd, effort: value })
      if (previous !== value) oplog('user', 'task.effort', { taskId, cwd, detail: `${previous || '默认'} → ${value || '默认'}；下一条消息生效` })
      emit('tasks:changed', null)
      return { ok: true, effort: value }
    } catch (error) {
      const message = error instanceof Error && /推理强度|当前模型|当前环境/.test(error.message) ? error.message : '推理强度未修改，请刷新环境后重试。'
      return { ok: false, error: message }
    }
  })
}

// ---------- 管理 ----------
export async function renameTask(taskId: string, title: string) {
  const t = title.trim()
  if (!t) return
  upsertTaskMeta(taskId, { title: t })
  try {
    const sdk = await loadSdk()
    await sdk.renameSession(sessionOf(taskId, getTaskMeta(taskId)), t)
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

export function deleteTask(taskId: string) {
  return withTaskInput(taskId, () => deleteUnlocked(taskId))
}
async function deleteUnlocked(taskId: string) {
  const rt = runtimes.get(taskId)
  if (rt) {
    retireRuntime(rt, '任务已删除，未处理许可已取消。')
  }
  await historyPages.remove(taskId)
  const sdk = await loadSdk()
  for (const part of getParts(taskId, getTaskMeta(taskId))) {
    try { await sdk.deleteSession(part.id) } catch (e) {
      if (await findSession(part.id)) throw new Error('部分会话记录未能删除，已保留任务。')
    }
    await deleteArchivedConversation(part.id)
  }
  deleteTaskMeta(taskId)
  resolveForTask(taskId, ['approval', 'question', 'done', 'error'])
  oplog('user', 'task.delete', { taskId })
}

// ---------- 上下文与会话管理 ----------
const switching = new Set<string>()
const busyMessage = '请先等当前输入、确认和后台任务结束，再操作会话。'
const sessionBusy = (id: string) => isTaskBusy(id) || !!runtimes.get(id)?.serviceActions || modeSwitching.has(id) || !!bgRunningFor(id)
const fail = (error: string): SessionAction => ({ ok: false, error })

/** 只读请求不会拉起已关闭的进程。自动刷新走摘要，分类计数仅响应用户主动操作。 */
export async function contextUsage(taskId: string, full = false): Promise<ContextInfo | null> {
  const rt = runtimes.get(taskId)
  const meta = getTaskMeta(taskId)
  const sid = sessionOf(taskId, meta)
  if (!rt) return !full && meta?.contextSnapshot?.sessionId === sid ? meta.contextSnapshot : null
  if (rt.sessionId !== sid || rt.retired || rt.model !== (meta?.model ?? '') || switching.has(taskId)) return null
  const revision = ++rt.usageRevision
  let timer: NodeJS.Timeout | undefined
  try {
    const raw = await Promise.race([
      rt.q.getContextUsage({ detail: full ? 'full' : 'summary' }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), full ? 15000 : 5000) })
    ])
    const current = getTaskMeta(taskId)
    if (!raw || !current || rt.retired || runtimes.get(taskId) !== rt || sessionOf(taskId, current) !== sid || rt.model !== current.model || revision !== rt.usageRevision) return null
    const info = summarizeContext(raw, sid, current.compactCount ?? 0, full)
    if (info) {
      upsertTaskMeta(taskId, { contextSnapshot: info })
      if (!full) emit('task:context', { taskId, info })
    }
    return info
  } catch { return null } finally { clearTimeout(timer) }
}

export function compactTask(taskId: string, focus: string): Promise<SessionAction> {
  if (typeof focus !== 'string' || focus.length > 4000 || focus.includes('\0')) return Promise.resolve(fail('压缩重点请控制在 4000 字以内。'))
  if (switching.has(taskId) || sessionBusy(taskId)) return Promise.resolve(fail(busyMessage))
  const epoch = inputEpochs.get(taskId) ?? 0
  return withTaskInput(taskId, async () => {
    const meta = await metaOf(taskId)
    if (!meta || meta.sessionPending) return fail('请先在当前会话中发送一条消息。')
    if (sessionBusy(taskId) || switching.has(taskId)) return fail(busyMessage)
    if (meta.cwd && !isDir(meta.cwd)) return fail('原工作目录不存在，请先重新关联。')
    try {
      const hint = focus.replace(/[\r\n]+/g, ' ').trim()
      await sendMessageUnlocked(taskId, hint ? `/compact ${hint}` : '/compact', [], [], true, epoch)
      return { ok: true }
    } catch (error) {
      if (error instanceof Error && /原生压缩|推理强度|本条消息未发送/.test(error.message)) return fail(error.message)
      return fail('无法启动压缩，请检查当前任务目录、信任状态及本机 Claude Code 版本。')
    }
  })
}

/** 先验证快照和真实工作目录，再创建本机副本。不会发送模型消息或重放失败轮次。 */
export async function recoverTask(taskId: string, kind: SessionKind, expectedSessionId: string): Promise<SessionAction> {
  if ((kind !== 'fork' && kind !== 'fresh') || !taskId || !expectedSessionId) return fail('无效的会话操作。')
  if (switching.has(taskId) || sessionBusy(taskId)) return fail(busyMessage)
  switching.add(taskId)
  try {
    return await withTaskInput(taskId, async () => {
      const stored = getTaskMeta(taskId)
      const original = stored?.cwd && stored.title ? stored : (await listTasks()).find((t) => t.id === taskId)
      if (!original || sessionOf(taskId, original) !== expectedSessionId) return fail('会话已改变，请刷新后重试。')
      if (original.sessionPending) return fail('当前已是空白会话，请先发送一条消息。')
      if (sessionBusy(taskId)) return fail(busyMessage)
      const { cwd, title } = original
      if (!isDir(cwd) || !isTrusted(cwd)) return fail('请先确认原工作目录存在且已受信任。')
      const sdk = await loadSdk()
      let id: string = randomUUID()
      let inheritedEnd: string | undefined
      let rollback: string | undefined
      try {
        if (kind === 'fork') {
          const fork = await sdk.forkSession(expectedSessionId, { title })
          if (!fork.sessionId || fork.sessionId === expectedSessionId || getTaskMeta(fork.sessionId)) return fail('未获得独立副本，原会话未切换。')
          id = rollback = fork.sessionId
          const rows = await readConversation(sdk, id, cwd)
          inheritedEnd = rows.at(-1)?.uuid
          if (!inheritedEnd) return fail('未能读取会话副本，原会话未切换。')
        }
        const latest = getTaskMeta(taskId)
        if (sessionBusy(taskId) || (latest?.cwd && latest.cwd !== cwd) || !isDir(cwd) || sessionOf(taskId, latest) !== expectedSessionId) return fail('任务或目录已改变，请重新确认。')
        const now = Date.now()
        const parts: SessionPart[] = [...getParts(taskId, original), { id, kind, at: now, inheritedEnd }]
        const next: TaskMeta = {
          ...original, ...latest, id: taskId, title: latest?.title || title, cwd, updatedAt: now,
          sessions: parts, activeSessionId: id, sessionPending: kind === 'fresh',
          contextSnapshot: undefined, compactCount: 0, lastError: undefined, unread: false,
          ...(kind === 'fresh' ? { attached: undefined, projectNotedFor: undefined, workDirNoted: true } : {})
        }
        // 终端导入的会话有时还没有元数据，不能持久化列表的瞬时状态。
        for (const key of ['pendingCount', 'state', 'home', 'group'] as const) delete (next as Partial<TaskListItem>)[key]
        if (!commitTaskSession(next)) return fail('保存会话失败，仍使用原会话。请检查可用磁盘空间。')
        rollback = undefined
        const rt = runtimes.get(taskId)
        if (rt) retireRuntime(rt, '已切换至新会话。')
        resolveForTask(taskId, ['done', 'error'])
        emit('task:context', { taskId, info: null })
        emit('tasks:changed', null)
        oplog('user', 'task.session', { taskId, cwd, detail: kind === 'fork' ? '复制会话继续' : '开启全新会话' })
        return { ok: true }
      } finally {
        // 仅清理本次刚生成且尚未绑定的副本，绝不删除源会话。
        if (rollback) await sdk.deleteSession(rollback).catch(() => undefined)
      }
    })
  } catch { return fail('无法切换会话，请检查本地历史记录与可用空间。') }
  finally { switching.delete(taskId) }
}

export async function loadHistory(taskId: string): Promise<any[]> {
  const sdk = await loadSdk()
  const meta = getTaskMeta(taskId)
  const output: any[] = []
  let previousAvailable = false
  for (const part of getParts(taskId, meta)) {
    if (part.kind !== 'original') output.push({ type: 'desk_session', kind: part.kind, sessionId: part.id, at: part.at })
    const rows = await readConversation(sdk, part.id, meta?.cwd)
    // SDK 副本会重写每条消息的编号。原件不存在或压缩重写了边界时，优先保留可读内容。
    const start = part.inheritedEnd && previousAvailable ? rows.findIndex((m) => m.uuid === part.inheritedEnd) + 1 : 0
    for (let i = start; i < rows.length; i++) {
      if ((i - start) % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve))
      const row = rows[i]
      const message = row.message as { model?: string; content?: { type: string; text?: string }[] } | null
      // getSessionMessages 不带 error；只认 CLI 合成的错误，不能把用户粘贴或模型引用当成 403。
      if (row.type === 'assistant' && message?.model === '<synthetic>' && Array.isArray(message.content) &&
        message.content.some((b) => b.type === 'text' && riskDetails(b.text ?? ''))) {
        output.push({ ...row, error: 'authentication_failed' })
      } else output.push(row)
    }
    previousAvailable = rows.length > 0
  }
  if (meta?.lastError && riskDetails(meta.lastError) && !output.some((m) => m.session_id === sessionOf(taskId, meta) && m.error === 'authentication_failed')) {
    output.push({ type: 'result', session_id: sessionOf(taskId, meta), is_error: true, result: meta.lastError })
  }
  return output
}

const historyPages = new HistoryPageService(loadHistory, taskId => {
  const meta = getTaskMeta(taskId)
  return JSON.stringify({
    sessions: getParts(taskId, meta), activeSessionId: sessionOf(taskId, meta),
    cwd: meta?.cwd, pending: meta?.sessionPending, lastError: meta?.lastError
  })
}, {}, new HistoryDiskCache(() => join(app.getPath('userData'), 'data', 'history-pages-v1'), async taskId => {
  const meta = getTaskMeta(taskId)
  const base = await historyClaudeRoot()
  return historySourceFingerprint(getParts(taskId, meta).map(part => part.id), app.getPath('userData'), base, meta?.cwd)
}))

/** 已建索引仅从磁盘读取一页；旧 tasks:history 及首次迁移仍完整验证，不改变实时 builder。 */
export function loadHistoryPage(taskId: string, request?: HistoryRequest): Promise<HistoryPage> {
  return historyPages.load(taskId, request)
}

export function projectName(cwd: string) {
  return basename(cwd) || cwd
}
