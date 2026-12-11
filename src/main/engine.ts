import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Options, PermissionUpdate, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { buildSpawnEnv, findClaude, trustedByClaudeCode } from './claude'
import { oplog, summarizeToolInput } from './oplog'
import { addOutputs, allTaskMeta, getSettings, getTaskMeta, isTrustedByApp, deleteTaskMeta, myProjects, projectCreatedAt, projectNames, projectPrefs, touchProject, trustPath, upsertTaskMeta } from './store'
import { carryProjectMemory, clearMemory, copyMemory, createTaskDir, listMemory, memoryZoneOf, projectMemoryDir, readMemoryFile, samePlace, taskMemoryDir } from './taskdir'
import { closeStale, notify, resolveForTask } from './notify'
import { isExistingFile, scanChangedFiles } from './files'
import { bgEndForTask, bgRunningFor, bgUpsert, listServices, setBgStopper } from './services'
import { SERVICE_PROMPT, SERVICE_READONLY, buildServiceTools, serviceApprovalInput } from './serviceTools'
import { captureModelContext, listModels, updateFromSession, type ModelContext } from './models'
import { mapMoved, movesOf, onFolderMoved, replacePrefix, setTaskDirs, syncFolders } from './folders'
import { PREVIEW_MARK, baseNameOf, isAbsPath, normalize, resolveIn } from '@shared/files'
import { MAX_ATTACHMENTS, buildAttachmentBlock, stripAttachmentText, type FileAttachment } from '@shared/attachments'
import { effortError, effortModelFor, isTaskEffort, type SetEffortResult, type TaskEffort } from '@shared/effort'
import { toEntries } from '@shared/models'
import type { ImageAttachment, LostPerm, MemScope, MemoryInfo, MemoryMode, OutputFile, PermissionDecision, PermissionMode, PermissionRequestInfo, SlashCommandInfo, TaskListItem, TaskMeta, TaskSetup, TaskState } from '@shared/types'
import { classifyQueryTool } from './queryPolicy'
import { QUERY_APPROVAL_MS, QueryGuardRuntime, queryDeny, querySignature } from './queryGuardRuntime'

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
  cleanup?: () => void
  signal?: AbortSignal
  expires?: number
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
  restartSoon?: boolean // 文件夹改名 / 项目归属或项目说明变了：这一轮结束后关掉进程，下次按新的设置继续
  extraDir?: string // 作为附加目录交给 Claude 的项目文件夹（任务被移进了别的项目）
  memKey?: string // 这个会话进程用的记忆位置：目录路径 / off / default（沿用 Claude Code 原来的位置）
  memDir?: string // 记忆文件夹（按项目 / 按任务时；default 与 off 为空）
  env: Record<string, string> // 启动这个会话时用的环境变量（找 Claude Code 配置文件夹用）
  notes?: Note[] // 下一条用户消息里要捎给 Claude 的说明（文件夹改过名、移进了项目……）
  mode: PermissionMode
  queryGuard: QueryGuardRuntime
  serviceActions: number // 正在内部服务 handler 中，不可切模式而让旧动作继续
  model: string // 这个进程创建时的模型；用户的新选择只作用于下一条输入
  effort: TaskEffort
  modelContext: ModelContext
  queuedInputs: number // 已交给 SDK、尚未收到 result 的输入，不能在中间重建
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
  for (const s of sessions) {
    const meta = metas[s.sessionId]
    if (!meta && !s.firstPrompt && !s.customTitle) continue
    // 文件夹改过名：改名前开始的会话归到新文件夹；原文件夹删了、改在项目文件夹里继续的，以记下的为准
    const cwd = (meta?.orphanFrom || meta?.workDirFrom || meta?.dirMode) && meta.cwd ? meta.cwd : mapMoved(s.cwd ?? meta?.cwd ?? '', s.createdAt)
    const home = homeFor(meta, cwd)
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
    if (meta.source !== 'desk') continue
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
export function createTask(p: CreateTaskParams): Promise<{ task: TaskListItem; warning?: string }> {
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
async function createTaskUnlocked(p: CreateTaskParams): Promise<{ task: TaskListItem; warning?: string }> {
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
  try { await pushUser(rt, p.text, p.images, files) } catch (error) {
    retireRuntime(rt, '首条消息未通过发送前检查。')
    emit('tasks:changed', null)
    throw error
  }
  return { task: taskItem(id)!, warning }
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
  return withTaskInput(taskId, () => sendMessageUnlocked(taskId, text, images, rawFiles))
}
async function sendMessageUnlocked(taskId: string, text: string, images: ImageAttachment[], rawFiles?: FileAttachment[]) {
  const files = sanitizeFiles(rawFiles)
  let rt = runtimes.get(taskId)
  const meta = getTaskMeta(taskId)
  const effort = taskEffort(meta?.effort)
  if (rt && (rt.effort !== effort || rt.model !== (meta?.model ?? ''))) {
    if (rt.queuedInputs > 0 || isTaskBusy(taskId) || rt.serviceActions > 0) throw new Error('模型或推理强度已保存，将在下一条消息生效。请等当前输入与后台动作完成后再发送，以免改变在途输入。')
    // 不能用 effortLevel:null 恢复“跟随本机”（它只恢复模型默认）。全新启动配置才能继承 env/settings。
    retireRuntime(rt, '下一条消息采用新的模型或推理强度。')
    rt = undefined
  }
  if (!rt) {
    const info = await findSession(taskId)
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
    const mode = meta?.permissionMode ?? getSettings().defaultPermissionMode
    upsertTaskMeta(taskId, { cwd, permissionMode: mode, source: meta?.source ?? 'terminal' })
    rt = await startRuntime(taskId, cwd, true, mode, meta?.model ?? '')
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
  await pushUser(rt, text, images, files)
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
  if (rt.retired || rt.abort.signal.aborted || runtimes.get(rt.taskId) !== rt) throw new Error('会话已关闭，本条消息未发送，请重试。')
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  rt.idleTimer = null
  rt.interrupted = false
  if (rt.state !== 'running' && rt.state !== 'waiting') {
    rt.turnStart = Date.now()
    rt.turnFiles = new Set()
  }
  resolveForTask(rt.taskId, ['done', 'error'])
  upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: false, lastError: undefined, lostPerm: undefined })
  rememberAttached(rt, files)
  const att = fileSummary(images, files)
  oplog('user', 'message.send', { taskId: rt.taskId, cwd: rt.cwd, detail: (text.trim() ? text : '') + (att ? `${text.trim() ? ' ' : ''}[${att}${files.length ? '：' + files.map((f) => f.name).join('、').slice(0, 200) : ''}]` : '') })
  setState(rt, 'running')
  let content = buildContent(text, images, files)
  if (rt.notes?.length) {
    // 以 system-reminder 形式放在消息最前面：Claude 能看到，历史记录和搜索里不显示
    const reminder = { type: 'text' as const, text: `<system-reminder>\n${rt.notes.map((n) => n.text).join('\n\n')}\n</system-reminder>` }
    content = [reminder, ...(typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content)]
    upsertTaskMeta(rt.taskId, Object.assign({}, ...rt.notes.map((n) => n.patch ?? {})))
    rt.notes = undefined
  }
  rt.queuedInputs += 1
  rt.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as SDKUserMessage)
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
  // Claude 自己记的记忆文件（MEMORY.md 等）不算这一轮的产出，不进“文件”列表
  const written = [...rt.turnFiles].filter((f) => isExistingFile(f) && !memoryZoneOf(f, rt.env))
  rt.turnFiles = new Set()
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

const QUERY_PROMPT = 'This task uses DeskCode queryConfirm: prefer Read/Glob/Grep and dedicated local read-only tools within the working or user-attached scope. Terminal commands (including Git), network, file previews and changes require separate one-time user confirmation. Delegation, skills, permission/config changes and scheduled/background delegation are not supported. AskUserQuestion remains available. A denial/cancellation is not permission to use another route.'
const QUERY_DELEGATION_TOOLS = ['Agent', 'Task', 'Skill', 'SlashCommand', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'TeamCreate', 'TeamDelete', 'SendMessage', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'Computer', 'computer', 'ToolSearch'] as const
const queryUnsupported = (tool: string) => QUERY_DELEGATION_TOOLS.includes(tool as any) || /(?:permission|set_?mode|settings?_?(?:update|write|edit)|config_?(?:update|write|edit))/i.test(tool)
const runtimeActive = (rt: Runtime) => !rt.retired && !rt.abort.signal.aborted && !rt.interrupted && runtimes.get(rt.taskId) === rt
const preDeny = (message: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: message } })

