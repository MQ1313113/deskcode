import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { query as openClassicSession, createLocalServer, createLocalTool, type Options, type PermissionUpdate, type Query, type UserMessage as ClassicUserMessage } from './classicTransport'
import { listDeskSessions, getDeskSessionInfo, getDeskSessionMessages, registerDeskSession, appendDeskSessionMessage, setDeskSessionResumeId, relocateDeskSession, renameDeskSession, deleteDeskSession } from './classicHistory'
import { isClassicImportedTask } from '@shared/classicDirectoryImport'
import { buildSpawnEnv, findClaude, trustedByClaudeCode } from './claude'
import { oplog, summarizeToolInput } from './oplog'
import { addOutputs, allTaskMeta, getSettings, getTaskMeta, isTrustedByApp, deleteTaskMeta, myProjects, projectCreatedAt, projectNames, projectPrefs, touchProject, trustPath, upsertTaskMeta } from './store'
import { carryProjectMemory, clearMemory, copyMemory, createTaskDir, listMemory, memoryZoneOf, projectMemoryDir, readMemoryFile, samePlace, taskMemoryDir } from './taskdir'
import { closeStale, notify, resolveForTask } from './notify'
import { isExistingFile, scanChangedFiles } from './files'
import { bgEndForTask, bgRunningFor, bgUpsert, setBgStopper } from './services'
import { SERVICE_PROMPT, SERVICE_READONLY, buildServiceTools } from './serviceTools'
import { updateFromSession } from './models'
import { mapMoved, movesOf, onFolderMoved, replacePrefix, setTaskDirs, syncFolders } from './folders'
import { PREVIEW_MARK, baseNameOf, isAbsPath, normalize, resolveIn } from '@shared/files'
import { MAX_ATTACHMENTS, buildAttachmentBlock, stripAttachmentText, type FileAttachment } from '@shared/attachments'
import type { ImageAttachment, LostPerm, MemScope, MemoryInfo, MemoryMode, OutputFile, PermissionDecision, PermissionMode, PermissionRequestInfo, SlashCommandInfo, TaskListItem, TaskMeta, TaskSetup, TaskState } from '@shared/types'

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined
export function setEmitter(fn: Emit) {
  emit = fn
}

const IDLE_CLOSE_MS = 12 * 60_000 // 空闲一段时间后释放 claude 进程，下次发送时自动 resume