/** 不关闭 SDK hooks 来规避配置 hooks；仅此模式拒绝无法保证副作用次序的 hooks/插件配置。 */
async function assertQuerySettings(sdk: Sdk, cwd: string, env?: Record<string, string>) {
  if (typeof sdk.resolveSettings !== 'function') throw new Error('当前环境不支持「查询自动允许，修改前确认」的执行前检查，可继续使用原有权限档。')
  const resolved = await sdk.resolveSettings({ cwd, settingSources: ['user', 'project', 'local'] })
  if (resolved.machinePolicy?.didNotLoad !== false) throw new Error('「查询自动允许，修改前确认」无法完整读取当前管理策略，此权限档暂不可用；可继续使用原有权限档。')
  const check = (settings: Record<string, any>) => {
    if (settings.disableAllHooks === true || settings.allowManagedHooksOnly === true || settings.strictPluginOnlyCustomization === true) throw new Error('当前管理策略不支持「查询自动允许，修改前确认」所需的执行前检查；可继续使用原有权限档。')
    if (settings.hooks && Object.values(settings.hooks).some((v) => !Array.isArray(v) || v.some((m: any) => !Array.isArray(m?.hooks) || m.hooks.length > 0))) throw new Error('当前配置含额外的自动执行步骤，「查询自动允许，修改前确认」暂不可用；可继续使用原有权限档。普通凭据配置不受此限制。')
    if (settings.enabledPlugins && Object.values(settings.enabledPlugins).some((v) => v !== false)) throw new Error('当前配置含可能自动执行操作的插件，「查询自动允许，修改前确认」暂不可用；可继续使用原有权限档。')
  }
  check(resolved.effective)
  // CC Switch/登录 shell 可以指定另一配置目录。保留其凭据，不用主进程的
  // resolveSettings 结果假装已覆盖那份文件。另检查实际路径及项目祖先的 hooks。
  const paths = new Set([join(env?.CLAUDE_CONFIG_DIR || join(env?.HOME || homedir(), '.claude'), 'settings.json')])
  for (let d = cwd; ; d = dirname(d)) {
    paths.add(join(d, '.claude', 'settings.json')); paths.add(join(d, '.claude', 'settings.local.json'))
    if (dirname(d) === d) break
  }
  for (const path of paths) {
    if (!existsSync(path)) continue
    let settings: Record<string, any>
    try { settings = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error(`「查询自动允许，修改前确认」无法读取配置：${path}`) }
    check(settings)
  }
}