/** 供本机 CLI 消费的异步输入队列（流式输入模式） */
class InputQueue implements AsyncIterable<ClassicUserMessage> {
  private buf: ClassicUserMessage[] = []
  private waiter: ((r: IteratorResult<ClassicUserMessage>) => void) | null = null
  private closed = false
  push(m: ClassicUserMessage) {
    if (this.closed) throw new Error('会话输入已关闭，请重新发送')
    if (this.buf.length >= 8) throw new Error('会话输入队列已满')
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
  [Symbol.asyncIterator](): AsyncIterator<ClassicUserMessage> {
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
  permissionMode: PermissionMode
  finished?: Promise<void>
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
  writeTools: Map<string, string> // 只有真实 tool_result 非错误返回后才算写入产出
  bgCmds: Map<string, { command: string; description: string }> // 后台运行的 Bash：tool_use_id → 命令
  toolIds: Map<string, string[]> // 工具名 + 参数 → tool_use_id（工具内确认卡片关联到时间线）
  attached: Map<string, boolean> // 用户随消息附上的文件 / 文件夹（规范化路径 → 是否文件夹），Claude 读取时不再询问
  restartSoon?: boolean // 文件夹改名 / 项目归属或项目说明变了：这一轮结束后关掉进程，下次按新的设置继续
  extraDir?: string // 作为附加目录交给 Claude 的项目文件夹（任务被移进了别的项目）
  memKey?: string // 这个会话进程用的记忆位置：目录路径 / off / default（沿用 Claude Code 原来的位置）
  memDir?: string // 记忆文件夹（按项目 / 按任务时；default 与 off 为空）
  env: Record<string, string> // 启动这个会话时用的环境变量（找 Claude Code 配置文件夹用）
  ended?: boolean
  closing?: boolean
  sawResult?: boolean
  sentTurn?: boolean
  generation: string
  notes?: Note[] // 下一条用户消息里要捎给 Claude 的说明（文件夹改过名、移进了项目……）
}
/** 捎给 Claude 的说明；送出后把 patch 写进任务记录（记下已经说过，下次不再重复） */
interface Note {
  text: string
  patch?: Partial<TaskMeta>
}

const runtimes = new Map<string, Runtime>()
const taskOperations = new Set<string>()
const opening = new Set<string>()
const cancelledOperations = new Set<string>()
let lifecycleGeneration = 0
const modeFaults = new Set<string>()
function assertMode(mode: PermissionMode, fullAccessConfirmed?: boolean) {
  if (!['default', 'acceptEdits', 'plan', 'bypassPermissions'].includes(mode)) throw new Error('无效的权限模式。')
  if (mode === 'bypassPermissions' && fullAccessConfirmed !== true) throw new Error('完全允许需要用户显式确认，仅授权当前任务，不能由默认设置或工具审批启用。')
}
function storedMode(meta: TaskMeta | undefined, fallback: PermissionMode = 'default'): PermissionMode {
  const mode = meta?.permissionMode ?? fallback
  if (mode === 'bypassPermissions') return meta?.fullAccessConfirmed === true ? mode : 'default'
  return ['default', 'acceptEdits', 'plan'].includes(mode) ? mode : 'default'
}
function safeSuggestions(toolName: string, suggestions?: PermissionUpdate[]): PermissionUpdate[] {
  // CLI 建议不能切换模式；计划执行模式只能由真实计划审批的显式选择改变。
  return Array.isArray(suggestions) ? suggestions.filter((s) => {
    if (!s) return false
    if (s.type === 'addRules' || s.type === 'replaceRules' || s.type === 'removeRules') return Array.isArray(s.rules) && !!s.rules.length && s.rules.every((rule) => rule?.toolName === toolName)
    return s.type === 'addDirectories' || s.type === 'removeDirectories'
  }) : []
}
function savePermissionMode(taskId: string, mode: PermissionMode) {
  try {
    upsertTaskMeta(taskId, { permissionMode: mode, fullAccessConfirmed: mode === 'bypassPermissions' ? true : undefined }, true)
    modeFaults.delete(taskId)
  } catch (error) {
    modeFaults.add(taskId)
    const rt = runtimes.get(taskId)
    if (rt) {
      rt.closing = true
      dropPending(rt, 'ended', '权限未可靠保存，任务已停止')
      rt.input.close()
      rt.abort.abort()
      rt.q.close()
    }
    throw new Error(`任务权限未可靠保存，已停止会话并禁止续聊；请重新切换权限后再发送：${String((error as Error)?.message ?? error)}`)
  }
}
async function taskOperation<T>(id: string, fn: () => Promise<T>): Promise<T> {
  if (taskOperations.has(id)) throw new Error('这个任务正在处理另一个操作，请勿重复发送')
  taskOperations.add(id)
  cancelledOperations.delete(id)
  try { return await fn() } finally { taskOperations.delete(id); cancelledOperations.delete(id) }
}
function isKnownTask(id: string): boolean {
  return !!getDeskSessionInfo(id) || isClassicImportedTask(getTaskMeta(id))
}
function assertKnownTask(id: string) {
  if (!isKnownTask(id)) throw new Error('没有找到本版本 DeskCode 登记的任务')
}
function assertOwned(id: string) {
  const info = getDeskSessionInfo(id)
  if (!info) throw new Error('没有找到本版本 DeskCode 登记的任务，不能读取或续聊其它终端会话')
  return info
}
function relocateHistory(id: string, cwd: string) {
  const info = assertOwned(id)
  if (!samePath(info.cwd, cwd) && !relocateDeskSession(id, info.cwd, cwd)) throw new Error('任务历史工作目录登记更新失败，已停止续聊')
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
  return rt ? { state: rt.state, pendingCount: rt.pending.size } : { state: getTaskMeta(id)?.lastError ? 'error' : 'idle', pendingCount: 0 }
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
  syncFolders()
  const sessions = listDeskSessions({ limit: 1500 })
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
      permissionMode: storedMode(meta, defaults.defaultPermissionMode),
      fullAccessConfirmed: storedMode(meta) === 'bypassPermissions' ? true : undefined,
      model: meta?.model ?? '',
      source: meta?.source ?? 'desk',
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
    if (meta.source !== 'desk' || !isKnownTask(meta.id)) continue
    const home = homeFor(meta, meta.cwd)
    out.set(meta.id, { ...meta, permissionMode: storedMode(meta), fullAccessConfirmed: storedMode(meta) === 'bypassPermissions' ? true : undefined, group: groupOf(meta, home), home, ...stateOf(meta.id) })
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
    try { relocateHistory(rt.taskId, n) } catch (e: any) {
      upsertTaskMeta(rt.taskId, { lastError: `工作目录历史登记失败：${String(e?.message ?? e)}` })
      rt.abort.abort()
      rt.q.close()
      continue
    }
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
  if (!m || !isKnownTask(id)) return null
  const home = homeFor(m, m.cwd)
  return { ...m, permissionMode: storedMode(m), fullAccessConfirmed: storedMode(m) === 'bypassPermissions' ? true : undefined, group: groupOf(m, home), home, ...stateOf(id) }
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
    if (!isKnownTask(id)) continue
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
function buildContent(text: string, images: ImageAttachment[], files: FileAttachment[]): ClassicUserMessage['message']['content'] {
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
export async function createTask(p: { id?: string; cwd: string; text: string; images: ImageAttachment[]; files?: FileAttachment[]; permissionMode: PermissionMode; fullAccessConfirmed?: boolean; model: string; setup?: TaskSetup }): Promise<{ task: TaskListItem; warning?: string }> {
  const id = p.id || randomUUID()
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) throw new Error('任务 ID 必须是有效的 UUID')
  return taskOperation(id, async () => {
    if (getDeskSessionInfo(id) || getTaskMeta(id) || runtimes.has(id)) throw new Error('任务 ID 已存在，不能重复创建')
    assertMode(p.permissionMode, p.fullAccessConfirmed)
    assertDir(p.cwd)
    if (!isTrusted(p.cwd)) throw new Error('UNTRUSTED')
    const files = sanitizeFiles(p.files)
    const named = files.filter((f) => !f.inline).map((f) => f.name)
    const title = p.text.replace(/\s+/g, ' ').trim().slice(0, 60) || (named.length ? named.slice(0, 3).join('、').slice(0, 60) + (named.length > 3 ? ` 等 ${named.length} 个文件` : '') : p.images.length ? '图片任务' : '新任务')
    // 工作文件夹和记忆：新建时的选择优先，没选的用项目的默认设置
    const prefs = projectPrefs(p.cwd)
    const want = p.setup?.dir ?? prefs.dir
    if (isBroadDir(p.cwd) && want !== 'shared') throw new Error('所选目录范围过大，不能安全分配独立任务目录。请选择具体项目，或明确选择直接共用该目录')
    const memory: MemoryMode = p.setup?.memory ?? prefs.memory
    if (!['shared', 'folder', 'worktree'].includes(want) || !['project', 'task', 'off'].includes(memory)) throw new Error('任务工作目录或记忆设置无效')
    let cwd = p.cwd
    let warning: string | undefined
    const patch: Partial<TaskMeta> = {}
    if (want !== 'shared') {
      const r = await createTaskDir(p.cwd, want, title, id)
      if (!r.cwd || samePath(r.cwd, p.cwd) || !isDir(r.cwd) || !['folder', 'worktree'].includes(r.mode)) throw new Error('独立任务工作目录分配失败，未回退到共用项目根目录')
      cwd = r.cwd
      warning = r.warning
      trustPath(cwd) // 建在已信任的项目里的专属文件夹，直接信任
      Object.assign(patch, { dirMode: r.mode, dirOf: p.cwd, dirBranch: r.branch, dirReadyAt: Date.now() })
      oplog('system', 'task.dir', { taskId: id, cwd, detail: `${r.mode === 'worktree' ? `独立副本（分支 ${r.branch}）` : '专属文件夹'}：${cwd}${warning ? '｜' + warning : ''}` })
    }
    if (cancelledOperations.has(id)) throw new Error('任务已停止，未向本机 CLI 发送消息')
    if (want === 'shared') patch.dirShared = true
    registerDeskSession({ taskId: id, cwd, title, createdAt: Date.now() })
    upsertTaskMeta(id, { cwd, title, source: 'desk', permissionMode: p.permissionMode, fullAccessConfirmed: p.permissionMode === 'bypassPermissions' ? true : undefined, model: p.model, memory, createdAt: Date.now(), updatedAt: Date.now(), ...patch }, true)
    touchProject(p.cwd)
    oplog('user', 'task.create', { taskId: id, cwd, detail: `${title} · 模式 ${p.permissionMode}${p.model ? ' · 模型 ' + p.model : ''} · 记忆${MEMORY_LABEL[memory]}${cwd !== p.cwd ? '' : ' · 直接在项目文件夹里'}` })
    const rt = await startRuntime(id, cwd, false, p.permissionMode, p.model)
    pushUser(rt, p.text, p.images, files)
    return { task: taskItem(id)!, warning }
  })
}
const MEMORY_LABEL: Record<MemoryMode, string> = { project: '按项目', task: '按任务', off: '不记' }
/** 下一条消息会在哪个文件夹里运行（发送前检查是否已信任用）。原文件夹已经不在、也没法改到项目文件夹里继续时返回 null */
export async function runDirOf(taskId: string): Promise<string | null> {
  if (!isKnownTask(taskId)) throw new Error('没有找到本版本 DeskCode 登记的任务')
  const rt = runtimes.get(taskId)
  if (rt) return rt.cwd
  const meta = getTaskMeta(taskId)
  if (isClassicImportedTask(meta)) return isDir(meta.cwd) ? meta.cwd : null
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

export async function sendMessage(taskId: string, text: string, images: ImageAttachment[], rawFiles?: FileAttachment[]) {
  return taskOperation(taskId, async () => {
    const initialMeta = getTaskMeta(taskId)
    let owned = getDeskSessionInfo(taskId)
    if (!owned && isClassicImportedTask(initialMeta)) {
      // 导入的是目录，不是 CLI 历史；仅用户首次实际发送才登记新会话。
      assertDir(initialMeta.cwd)
      if (!isTrusted(initialMeta.cwd)) throw new Error('UNTRUSTED')
      owned = registerDeskSession({ taskId, cwd: initialMeta.cwd, title: initialMeta.title, createdAt: initialMeta.createdAt })
    }
    if (!owned) throw new Error('没有找到本版本 DeskCode 登记的任务，不能续聊其它终端会话')
    if (owned.legacy?.origin === 'classic-0.3' && !owned.legacy.resumable && !owned.resumeSessionId) {
      throw new Error(`旧任务索引与可验证的对话已保留，但没有完整、唯一且目录匹配的 CLI 会话证据（${owned.legacy.reason}），不会当作新任务覆盖或假装续聊。请保留原始记录，或在此项目明确新建任务。`)
    }
    const files = sanitizeFiles(rawFiles)
    let rt = runtimes.get(taskId)
    const meta = getTaskMeta(taskId)
    if (rt && (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size || rt.closing || rt.ended)) throw new Error('这个任务尚未结束或正在关闭，请等待完成后再发送')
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
      const mode = storedMode(meta)
      assertMode(mode, meta?.fullAccessConfirmed)
      relocateHistory(taskId, cwd)
      upsertTaskMeta(taskId, { cwd, permissionMode: mode, source: 'desk' })
      rt = await startRuntime(taskId, cwd, owned.resumeSessionId === taskId, mode, meta?.model ?? '')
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
    pushUser(rt, text, images, files)
  })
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
  return getDeskSessionInfo(id)
}

function pushUser(rt: Runtime, text: string, images: ImageAttachment[], files: FileAttachment[] = []) {
  if (rt.ended || rt.closing || runtimes.get(rt.taskId) !== rt) throw new Error('会话已经结束，请重新发送')
  if (cancelledOperations.has(rt.taskId)) throw new Error('任务已停止，未向本机 CLI 发送消息')
  if (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size) throw new Error('任务正在运行，请勿并发发送')
  rt.sawResult = false
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  rt.idleTimer = null
  rt.interrupted = false
  rt.turnStart = Date.now()
  rt.turnFiles = new Set()
  rt.writeTools.clear()
  resolveForTask(rt.taskId, ['done', 'error'])
  upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: false, lastError: undefined, lostPerm: undefined })
  rememberAttached(rt, files)
  const att = fileSummary(images, files)
  oplog('user', 'message.send', { taskId: rt.taskId, cwd: rt.cwd, detail: (text.trim() ? text : '') + (att ? `${text.trim() ? ' ' : ''}[${att}${files.length ? '：' + files.map((f) => f.name).join('、').slice(0, 200) : ''}]` : '') })
  let content = buildContent(text, images, files)
  if (rt.notes?.length) {
    // 以 system-reminder 形式放在消息最前面：Claude 能看到，历史记录和搜索里不显示
    const reminder = { type: 'text' as const, text: `<system-reminder>\n${rt.notes.map((n) => n.text).join('\n\n')}\n</system-reminder>` }
    content = [reminder, ...(typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content)]
    upsertTaskMeta(rt.taskId, Object.assign({}, ...rt.notes.map((n) => n.patch ?? {})))
    rt.notes = undefined
  }
  const message = { type: 'user', uuid: randomUUID(), session_id: rt.taskId, message: { role: 'user', content }, parent_tool_use_id: null } as ClassicUserMessage
  // 先可靠记录，再交给本机 CLI；失败会明确报错，绝不补发旧审批或偷偷重试。
  if (!appendDeskSessionMessage(rt.taskId, rt.cwd, message)) throw new Error('用户消息未能写入本应用历史，未向本机 CLI 发送')
  rt.input.push(message)
  rt.sentTurn = true
  setState(rt, 'running')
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
  else if (meta) dir = projectMemoryDir(meta.dirOf || meta.cwd, env) // 共用项目的那一份，任务虽然在子文件夹 / 副本里
  if (dir) {
    mkdirSync(dir, { recursive: true })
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
async function startRuntime(taskId: string, cwd: string, resume: boolean, mode: PermissionMode, model: string): Promise<Runtime> {
  assertMode(mode, getTaskMeta(taskId)?.fullAccessConfirmed)
  assertOwned(taskId)
  if (modeFaults.has(taskId)) throw new Error('上次权限未可靠保存，禁止续聊；请重新切换权限模式后再发送')
  if (runtimes.has(taskId) || opening.has(taskId)) throw new Error('这个任务已有运行中的本机 CLI 会话')
  const generation = lifecycleGeneration
  opening.add(taskId)
  try {
    const loc = await findClaude(false, cwd)
    if (!loc) throw new Error('未找到 Claude Code。请在本机安装并配置 CLI，再在「环境检测」中确认。')
    const env = await buildSpawnEnv(cwd, loc.path)
    if (cancelledOperations.has(taskId) || generation !== lifecycleGeneration) throw new Error('任务已停止，未启动本机 CLI')
    assertDir(cwd)
    if (!isTrusted(cwd)) throw new Error('UNTRUSTED')
    assertMode(mode, getTaskMeta(taskId)?.fullAccessConfirmed)
    if (storedMode(getTaskMeta(taskId)) !== mode) throw new Error('任务权限已改变，未启动本机 CLI')
    const input = new InputQueue()
    const abort = new AbortController()

    const rt: Runtime = { taskId, cwd, env, permissionMode: mode, generation: randomUUID(), q: undefined as any, input, abort, state: 'idle', pending: new Map(), interrupted: false, idleTimer: null, stderrTail: [], commands: [], turnStart: Date.now(), turnFiles: new Set(), writeTools: new Map(), bgCmds: new Map(), toolIds: new Map(), attached: new Map() }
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
    const deskServer = createLocalServer({
      name: 'deskcode',
      version: '1.0.0',
      tools: [
        createLocalTool(
          'show_file',
          'Show a local file to the user in the DeskCode built-in previewer (images, charts, PDF, HTML, Markdown, code/text, CSV/Excel, Word, PowerPoint, audio, video). Use this instead of `open`/`start`/`xdg-open` whenever the user should look at a file.',
          { type: 'object', properties: { path: { type: 'string', minLength: 1, description: '绝对路径或相对当前工作目录的路径' }, title: { type: 'string', description: '可选显示标题' } }, required: ['path'], additionalProperties: false },
          async (args: { path: string; title?: string }, extra: { signal: AbortSignal }) => {
            if (extra.signal.aborted || rt.ended || rt.closing) return { content: [{ type: 'text', text: '工具请求已取消' }], isError: true }
            if (typeof args.path !== 'string' || !args.path.trim()) return { content: [{ type: 'text', text: '文件路径无效' }], isError: true }
            const p = resolveIn(rt.cwd, args.path, homedir())
            if (!isExistingFile(p)) return { content: [{ type: 'text', text: `文件不存在：${p}` }], isError: true }
            showFile(rt, p, args.title)
            return { content: [{ type: 'text', text: `文件已在 DeskCode 预览窗格中打开：${p}` }] }
          },
          { annotations: { readOnlyHint: true } }
        ),
        ...buildServiceTools({
          taskId,
          cwd: () => rt.cwd,
          also: () => getTaskMeta(taskId)?.workDirFrom,
          confirm: (toolName, toolInput, signal) => {
            if (getTaskMeta(taskId)?.permissionMode === 'plan') return Promise.resolve({ behavior: 'deny' as const, message: '当前为只读计划模式，请先通过真实 ExitPlanMode 审批再修改服务' })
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
      allowDangerouslySkipPermissions: mode === 'bypassPermissions' && meta0?.fullAccessConfirmed === true,
      includePartialMessages: true,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: [DESK_PROMPT, resume ? '' : taskDirPrompt(meta0, cwd)].filter(Boolean).join('\n') },
      settingSources: ['user', 'project', 'local'],
      mcpServers: { deskcode: deskServer },
      // service_add 在工具内部自己弹确认卡片（任何权限模式下都要用户确认），所以这里放行，避免问两次
      allowedTools: ['mcp__deskcode__show_file', ...SERVICE_READONLY, 'mcp__deskcode__service_add', 'mcp__deskcode__service_start', 'mcp__deskcode__service_stop', 'mcp__deskcode__service_restart'],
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
    if (rt.extraDir) options.additionalDirectories = [rt.extraDir]
    if (mem.settings) options.settings = mem.settings as Options['settings']
    if (resume) options.resume = taskId
    else options.sessionId = taskId

    rt.q = openClassicSession({ prompt: input, options })
    runtimes.set(taskId, rt)
    emit('task:state', { taskId, state: 'idle', pendingCount: 0 })
    rt.finished = consume(rt)
    // initialize 是本机控制请求，不发送模型消息；失败不得伪造已启动。
    try {
      const models = await rt.q.supportedModels()
      if (models.length) updateFromSession(models as any, cwd)
      if (rt.ended) throw new Error('本机 CLI 会话在初始化期间结束')
      if (rt.interrupted || cancelledOperations.has(taskId)) throw new Error('任务已停止，未向本机 CLI 发送消息')
    } catch (e) {
      rt.abort.abort()
      rt.q.close()
      throw e
    }
    return rt
  } finally { opening.delete(taskId) }
}

async function consume(rt: Runtime) {
  let failed: string | null = null
  try {
    for await (const msg of rt.q) {
      if (runtimes.get(rt.taskId) !== rt || rt.ended || rt.closing || rt.abort.signal.aborted) break
      onMessage(rt, msg as any)
    }
    if (rt.sentTurn && !rt.sawResult && !rt.interrupted && !rt.closing && !rt.abort.signal.aborted) failed = '本机 CLI 在返回本轮结果前结束，不能确认任务成功'
  } catch (e: any) {
    if (!rt.abort.signal.aborted) failed = String(e?.message ?? e)
  }
  // 进程结束：清理；旧进程不得清掉同任务的新进程。
  rt.ended = true
  rt.input.close()
  const reaped = rt.q.close()
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  dropPending(rt, 'ended', '会话已结束')
  if (failed && runtimes.get(rt.taskId) === rt) {
    const tail = rt.stderrTail.join('').trim().split('\n').slice(-6).join('\n')
    const msg = tail ? `${failed}\n${tail}` : failed
    upsertTaskMeta(rt.taskId, { lastError: msg })
    emit('task:event', { taskId: rt.taskId, msg: { type: 'deskcode_error', error: msg } })
    setState(rt, 'error')
    oplog('system', 'task.error', { taskId: rt.taskId, cwd: rt.cwd, detail: msg })
    notify({ kind: 'error', level: 'strong', taskId: rt.taskId, title: '任务出错', body: `${titleOf(rt.taskId)}：${failed.slice(0, 120)}` })
  }
  // 错误先显示；即使 Windows 的进程树回收未能确认，也绝不提前解除关闭屏障。
  await reaped
  if (runtimes.get(rt.taskId) !== rt) return
  runtimes.delete(rt.taskId)
  bgEndForTask(rt.taskId)
  if (!failed) emit('task:state', { taskId: rt.taskId, state: 'idle', pendingCount: 0 })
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
      // 不把 Bash 输出里的自然语言当作“已启动”。后台状态只认 CLI system 结构化事件。
      if (b.is_error) rt.bgCmds.delete(b.tool_use_id)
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
    const st = BG_STATUS[String(msg.status ?? '')]
    if (st) bgUpsert({ id: msg.task_id, taskId: rt.taskId, status: st, outputFile: msg.output_file || undefined })
  } else if (msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
    for (const t of msg.tasks) {
      if (!t?.task_id || (t.task_type && t.task_type !== 'local_bash')) continue
      bgUpsert({ id: t.task_id, taskId: rt.taskId, project: rt.cwd, description: String(t.description ?? ''), status: 'running' })
    }
  }
}

function onMessage(rt: Runtime, msg: any) {
  if (msg?.session_id && msg.session_id !== rt.taskId) throw new Error('CLI 返回了其它任务的会话 ID，已拒绝跨任务事件')
  if (msg.type === 'system' && msg.subtype === 'init') {
    if (msg.session_id !== rt.taskId || !setDeskSessionResumeId(rt.taskId, rt.cwd, rt.taskId)) throw new Error('CLI 未确认本任务会话 ID，已停止')
  }
  if (['assistant', 'user', 'result'].includes(msg.type)) appendDeskSessionMessage(rt.taskId, rt.cwd, msg)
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
      .then((m) => { if (!rt.ended && !rt.closing) updateFromSession(m as any, rt.cwd) })
      .catch(() => undefined)
    return
  }

  if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_use') continue
      oplog('agent', `tool.${b.name}`, { taskId: rt.taskId, cwd: rt.cwd, detail: summarizeToolInput(b.name, b.input) })
      const fp = b.input?.file_path ?? b.input?.notebook_path
      if (typeof fp === 'string' && ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) rt.writeTools.set(b.id, resolveIn(rt.cwd, fp, homedir()))
    }
  }
  if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
    for (const b of msg.message.content) {
      if (b.type !== 'tool_result') continue
      const path = rt.writeTools.get(b.tool_use_id)
      if (path && !b.is_error) rt.turnFiles.add(path)
      rt.writeTools.delete(b.tool_use_id)
    }
  }

  if (msg.type === 'result') {
    if (!rt.sentTurn || rt.sawResult) return
    rt.sawResult = true
    rt.sentTurn = false
    // result 表示本轮结束，尚未处理的请求作废，绝不在下一轮重放。
    dropPending(rt, 'ended', '本轮已结束，审批失效')
    void collectTurnOutputs(rt)
    const rawText = Array.isArray(msg.errors) ? msg.errors.join('; ') : typeof msg.result === 'string' ? msg.result : ''
    const diagnostic = /^\s*\[ede_diagnostic\]/.test(rawText) || /^\s*\[Request interrupted/.test(rawText)
    const failed = !diagnostic && (msg.is_error || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error')))
    upsertTaskMeta(rt.taskId, { updatedAt: Date.now(), unread: true })
    if (failed) {
      const error = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join('; ') : String(msg.result || msg.subtype || '本机 CLI 返回失败')
      upsertTaskMeta(rt.taskId, { lastError: error })
      setState(rt, 'error')
    } else if (rt.pending.size === 0) setState(rt, 'idle')
    // 这一轮进行中项目文件夹被改了名 / 项目归属或项目说明变了：稍后关掉进程，下次按新的设置继续
    rt.idleTimer = setTimeout(() => closeRuntime(rt.taskId), rt.restartSoon ? 1500 : IDLE_CLOSE_MS)
    if (rt.interrupted || diagnostic) {
      oplog('system', 'turn.interrupted', { taskId: rt.taskId })
    } else if (failed) {
      const text = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join('; ') : String(msg.result ?? msg.subtype)
      oplog('system', 'turn.error', { taskId: rt.taskId, detail: text })
      notify({ kind: 'error', level: 'strong', taskId: rt.taskId, title: '任务失败', body: `${titleOf(rt.taskId)}：${text.slice(0, 140)}` })
    } else {
      oplog('system', 'turn.done', { taskId: rt.taskId, detail: `用时 ${typeof msg.duration_ms === 'number' ? Math.round(msg.duration_ms / 1000) + 's' : '未知'} · 花费 ${typeof msg.total_cost_usd === 'number' ? '$' + msg.total_cost_usd.toFixed(4) : 'CLI 未提供'}` })
      notify({ kind: 'done', level: 'normal', taskId: rt.taskId, title: '任务已完成，等待你的下一步', body: `${titleOf(rt.taskId)}${typeof msg.result === 'string' && msg.result ? '：' + msg.result.replace(/\s+/g, ' ').slice(0, 100) : ''}` })
    }
    emit('tasks:changed', null)
  }
}

export function closeRuntime(taskId: string) {
  const rt = runtimes.get(taskId)
  if (!rt) return
  if (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size || rt.sentTurn) return // 忙碌中不关闭
  if (bgRunningFor(taskId)) {
    // 还有后台命令在跑：关掉会话进程会把它们一起结束，晚点再看
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = setTimeout(() => closeRuntime(taskId), IDLE_CLOSE_MS)
    return
  }
  try {
    rt.closing = true
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = null
    rt.input.close()
    rt.q.close()
  } catch {
    /* ignore */
  }
}

/** 任务列表变了（一键整理等在引擎之外改了任务记录后通知界面刷新） */
export const tasksChanged = () => emit('tasks:changed', null)
/** 任务现在忙不忙：正在运行、等你确认、还有后台命令在跑 */
export function isTaskBusy(id: string): boolean {
  const rt = runtimes.get(id)
  return opening.has(id) || taskOperations.has(id) || !!rt && (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size > 0 || !!bgRunningFor(id))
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
  if (!isKnownTask(id)) return undefined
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
  if (!isKnownTask(id)) return { ok: false, error: '没有找到本版本 DeskCode 登记的任务' }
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
  lifecycleGeneration++
  for (const id of taskOperations) cancelledOperations.add(id)
  for (const id of opening) cancelledOperations.add(id)
  for (const rt of runtimes.values()) {
    try {
      rt.closing = true
      rt.interrupted = true
      dropPending(rt, 'quit', '应用退出')
      rt.abort.abort()
      rt.input.close()
      rt.q.close()
    } catch {
      /* ignore */
    }
  }
  // 保留关闭屏障，consume 在真实进程树退出后才移除，旧初始化不会在退出后发消息。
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
  if (o.signal.aborted || rt.ended || rt.closing || rt.interrupted || runtimes.get(rt.taskId) !== rt) return Promise.resolve({ behavior: 'deny', message: '工具请求已失效' })
  const pick = ATTACH_READ_TOOLS[toolName]
  if (pick && !o.forced && isAttachedPath(rt, pick(input ?? {}))) {
    oplog('system', 'permission.auto', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}（用户附上的文件）` })
    return Promise.resolve({ behavior: 'allow', updatedInput: input })
  }
  return new Promise((resolve) => {
    const requestId = randomUUID()
    const info: PermissionRequestInfo = {
      requestId,
      taskId: rt.taskId,
      toolName,
      toolUseId: o.toolUseID,
      input,
      decisionReason: o.decisionReason,
      blockedPath: o.blockedPath,
      canAlwaysAllow: !!safeSuggestions(toolName, o.suggestions).length && !o.suppressAlwaysAllowRule,
      createdAt: Date.now()
    }
    if (toolName === 'ExitPlanMode' && !String(input.plan ?? '').trim() && typeof input.planFilePath === 'string' && isAbsPath(input.planFilePath)) {
      try {
        if (statSync(input.planFilePath).size <= 1024 * 1024) info.planText = readFileSync(input.planFilePath, 'utf8')
      } catch {
        /* 计划文件不可读，交给渲染进程从时间线兜底 */
      }
    }
    const pend: PendingPerm = { info, suggestions: o.suggestions, resolve }
    rt.pending.set(requestId, pend)
    o.signal?.addEventListener('abort', () => {
      if (rt.pending.delete(requestId)) {
        emit('perm:resolved', { taskId: rt.taskId, requestId })
        resolveForTask(rt.taskId, ['approval', 'question'], requestId, '这项请求已被取消')
        if (rt.pending.size === 0 && rt.state === 'waiting') setState(rt, 'running')
        resolve({ behavior: 'deny', message: '已取消' })
      }
    })
    setState(rt, 'waiting')
    emit('perm:request', info)
    const kind = toolName === 'AskUserQuestion' ? 'question' : 'approval'
    const { title, detail } = permTexts(toolName, input)
    notify({ kind, level: 'strong', taskId: rt.taskId, title, ref: requestId, body: `${titleOf(rt.taskId)}${detail ? ' · ' + detail.slice(0, 120) : ''}` })
    oplog('agent', 'permission.request', { taskId: rt.taskId, cwd: rt.cwd, detail: `${toolName} ${summarizeToolInput(toolName, input)}` })
  })
}

export async function respondPermission(requestId: string, d: PermissionDecision) {
  if (!d || !['allow', 'deny'].includes(d.behavior)) return false
  for (const rt of runtimes.values()) {
    const p = rt.pending.get(requestId)
    if (!p || rt.ended || rt.closing || rt.interrupted) continue
    return taskOperation(rt.taskId, async () => {
      if (rt.pending.get(requestId) !== p || rt.ended || rt.closing || rt.interrupted || runtimes.get(rt.taskId) !== rt) return false
      const { info } = p
      if (d.behavior === 'allow') {
        if (d.always && !info.canAlwaysAllow) throw new Error('此请求不支持始终允许，请仅允许一次')
        if (d.switchMode) {
          assertMode(d.switchMode)
          if (info.toolName !== 'ExitPlanMode') throw new Error('只有真实计划审批才能批准并切换执行模式')
          if (rt.permissionMode === 'bypassPermissions') throw new Error('运行中的完全允许任务不能通过计划审批切回，请等任务空闲后显式切换权限')
          await rt.q.setPermissionMode(d.switchMode)
          if (rt.pending.get(requestId) !== p || rt.ended || rt.closing || rt.interrupted || rt.abort.signal.aborted || runtimes.get(rt.taskId) !== rt || cancelledOperations.has(rt.taskId)) return false
          rt.permissionMode = d.switchMode
          // 可靠保存之后才批准计划；保存失败不得放行工具或留下模式不一致的进程。
          savePermissionMode(rt.taskId, d.switchMode)
          emit('tasks:changed', null)
        }
        const updatedPermissions: PermissionUpdate[] = []
        if (d.always) for (const suggestion of safeSuggestions(info.toolName, p.suggestions)) updatedPermissions.push({ ...suggestion, destination: 'session' })
        rt.pending.delete(requestId)
        p.resolve({ behavior: 'allow', updatedInput: d.updatedInput ?? info.input, ...(updatedPermissions.length ? { updatedPermissions } : {}) })
        oplog('user', d.always ? 'permission.allow_always' : 'permission.allow', { taskId: rt.taskId, cwd: rt.cwd, detail: `${info.toolName} ${summarizeToolInput(info.toolName, info.input)}` })
      } else {
        rt.pending.delete(requestId)
        p.resolve({ behavior: 'deny', message: d.message || '用户拒绝了这次操作，请换一种方式或先询问用户。' })
        oplog('user', 'permission.deny', { taskId: rt.taskId, cwd: rt.cwd, detail: `${info.toolName} ${summarizeToolInput(info.toolName, info.input)}` })
      }
      resolveForTask(rt.taskId, ['approval', 'question'], requestId)
      emit('perm:resolved', { taskId: rt.taskId, requestId })
      if (rt.pending.size === 0) setState(rt, 'running')
      else emit('task:state', { taskId: rt.taskId, state: rt.state, pendingCount: rt.pending.size })
      return true
    })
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
  if (taskOperations.has(taskId)) cancelledOperations.add(taskId)
  if (!isKnownTask(taskId) && taskOperations.has(taskId)) return
  assertKnownTask(taskId)
  const rt = runtimes.get(taskId)
  if (!rt) return
  rt.interrupted = true
  dropPending(rt, 'ended', '用户中断了任务，本次审批已取消')
  oplog('user', 'task.interrupt', { taskId, cwd: rt.cwd })
  // 仅等待真实 CLI 控制确认；失败由 transport 关闭会话并明确报错。
  await rt.q.interrupt()
  // 仍保持忙碌，直到 CLI result/进程结束；避免旧轮与新轮交错。
}

export async function setPermissionMode(taskId: string, mode: PermissionMode, fullAccessConfirmed?: boolean) {
  return taskOperation(taskId, async () => {
    assertKnownTask(taskId)
    assertMode(mode, fullAccessConfirmed)
    const meta = getTaskMeta(taskId)
    const prev = storedMode(meta)
    const rt = runtimes.get(taskId)
    if (opening.has(taskId) || rt && (rt.state === 'running' || rt.state === 'waiting' || rt.pending.size || rt.sentTurn || bgRunningFor(taskId))) throw new Error('任务正在运行或还有真实工具审批 / 后台命令，请等当前任务空闲后再切换权限模式')
    if (rt?.closing || rt?.ended) throw new Error('任务正在停止或关闭，请等待完成后再切换权限模式')
    if (rt && (rt.permissionMode === 'bypassPermissions' || mode === 'bypassPermissions')) {
      // skip 能力由启动参数决定：跨边界不能只热切模式，必须回收旧进程。
      closeRuntime(taskId)
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([rt.finished, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('旧会话进程树尚未确认退出，未切换权限；请等待关闭完成')), 5000) })])
      } finally { if (timer) clearTimeout(timer) }
      if (runtimes.has(taskId)) throw new Error('旧会话尚未关闭，未切换权限')
    } else if (rt) {
      if (rt.idleTimer) clearTimeout(rt.idleTimer)
      rt.idleTimer = null
      await rt.q.setPermissionMode(mode)
      if (rt.ended || rt.closing || rt.abort.signal.aborted || runtimes.get(taskId) !== rt || cancelledOperations.has(taskId)) throw new Error('权限切换期间任务已停止，未更新授权')
      rt.permissionMode = mode
    }
    if (cancelledOperations.has(taskId)) throw new Error('任务已停止，未更新授权')
    savePermissionMode(taskId, mode)
    if (rt && !rt.closing && !rt.ended) rt.idleTimer = setTimeout(() => closeRuntime(taskId), rt.restartSoon ? 1500 : IDLE_CLOSE_MS)
    oplog('user', 'task.mode', { taskId, detail: `${prev ?? '?'} → ${mode}` })
    emit('tasks:changed', null)
  })
}

export async function setModel(taskId: string, model: string) {
  return taskOperation(taskId, async () => {
    assertKnownTask(taskId)
    if (typeof model !== 'string' || model.length > 256 || /[\r\n\0]/.test(model)) throw new Error('模型名称无效')
    const rt = runtimes.get(taskId)
    if (rt && (rt.state === 'running' || rt.pending.size)) throw new Error('请等待当前轮次结束后再切换模型')
    if (rt) await rt.q.setModel(model || undefined)
    upsertTaskMeta(taskId, { model })
    oplog('user', 'task.model', { taskId, detail: model || '默认' })
    emit('tasks:changed', null)
  })
}

// ---------- 管理 ----------
export async function renameTask(taskId: string, title: string) {
  assertKnownTask(taskId)
  const t = title.trim()
  if (!t) return
  if (getDeskSessionInfo(taskId) && !renameDeskSession(taskId, t)) throw new Error('任务重命名未写入历史，未更改标题')
  upsertTaskMeta(taskId, { title: t })
  oplog('user', 'task.rename', { taskId, detail: t })
}

export function patchTask(taskId: string, p: Partial<Pick<TaskMeta, 'pinned' | 'archived' | 'unread'>>) {
  assertKnownTask(taskId)
  const prev = getTaskMeta(taskId)
  upsertTaskMeta(taskId, p)
  if (p.pinned !== undefined) oplog('user', p.pinned ? 'task.pin' : 'task.unpin', { taskId })
  if (p.archived !== undefined) oplog('user', p.archived ? 'task.archive' : 'task.unarchive', { taskId })
  void prev
}

export async function deleteTask(taskId: string) {
  return taskOperation(taskId, async () => {
    assertKnownTask(taskId)
    const rt = runtimes.get(taskId)
    if (rt) {
      dropPending(rt, 'ended', '任务已删除，审批失效')
      rt.closing = true
      rt.abort.abort()
      rt.input.close()
      rt.q.close()
    }
    if (getDeskSessionInfo(taskId) && !deleteDeskSession(taskId)) throw new Error('任务历史未删除，保留任务元数据以便检查')
    deleteTaskMeta(taskId)
    resolveForTask(taskId, ['approval', 'question', 'done', 'error'])
    oplog('user', 'task.delete', { taskId, detail: '仅删除本应用记录，不删除本机 CLI 会话或工作文件' })
  })
}

export async function loadHistory(taskId: string): Promise<any[]> {
  if (!getDeskSessionInfo(taskId) && isClassicImportedTask(getTaskMeta(taskId))) return []
  const owned = assertOwned(taskId)
  const messages = getDeskSessionMessages(taskId)
  if (!owned.legacy) return messages
  const boundary = owned.legacy
  const unavailable = ['transcript-too-large', 'transcript-budget-exhausted'].includes(boundary.reason)
    ? '旧历史超过本地安全读取预算，本次没有完整复制；原始 CLI 文件未改动'
    : '旧历史缺失、未完整落盘、目录不匹配或候选不唯一'
  const explanation = boundary.origin === 'workbench-0.4'
    ? '版本升级保留说明：此任务来自 0.4.0 普通终端工作台，已保留名称、工作目录及所属项目。旧终端滚屏、输入和运行中的 shell 未写入磁盘，不能恢复或当作 CLI 对话续聊。这里发送第一条消息会创建新的经典对话，不会重启旧终端或补发旧命令。'
    : boundary.resumable
      ? '版本升级保留说明：已按本应用登记的任务 ID 和目录验证并保留旧对话主链。只有本机 CLI 仍能恢复该 ID、原工作目录可用并重新获准时才能续聊；查看历史不启动 CLI。未落盘的流式片段、旧审批和运行中的工具不会恢复。'
      : `版本升级保留说明：旧任务索引、项目归属和可验证的完整消息已保留；${unavailable}（${boundary.reason}）。这不表示旧任务原本没有对话。为避免错接或覆盖，已禁止直接续聊；可在原项目明确新建任务。`
  return [{ type: 'deskcode_error', uuid: `migration-${taskId}`, error: explanation, timestamp: new Date(owned.createdAt).toISOString() }, ...messages]
}

export function projectName(cwd: string) {
  return basename(cwd) || cwd
}