/** SDK 的 /hooks 列表不列 SDK 回调；init 两个 capability 字段验证回调，
 * 列表则验证有效配置没禁用 hooks 或另挂能产生副作用的执行 hooks。 */
async function assertQueryRuntimeHooks(rt: Runtime) {
  const inspect = rt.q as Query & { getHooksListing?: () => Promise<{ hooks: { disabled?: boolean }[]; policy?: { allDisabled?: boolean; disabledByPolicy?: boolean; managedOnly?: boolean; pluginOnly?: boolean } }> }
  if (!inspect.getHooksListing) throw new Error('当前 Claude Code 版本不支持此权限档的执行前检查，操作未执行；可继续使用原有权限档。')
  const listing = await inspect.getHooksListing()
  if (!Array.isArray(listing.hooks) || !listing.policy || listing.policy.allDisabled || listing.policy.disabledByPolicy || listing.policy.managedOnly || listing.policy.pluginOnly || listing.hooks.some((h) => !h.disabled)) throw new Error('当前环境无法保证「查询自动允许，修改前确认」的执行前检查生效，操作未执行；可继续使用原有权限档。')
}

function queryMemoryDenied(rt: Runtime, tool: string, input: Record<string, any>): string | undefined {
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool) || !rt.memKey || rt.memKey === 'default') return undefined
  const target = input.file_path ?? input.notebook_path
  if (typeof target !== 'string') return undefined
  const zone = memoryZoneOf(resolveIn(rt.cwd, target, homedir()), rt.env)
  if (!zone || (rt.memDir && samePlace(zone, rt.memDir))) return undefined
  return rt.memKey === 'off' ? '这个任务已关闭记忆，不能写入记忆文件。' : `不能写入其它任务/项目记忆；当前记忆目录：${rt.memDir}`
}

function queryConfigDenied(rt: Runtime, tool: string, input: Record<string, any>): string | undefined {
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) return undefined
  const target = resolveIn(rt.cwd, String(input.file_path ?? input.notebook_path ?? ''), homedir())
  const candidates = [target]
  // 新文件也解析最近现存父目录，避免 symlink 名字不含 .claude 的配置改写。
  try {
    let ancestor = target
    const suffix: string[] = []
    while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) { suffix.unshift(basename(ancestor)); ancestor = dirname(ancestor) }
    candidates.push(join(realpathSync.native(ancestor), ...suffix))
  } catch { return '无法验证写入目标不是权限配置，未执行。' }
  // 这不是脚本沙箱：不声称能分析任意已明确批准命令的所有后果；但专用文件
  // 工具不能直接重写权限配置、项目指令或应用本地守门实现。
  if (candidates.some((raw) => {
    const p = raw.replace(/\\/g, '/').toLowerCase()
    return /(?:^|\/)\.claude(?:\/|\.json$)|(?:^|\/)claude\.md$|(?:^|\/)(?:deskcode|deskcode-classic)\/data\/(?:settings|tasks)\.json$/.test(p) || /\/src\/main\/(?:querypolicy|queryguardruntime|engine|servicetools)\.ts$/.test(p)
  })) return '「查询自动允许，修改前确认」不允许模型修改权限、指令配置或执行前检查策略；请由用户在设置中修改。'
  return undefined
}

async function queryPreTool(rt: Runtime, hook: any, toolUseId: string | undefined, signal: AbortSignal) {
  const id = String(hook?.tool_use_id ?? toolUseId ?? '')
  const tool = String(hook?.tool_name ?? '')
  if (!runtimeActive(rt) || signal.aborted || !id || !hook?.tool_input || typeof hook.tool_input !== 'object' || Array.isArray(hook.tool_input)) return preDeny('本地执行前校验无效或任务已取消，未执行。')
  const input = structuredClone(hook.tool_input) as Record<string, any>
  const memory = queryMemoryDenied(rt, tool, input) || queryConfigDenied(rt, tool, input)
  if (memory) return preDeny(memory)
  if (queryUnsupported(tool) || hook.agent_id || hook.parent_tool_use_id) return preDeny('「查询自动允许，修改前确认」不支持任意委派、技能或权限变更；请在本任务逐项使用专用工具。')
  if (tool === 'AskUserQuestion') return { continue: true }
  const classification = tool === 'mcp__deskcode__show_file' ? 'ask' : classifyQueryTool(tool, input, { cwd: rt.cwd, attached: rt.attached, extraDir: rt.extraDir })
  if (classification === 'deny') return preDeny('此权限档的执行前检查拒绝该操作，不能通过本次批准绕过。')
  if (classification === 'read') return { continue: true } // 让 SDK 继续执行原有 deny/ask；绝不 unconditional allow。
  const display = serviceApprovalInput({ cwd: () => rt.cwd, also: () => getTaskMeta(rt.taskId)?.workDirFrom }, tool, input)
  const binding = display !== input ? querySignature(tool, display) : undefined
  const d = await rt.queryGuard.begin(id, tool, input, () => handleCanUse(rt, tool, display, { signal, toolUseID: id, queryLocal: true, decisionReason: '查询自动允许，修改前确认：仅批准本次动作，不支持始终允许或更改原请求内容。' }), binding)
  if (!runtimeActive(rt) || signal.aborted || d.behavior !== 'allow') return preDeny(d.behavior === 'deny' ? d.message : '许可已失效。')
  // 强制 SDK 再检查 deny；canUseTool 仅复用同一动作批准，不再弹第二张卡。
  return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'ask' as const, permissionDecisionReason: '本地已明确批准本次原始动作；仍须遵守 SDK 拒绝规则。' } }
}

function retireRuntime(rt: Runtime, why: string) {
  rt.retired = true
  rt.queryGuard.close()
  dropPending(rt, 'ended', why)
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  rt.input.close()
  rt.abort.abort()
  try { rt.q?.close() } catch { /* 已退出 */ }
  if (runtimes.get(rt.taskId) === rt) runtimes.delete(rt.taskId)
}

async function startRuntime(taskId: string, cwd: string, resume: boolean, mode: PermissionMode, model: string): Promise<Runtime> {
  const sdk = await loadSdk()
  const strict = mode === 'queryConfirm'
  const loc = await findClaude()
  if (!loc) throw new Error('未找到 Claude Code。请打开「环境检测」完成一键安装。')
  const env = await buildSpawnEnv()
  if (strict) await assertQuerySettings(sdk, cwd, env)
  const effort = taskEffort(getTaskMeta(taskId)?.effort)
  const modelContext = captureModelContext(cwd, env, loc)
  const input = new InputQueue()
  const abort = new AbortController()

  const rt: Runtime = { taskId, cwd, env, q: undefined as any, input, abort, state: 'idle', pending: new Map(), interrupted: false, idleTimer: null, stderrTail: [], commands: [], turnStart: Date.now(), turnFiles: new Set(), bgCmds: new Map(), toolIds: new Map(), attached: new Map(), mode, queryGuard: new QueryGuardRuntime(), serviceActions: 0, model, effort, modelContext, queuedInputs: 0 }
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
        async (args, extra: any) => {
          if (rt.mode === 'queryConfirm') {
            const d = await rt.queryGuard.internal('mcp__deskcode__show_file', args)
            if (!runtimeActive(rt) || extra?.signal?.aborted || d.behavior !== 'allow') return { content: [{ type: 'text', text: d.behavior === 'deny' ? d.message : '预览已取消。' }], isError: true }
          }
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
        also: () => getTaskMeta(taskId)?.workDirFrom,
        strict: () => rt.mode === 'queryConfirm',
        active: () => !rt.retired && !rt.abort.signal.aborted && !rt.interrupted,
        action: (delta) => { rt.serviceActions += delta },
        authorize: (toolName, toolInput, signal) => {
          if (!runtimeActive(rt) || signal?.aborted) return Promise.resolve(queryDeny('任务已取消，未执行服务操作。'))
          const display = serviceApprovalInput({ cwd: () => rt.cwd, also: () => getTaskMeta(taskId)?.workDirFrom }, toolName, toolInput)
          return rt.mode === 'queryConfirm' ? rt.queryGuard.internal(toolName, toolInput, querySignature(toolName, display)) : Promise.resolve({ behavior: 'allow', updatedInput: toolInput })
        },
        confirm: (toolName, toolInput, signal, originalInput) => {
          if (rt.mode === 'queryConfirm') {
            if (!runtimeActive(rt) || signal?.aborted) return Promise.resolve(queryDeny('任务已取消，未执行服务操作。'))
            const original = originalInput ?? toolInput
            const display = serviceApprovalInput({ cwd: () => rt.cwd, also: () => getTaskMeta(taskId)?.workDirFrom }, toolName, original)
            return rt.queryGuard.internal(toolName, original, querySignature(toolName, display))
          }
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
    permissionMode: strict ? 'default' : mode,
    allowDangerouslySkipPermissions: !strict,
    includePartialMessages: true,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: [DESK_PROMPT, strict ? QUERY_PROMPT : '', resume ? '' : taskDirPrompt(meta0, cwd)].filter(Boolean).join('\n') },
    settingSources: ['user', 'project', 'local'],
    mcpServers: { deskcode: deskServer },
    // service_add 在工具内部自己弹确认卡片（任何权限模式下都要用户确认），所以这里放行，避免问两次
    // 严格模式仅放 SDK 自身默认不自动允许的两个精确本地查询工具；已有 ask/deny
    // 仍由 SDK 优先处理，不能从 canUseTool 再无条件覆盖。
    allowedTools: strict ? [...SERVICE_READONLY] : ['mcp__deskcode__show_file', ...SERVICE_READONLY, 'mcp__deskcode__service_add'],
    hooks: {
      PreToolUse: [
        // 无 matcher：覆盖内置、MCP 和子代理工具。ask 不会被已有 allow 规则跳过；
        // 绝不返回 allow，以免覆盖原有 deny/ask 或记忆隔离拒绝。
        ...(strict ? [{ timeout: QUERY_APPROVAL_MS / 1000 + 15, onFailure: 'block' as const, hooks: [async (input: any, id: string | undefined, o: { signal: AbortSignal }) => queryPreTool(rt, input, id, o.signal)] }] : []),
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
              // queryConfirm 的 Bash 先确认且仍交给 SDK deny/ask；不在 hooks 中
              // 提前 showFile（HTML 预览可能产生外部请求）。专用 show_file 另有守门。
              if (rt.mode === 'queryConfirm') return { continue: true }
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
      ],
      ...(strict ? {
        PostToolUse: [{ onFailure: 'block' as const, hooks: [async (i: any) => { rt.queryGuard.finish(String(i.tool_use_id ?? '')); return { continue: true } }] }],
        PostToolUseFailure: [{ onFailure: 'block' as const, hooks: [async (i: any) => { rt.queryGuard.finish(String(i.tool_use_id ?? '')); return { continue: true } }] }],
        // 委派和 skill 内插 shell 不能把一次授权扩张成后续的任意动作。
        PreSkillShellCommand: [{ onFailure: 'block' as const, hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreSkillShellCommand' as const, permissionDecision: 'deny' as const, permissionDecisionReason: '此权限档不支持技能或命令内嵌脚本，请逐项使用专用工具。' } })] }],
        SubagentStart: [{ onFailure: 'block' as const, hooks: [async () => ({ continue: false, stopReason: '此权限档不支持任意委派，请在本任务逐项执行。' })] }],
        ConfigChange: [{ onFailure: 'block' as const, hooks: [async () => { retireRuntime(rt, '权限或技能配置发生变化，本轮已停止；请重新发送消息。'); return { continue: false, stopReason: '此权限档的配置发生变化，需要重新开启任务并完成执行前检查。' } }] }]
      } : {})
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
  if (mem.settings) options.settings = mem.settings as Options['settings']
  if (resume) options.resume = taskId
  else options.sessionId = taskId

  if (strict) {
    options.settings = { ...(mem.settings ?? {}), disableSkillShellExecution: true, permissions: { defaultMode: 'default', disableBypassPermissionsMode: 'disable' } } as Options['settings']
    options.disallowedTools = [...QUERY_DELEGATION_TOOLS]
    // 只允许显式 deskcode server，避免启动任意项目 MCP 子进程。
    options.strictMcpConfig = true
  }
  rt.q = sdk.query({ prompt: input, options })
  runtimes.set(taskId, rt)
  if (strict) {
    try {
      const initialized = await rt.q.initializationResult()
      if (initialized.hooks_applied !== true || initialized.hook_on_failure_supported !== true) throw new Error('当前 Claude Code 版本无法确认此权限档的执行前检查已生效；可继续使用原有权限档。')
      await assertQueryRuntimeHooks(rt)
    } catch (e) {
      retireRuntime(rt, '此权限档的执行前检查未通过，任务未执行。')
      console.warn('[engine] 执行前检查初始化失败', e)
      throw new Error('当前环境无法启用「查询自动允许，修改前确认」的执行前检查，任务未执行；可继续使用原有权限档。')
    }
  }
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
  rt.queryGuard.close()
  dropPending(rt, 'ended', '会话已结束')
  if (rt.retired || runtimes.get(rt.taskId) !== rt) return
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
    rt.queryGuard.cancel(p.info.toolUseId ?? '')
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
    emit('task:init', { taskId: rt.taskId, model: msg.model, tools: msg.tools, permissionMode: rt.mode === 'queryConfirm' ? rt.mode : msg.permissionMode, commands: cmds, mcp: msg.mcp_servers })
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
      if (typeof fp === 'string' && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) rt.turnFiles.add(resolveIn(rt.cwd, fp, homedir()))
    }
  }

  if (msg.type === 'result') {
    // 已发出但没有走到 PostToolUse 的拒绝/挂起动作不能跨轮保留许可。
    if (rt.mode === 'queryConfirm') {
      rt.queryGuard.finishTurn()
      if (rt.pending.size) dropPending(rt, 'ended', '这一轮已结束，未处理的确认已取消。')
    }
    void collectTurnOutputs(rt)
    const rawText = Array.isArray(msg.errors) ? msg.errors.join('; ') : typeof msg.result === 'string' ? msg.result : ''
    const diagnostic = /^\s*\[ede_diagnostic\]/.test(rawText) || /^\s*\[Request interrupted/.test(rawText)
    const failed = !diagnostic && (msg.is_error || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error') && msg.subtype !== 'error_during_execution'))
    upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: true })
    rt.queuedInputs = Math.max(0, rt.queuedInputs - 1)
    if (rt.pending.size === 0 && rt.queuedInputs === 0) setState(rt, 'idle')
    // 这一轮进行中项目文件夹被改了名 / 项目归属或项目说明变了：稍后关掉进程，下次按新的设置继续
    if (rt.queuedInputs === 0) rt.idleTimer = setTimeout(() => closeRuntime(rt.taskId), rt.restartSoon ? 1500 : IDLE_CLOSE_MS)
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
  if (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size || rt.queuedInputs > 0) return // 忙碌中不关闭
  if (bgRunningFor(taskId)) {
    // 还有后台命令在跑：关掉会话进程会把它们一起结束，晚点再看
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = setTimeout(() => closeRuntime(taskId), IDLE_CLOSE_MS)
    return
  }
  try {
    rt.queryGuard.close()
    rt.retired = true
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
      rt.queryGuard.close()
      dropPending(rt, 'quit', '应用退出')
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
function handleCanUse(rt: Runtime, toolName: string, input: Record<string, any>, o: { signal: AbortSignal; suggestions?: PermissionUpdate[]; blockedPath?: string; decisionReason?: string; toolUseID: string; requestId?: string; suppressAlwaysAllowRule?: boolean; forced?: boolean; queryLocal?: boolean; agentID?: string }): Promise<any> {
  if (!runtimeActive(rt) || o.signal?.aborted) return Promise.resolve(queryDeny('任务或请求已取消，未执行。'))
  const strict = rt.mode === 'queryConfirm'
  if (strict) {
    const denied = queryMemoryDenied(rt, toolName, input) || queryConfigDenied(rt, toolName, input)
    if (denied || queryUnsupported(toolName) || o.agentID) return Promise.resolve(queryDeny(denied || '此权限档不支持任意委派或权限变更。'))
    if (!o.queryLocal && toolName !== 'AskUserQuestion') {
      if (rt.queryGuard.has(o.toolUseID, toolName, input)) return rt.queryGuard.sdk(o.toolUseID, toolName, input)
      const classification = classifyQueryTool(toolName, input, { cwd: rt.cwd, attached: rt.attached, extraDir: rt.extraDir })
      if (classification !== 'read' || o.forced) return Promise.resolve(queryDeny('没有本次动作的有效执行前许可，未执行；请重新发起。'))
      // 即使本地分类为 read，SDK 到了 ask 路径说明现有规则/范围需要确认，
      // 不可用 queryConfirm 的客户端 allow 覆盖它。
    }
  }
  const pick = ATTACH_READ_TOOLS[toolName]
  if (!strict && pick && !o.forced && isAttachedPath(rt, pick(input ?? {}))) {
    oplog('system', 'permission.auto', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}（用户附上的文件）` })
    return Promise.resolve({ behavior: 'allow', updatedInput: input })
  }
  if (o.requestId && rt.pending.has(o.requestId)) return Promise.resolve(queryDeny('该请求已经在等待处理，不接受重复请求。'))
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
      canAlwaysAllow: !strict && !!o.suggestions?.length && !o.suppressAlwaysAllowRule,
      ...(strict ? { queryConfirm: true } : {}),
      createdAt: Date.now()
    }
    if (toolName === 'ExitPlanMode' && !String(input.plan ?? '').trim() && typeof input.planFilePath === 'string') {
      try {
        info.planText = readFileSync(input.planFilePath, 'utf8')
      } catch {
        /* 计划文件不可读，交给渲染进程从时间线兜底 */
      }
    }
    const pend: PendingPerm = { info, suggestions: strict ? undefined : o.suggestions, resolve, signal: o.signal, ...(strict ? { expires: info.createdAt + QUERY_APPROVAL_MS } : {}) }
    rt.pending.set(requestId, pend)
    let timer: NodeJS.Timeout | undefined
    const cancel = (message = '已取消') => {
      if (rt.pending.delete(requestId)) {
        pend.cleanup?.()
        rt.queryGuard.cancel(o.toolUseID)
        emit('perm:resolved', { taskId: rt.taskId, requestId })
        resolveForTask(rt.taskId, ['approval', 'question'], requestId, message)
        if (rt.pending.size === 0 && rt.state === 'waiting') setState(rt, 'running')
        resolve({ behavior: 'deny', message })
      }
    }
    const abortRequest = () => cancel('这项请求已被取消')
    o.signal?.addEventListener('abort', abortRequest, { once: true })
    rt.abort.signal.addEventListener('abort', abortRequest, { once: true })
    if (strict) timer = setTimeout(() => cancel('确认已过期，未执行；请重新发起。'), QUERY_APPROVAL_MS)
    pend.cleanup = () => { if (timer) clearTimeout(timer); o.signal?.removeEventListener('abort', abortRequest); rt.abort.signal.removeEventListener('abort', abortRequest) }
    if (o.signal?.aborted || rt.abort.signal.aborted) { cancel(); return }
    setState(rt, 'waiting')
    emit('perm:request', info)
    const kind = toolName === 'AskUserQuestion' ? 'question' : 'approval'
    const { title, detail } = permTexts(toolName, input)
    notify({ kind, level: 'strong', taskId: rt.taskId, title, ref: requestId, body: `${titleOf(rt.taskId)}${detail ? ' · ' + detail.slice(0, 120) : ''}` })
    oplog('agent', 'permission.request', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}` })
  })
}

export function respondPermission(requestId: string, d: PermissionDecision) {
  for (const rt of runtimes.values()) {
    const p = rt.pending.get(requestId)
    if (!p) continue
    rt.pending.delete(requestId)
    p.cleanup?.()
    const { info } = p
    if (info.queryConfirm && d.behavior === 'allow') {
      const raw = d as Record<string, any>
      const unchangedQuestion = info.toolName === 'AskUserQuestion' && d.updatedInput && querySignature('question', { ...d.updatedInput, answers: undefined }) === querySignature('question', { ...info.input, answers: undefined }) && d.updatedInput.answers && typeof d.updatedInput.answers === 'object' && !Array.isArray(d.updatedInput.answers) && Object.values(d.updatedInput.answers).every((v) => typeof v === 'string')
      if (!runtimeActive(rt) || p.signal?.aborted || !p.expires || p.expires <= Date.now() || raw.always || raw.allowAlways || raw.switchMode || (d.updatedInput !== undefined && !unchangedQuestion)) {
        d = { behavior: 'deny', message: '本次许可已失效，或包含不支持的始终允许、权限切换或更改原请求内容，操作未执行。' }
      }
    }
    if (d.behavior === 'allow') {
      const updatedPermissions: PermissionUpdate[] = []
      if (!info.queryConfirm && d.always && p.suggestions?.length) for (const s of p.suggestions) updatedPermissions.push({ ...(s as any), destination: 'session' })
      // 新自定义模式不能作为 SDK setMode update 发送；从旧卡片也不能偷偷切入。
      if (!info.queryConfirm && d.switchMode && d.switchMode !== 'queryConfirm') updatedPermissions.push({ type: 'setMode', mode: d.switchMode as any, destination: 'session' })
      p.resolve({ behavior: 'allow', updatedInput: d.updatedInput ?? info.input, ...(updatedPermissions.length ? { updatedPermissions } : {}) })
      if (!info.queryConfirm && d.switchMode && d.switchMode !== 'queryConfirm') {
        rt.mode = d.switchMode
        upsertTaskMeta(rt.taskId, { permissionMode: d.switchMode })
        emit('tasks:changed', null)
      }
      oplog('user', d.always ? 'permission.allow_always' : 'permission.allow', { taskId: rt.taskId, cwd: rt.cwd, detail: `${info.toolName} ${summarizeToolInput(info.toolName, info.input)}` })
    } else {
      rt.queryGuard.cancel(info.toolUseId ?? '')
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
  rt.queryGuard.close()
  for (const [id, p] of rt.pending) {
    p.cleanup?.()
    p.resolve({ behavior: 'deny', message: '用户中断了任务', interrupt: true })
    emit('perm:resolved', { taskId, requestId: id })
  }
  rt.pending.clear()
  resolveForTask(taskId, ['approval', 'question'], undefined, '你中断了任务，这项确认已取消')
  oplog('user', 'task.interrupt', { taskId, cwd: rt.cwd })
  try {
    await rt.q.interrupt()
  } catch (e) {
    console.warn('[engine] interrupt 失败', e)
  }
  if (rt.mode === 'queryConfirm') {
    // 停止后的旧 hooks/挂起 MCP 不能被下一条用户消息重新激活。
    retireRuntime(rt, '用户中断了任务，本轮许可已取消。')
  }
  setState(rt, 'idle')
}

export async function setPermissionMode(taskId: string, mode: PermissionMode) {
  if (!['default', 'queryConfirm', 'acceptEdits', 'plan', 'bypassPermissions'].includes(mode)) throw new Error('无效的权限模式。')
  if (modeSwitching.has(taskId)) throw new Error('权限模式正在切换，请稍后重试。')
  const rt = runtimes.get(taskId)
  const prev = rt?.mode ?? getTaskMeta(taskId)?.permissionMode ?? getSettings().defaultPermissionMode
  if (prev === mode) return
  if (prev === 'queryConfirm' || mode === 'queryConfirm') {
    const busy = () => !!bgRunningFor(taskId) || listServices().some((s) => s.taskId === taskId && ['starting', 'running', 'stopping'].includes(s.run.status)) || (!!rt && (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size > 0 || rt.queuedInputs > 0 || rt.serviceActions > 0))
    if (busy()) throw new Error('任务正在运行、等待确认或有后台动作，不能安全切换「查询自动允许，修改前确认」。请先停止任务和后台动作，再切换；已开始的操作不能撤回。')
    modeSwitching.add(taskId)
    try {
      if (mode === 'queryConfirm' && rt) await assertQuerySettings(await loadSdk(), rt.cwd, rt.env)
      if (busy()) throw new Error('任务已开始执行，权限模式未切换。请先停止任务再试。')
      if (rt) retireRuntime(rt, '权限模式改变，旧许可已取消。')
      upsertTaskMeta(taskId, { permissionMode: mode })
      emit('task:state', { taskId, state: 'idle', pendingCount: 0 })
    } finally { modeSwitching.delete(taskId) }
  } else {
    // SDK 原有四模式仍使用 SDK 原生切换；保存实际成功后的模式。
    const reply = rt ? await rt.q.setPermissionMode(mode) : undefined
    const effective = reply?.mode ?? mode
    if (!['default', 'acceptEdits', 'plan', 'bypassPermissions'].includes(effective)) throw new Error('Claude Code 返回了此客户端不支持的权限模式，请停止后重新开启任务。')
    if (rt) rt.mode = effective as PermissionMode
    upsertTaskMeta(taskId, { permissionMode: effective as PermissionMode })
  }
  oplog('user', 'task.mode', { taskId, detail: `${prev ?? '?'} → ${mode}` })
  emit('tasks:changed', null)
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
    upsertTaskMeta(taskId, { cwd, model, effort })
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
    retireRuntime(rt, '任务已删除，未处理许可已取消。')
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
  if (meta?.cwd) {
    try {
      const r = await sdk.getSessionMessages(taskId, { dir: meta.cwd })
      if (r.length) return r
    } catch {
      /* 下面按会话 ID 在全部项目里找 */
    }
  }
  // 项目文件夹改过名：会话记录还在旧文件夹名下，按会话 ID 在全部项目里找
  try {
    return await sdk.getSessionMessages(taskId)
  } catch {
    return []
  }
}

export function projectName(cwd: string) {
  return basename(cwd) || cwd
}
