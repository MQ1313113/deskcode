// 主进程 / 预加载 / 渲染进程共用的类型

import type { EffortLevel, TaskEffort } from './effort'
export type { EffortLevel, TaskEffort, SetEffortResult } from './effort'

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

export type TaskState = 'idle' | 'running' | 'waiting' | 'error'

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  defaultPermissionMode: PermissionMode
  defaultModel: string // '' = Claude Code 默认
  claudePath: string // 手动指定 claude 可执行文件；空 = 自动检测
  connectionMode?: 'follow' | 'custom' // 跟随本机 Claude Code / 使用 DeskCode 自定义连接
  proxy: string // 例如 http://127.0.0.1:7890
  apiBaseUrl: string // 自定义网关（可选）
  apiKeyEnc: string // 加密保存的 API Key / Auth Token（可选）
  apiKeyKind: 'apiKey' | 'authToken'
  extraEnv: string // KEY=VALUE 每行一项
  notifyOS: boolean
  notifySound: boolean
  setupDone: boolean
  sidebarWidth: number
  // —— 版本校验与更新 ——
  autoCheckUpdate: boolean // 启动时和运行中定期检查新版本
  updateMode: 'auto' | 'manual' // auto：发现新版本后台下载，下载好再请你确认重启；manual：发现后只提醒，由你点“下载并更新”
  updateRepo: string // 更新源（GitHub 仓库，owner/name）；空 = 使用内置默认
  updateTokenEnc: string // 私有仓库用的只读 Token（加密保存，可选）
  updateMirror: string // 下载加速前缀（可选），例如 https://ghfast.top/
  updateAutoMirror: boolean // 直连 GitHub 很慢或连不上时，自动测试并改用公共加速线路下载（始终用 GitHub 官方 SHA-256 校验）
  skippedVersion: string // 用户选择“跳过此版本”
  // —— 服务面板 ——
  servicesOnQuit: 'ask' | 'stop' | 'keep' // 退出时还有服务在运行：每次询问 / 全部停止 / 保持运行
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  defaultPermissionMode: 'default',
  defaultModel: '',
  claudePath: '',
  connectionMode: 'follow',
  proxy: '',
  apiBaseUrl: '',
  apiKeyEnc: '',
  apiKeyKind: 'apiKey',
  extraEnv: '',
  notifyOS: true,
  notifySound: true,
  setupDone: false,
  sidebarWidth: 288,
  autoCheckUpdate: true,
  updateMode: 'auto',
  updateRepo: '',
  updateTokenEnc: '',
  updateMirror: '',
  updateAutoMirror: true,
  skippedVersion: '',
  servicesOnQuit: 'ask'
}

/** 工作目录、记忆、文件与服务属于任务，不以当前会话编号定位 */
export interface TaskMeta {
  id: string // 未切换时也是原始会话编号
  activeSessionId?: string
  sessions?: import('./context').SessionPart[]
  sessionPending?: boolean
  contextSnapshot?: import('./context').ContextInfo
  compactCount?: number
  cwd: string
  title: string
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  permissionMode: PermissionMode
  model: string
  /** 下一条输入的推理强度；缺省/空字符串完全继承本机 Claude Code。 */
  effort?: TaskEffort
  source: 'desk' | 'terminal' // 在本客户端创建 / 来自终端的历史会话
  gitBranch?: string
  unread: boolean
  lastError?: string
  /** 用户随消息附上过的文件 / 文件夹（规范化路径，文件夹以 / 结尾），Claude 读取它们时不再询问 */
  attached?: string[]
  /** 所属项目（分组）：拖到其他项目后记下的项目路径；没有时按 cwd 归到它所在文件夹的项目。只影响侧栏分组，任务仍在 cwd 里运行 */
  project?: string
  /** 已经在对话里告诉过 Claude 的最近一次项目文件夹改名时间（避免每次继续对话都重复说） */
  movedNotedAt?: number
  /** 已经告诉过 Claude「这个任务放进了哪个项目」的项目路径（项目文件夹作为附加目录交给 Claude） */
  projectNotedFor?: string
  /** 原来的工作文件夹已不存在，移进项目后改在项目文件夹（cwd）里继续：记下原来的文件夹 */
  orphanFrom?: string
  /** 退出（或会话中断）时还有事项在等你确认：那些确认被取消了，记在这里，回到任务时提醒 */
  lostPerm?: LostPerm
  /** 这个任务的工作文件夹是怎么来的：folder = 项目里专属的文件夹，worktree = 独立的 Git 副本，没有 = 直接在项目文件夹里（以前的任务） */
  dirMode?: 'folder' | 'worktree'
  /** 专属文件夹（或副本）建在哪个项目文件夹里 */
  dirOf?: string
  /** 独立副本所在的分支 */
  dirBranch?: string
  /** 专属文件夹 / 独立副本建好的时间：之前就在里面的文件（副本检出的项目文件）不算任务的产出 */
  dirReadyAt?: number
  /** 新建任务时自己选了「直接用项目文件夹」：一键整理不再打扰这类任务 */
  dirShared?: boolean
  /** 整理前的工作文件夹（以前在项目文件夹里做的文件还在那里）；下一条消息会告诉 Claude 一次 */
  workDirFrom?: string
  /** 是否已经告诉过 Claude 工作文件夹换了（workDirFrom 对应的说明） */
  workDirNoted?: boolean
  /** Claude 自己记的记忆放在哪：project = 项目里所有任务共用，task = 这个任务单独一份，off = 不记。没有这个字段的以前的任务 = 按项目（沿用原来的位置） */
  memory?: MemoryMode
  /** 已经告诉 Claude 的记忆位置（目录路径 / off / default）。续接的会话沿用开始时的系统提示，位置变了要在消息里再说一次 */
  memoryNotedFor?: string
}

/** 新任务的工作文件夹：folder = 在项目里给它建一个专属文件夹；worktree = 独立的 Git 副本（有自己的分支）；shared = 直接用项目文件夹 */
export type DirMode = 'folder' | 'worktree' | 'shared'
/** Claude 自己记的记忆：project = 项目里所有任务共用，task = 每个任务单独一份，off = 不记 */
export type MemoryMode = 'project' | 'task' | 'off'
/** 项目里新建任务时的默认设置 */
export interface ProjectPrefs {
  dir: DirMode
  memory: MemoryMode
}
export const DEFAULT_PREFS: ProjectPrefs = { dir: 'folder', memory: 'task' }
/** 新建任务时的选择（没传的用项目的默认设置） */
export interface TaskSetup {
  dir?: DirMode
  memory?: MemoryMode
}
/** 记忆文件夹里的一份文件 */
export interface MemoryFile {
  name: string
  size: number
  mtime: number
}
export interface MemoryInfo {
  /** 当前生效的方式 */
  mode: MemoryMode
  /** 这项记忆放在哪（不记时为空） */
  dir: string
  files: MemoryFile[]
  /** 项目共用的那份记忆有多少个文件（用来决定要不要提示「从项目复制一份」） */
  projectFiles: number
  /** 这个任务是不是新建的（以前的任务没有「单独一份」，切换时才会新建） */
  legacy: boolean
}
/** 一键整理：某个项目里共用项目文件夹的任务 */
export interface OrganizeTask {
  id: string
  title: string
  /** 现在的工作文件夹（= 项目文件夹） */
  from: string
  /** 整理后的专属文件夹 */
  to: string
  /** 正在运行，这次不整理 */
  busy?: boolean
}
export interface OrganizeProject {
  path: string
  name: string
  tasks: OrganizeTask[]
  /** 项目里原有的记忆有多少个文件（可以复制给每个任务） */
  memoryFiles: number
}
export interface OrganizePlan {
  projects: OrganizeProject[]
}
export interface OrganizeBatch {
  id: string
  ts: number
  undone?: number
  copyMemory: boolean
  tasks: { id: string; title: string; from: string; to: string; project: string }[]
}
export interface OrganizeState extends OrganizePlan {
  /** 这份计划的指纹：点「以后再说」后，计划没变就不再提示 */
  sig: string
  dismissed: boolean
  /** 最近一次还没撤销的整理 */
  last?: OrganizeBatch
}
/** 记忆属于谁：某个任务（按它当前的方式），或某个项目共用的那份 */
export interface MemScope {
  taskId?: string
  project?: string
}
export interface OrganizeResult {
  ok: boolean
  error?: string
  batch?: OrganizeBatch
  /** 因为正在运行等原因跳过的任务数 */
  skipped?: number
}

/** 有事项在等你确认时应用退出（或会话中断），这些确认被取消了：记下来，回到任务时提醒一次，可以让 Claude 重新执行 */
export interface LostPerm {
  ts: number
  reason: 'quit' | 'ended' | 'restart'
  items: { title: string; detail: string }[]
}

export interface TaskListItem extends TaskMeta {
  /** 侧栏里归属的项目分组（= project ?? home） */
  group: string
  /** 没有移到别的项目时所在的分组：包含任务文件夹的项目（子文件夹里的任务归到上级项目），否则就是任务文件夹 */
  home: string
  state: TaskState
  pendingCount: number // 等待你确认的事项数
}

export interface ImageAttachment {
  mediaType: string // image/png ...
  data: string // base64（不含前缀）
  name?: string
}

export interface PermissionRequestInfo {
  requestId: string
  taskId: string
  toolName: string
  toolUseId: string
  input: Record<string, any>
  decisionReason?: string
  blockedPath?: string
  canAlwaysAllow: boolean
  createdAt: number
  /** ExitPlanMode：从计划文件读出的计划正文 */
  planText?: string
}

export type PermissionDecision =
  | { behavior: 'allow'; always?: boolean; updatedInput?: Record<string, any>; switchMode?: PermissionMode }
  | { behavior: 'deny'; message?: string }

export interface AppNotification {
  id: string
  ts: number
  kind: 'approval' | 'question' | 'done' | 'error' | 'system' | 'service'
  level: 'strong' | 'normal'
  taskId?: string
  title: string
  body: string
  read: boolean
  handled?: boolean // 强提醒类事项是否已处理
  closed?: string // 没等到你处理就取消了（应用退出、会话中断等）：写明原因；有这个字段时显示“已取消”而不是“已处理”
  ref?: string // 关联的审批请求 id；服务通知为 service:<服务 id>
}

export interface OpLogEntry {
  id: string
  ts: number
  actor: 'user' | 'agent' | 'system'
  action: string
  taskId?: string
  cwd?: string
  detail?: string
}

export interface ProjectInfo {
  path: string
  name: string
  lastUsed: number
  trusted: boolean
  /** 用户在 DeskCode 里新建 / 添加的项目（没有任务也会显示在侧栏） */
  added?: boolean
  /** 文件夹是否还在磁盘上 */
  exists?: boolean
}
/** 侧栏 / 新建项目需要的项目信息 */
export interface ProjectsState {
  /** 用户新建 / 添加的项目（含已在磁盘上删除的，exists=false） */
  mine: ProjectInfo[]
  /** 从列表中移除的项目目录：侧栏不再显示它和它的任务，重新添加即可恢复 */
  hidden: string[]
  /** 自定义显示名称：目录 → 名称 */
  names: Record<string, string>
  /** 文件夹已不在磁盘上的项目目录（被改名 / 删除），侧栏显示提示 */
  missing: string[]
  /** 置顶的项目（排在项目列表最前面） */
  pinned: string[]
  /** 用户拖动排出的项目顺序；不在里面的项目（新建的 / 新出现的）排在最前面 */
  order: string[]
  /** 每个项目新建任务时的默认设置（没设置过的项目用默认：专属文件夹 + 按任务记忆） */
  prefs: Record<string, ProjectPrefs>
  /** 新建项目的默认存放位置（上次使用的位置，或 ~/Projects） */
  defaultParent: string
  gitAvailable: boolean
}
export interface CreateProjectInput {
  mode: 'new' | 'existing'
  /** new：存放位置 */
  parent?: string
  /** new：文件夹名；existing：显示名称（可空） */
  name?: string
  /** existing：已有文件夹 */
  path?: string
  git?: boolean
  claudeMd?: boolean
  intro?: string
  /** existing：同时信任该文件夹 */
  trust?: boolean
}
export interface CreateProjectResult {
  ok: boolean
  path?: string
  error?: string
  /** 已创建，但附带步骤失败（例如 git init） */
  warnings?: string[]
  /** existing：该目录原本就在列表中 */
  already?: boolean
}

// ---------- 环境检测 ----------
export type CheckStatus = 'neutral' | 'ok' | 'warn' | 'missing' | 'error' | 'checking'

export interface EnvCheckItem {
  id: 'system' | 'claude' | 'auth' | 'git' | 'network'
  title: string
  status: CheckStatus
  detail: string
  fixable: boolean
  fixLabel?: string
  required: boolean
}

export interface EnvReport {
  platform: string
  arch: string
  supported: boolean
  claudePath: string | null
  claudeVersion: string | null
  claudeSource: 'custom' | 'system' | 'bundled' | null
  items: EnvCheckItem[]
  ready: boolean // 本地必需项无缺失或错误；不代表接口或凭据已验证
  ts: number
}

export interface EnvLogLine {
  stepId: string
  stream: 'stdout' | 'stderr' | 'info'
  text: string
}

// ---------- IPC ----------
export interface SlashCommandInfo {
  name: string
  description?: string
}

export interface FileHit {
  rel: string
  isDir: boolean
}

// ---------- 文件预览 / 产出文件 ----------
export type FileKind = 'image' | 'pdf' | 'html' | 'markdown' | 'csv' | 'excel' | 'word' | 'ppt' | 'audio' | 'video' | 'code' | 'text' | 'archive' | 'other'

export interface FileStat {
  path: string
  name: string
  ext: string
  kind: FileKind
  exists: boolean
  isDir: boolean
  size: number
  mtime: number
}

/** 任务文件证据；只有 deliver 是明确交付，其他来源仅供全部文件查看。 */
export interface OutputFile {
  path: string
  ts: number
  src: 'write' | 'scan' | 'show' | 'deliver'
  turnId?: string
  toolUseId?: string
}

export interface SheetData {
  name: string
  rows: string[][]
  totalRows: number
  totalCols: number
  truncated: boolean
}

export type PreviewData =
  | { type: 'text'; text: string; truncated: boolean; encoding: string; size: number }
  | { type: 'sheet'; sheets: SheetData[] }
  | { type: 'word'; html: string; warnings: number }
  | { type: 'slides'; thumb?: string; slides: { n: number; texts: string[] }[] }
  | { type: 'thumb'; thumb?: string }
  | { type: 'error'; error: string }

export type ShareTarget = 'wechat' | 'feishu' | 'system'

// ---------- 历史搜索 ----------
/** u = 我说的，a = Claude 回复，c = 命令，f = 文件，task = 任务标题 */
export type SearchKind = 'task' | 'u' | 'a' | 'c' | 'f'

export interface SearchQuery {
  q: string
  kind?: SearchKind | 'all'
  cwd?: string
  since?: number
}

export interface SearchHit {
  kind: SearchKind
  sid: string
  cwd: string
  title: string
  ts: number
  snippet: string
  id?: string // 消息 uuid / tool_use_id，用于定位
  path?: string
  op?: string // 文件：write / edit / read
  count?: number // 任务：消息条数
}

export interface SearchResult {
  q: string
  counts: Record<SearchKind, number>
  hits: SearchHit[]
  sessions: number
  indexing: boolean
  progress?: { done: number; total: number }
  ms: number
}

export const MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '默认模型' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' }
]

/** Claude Code 当前可用的模型（与终端里 /model 看到的一致） */
export interface ModelEntry {
  value: string // 传给 Claude Code 的值（--model / /model）；'' 表示默认模型
  label: string // 中文显示名，例如 “Opus 5.5”“默认（Opus 5.5）”
  hint: string // 说明，例如 “最强能力 · claude-opus-5-5”
  resolved?: string // 实际调用的模型 ID
  version?: string // 从模型 ID 推出的版本号，例如 “5.5”
  short: string // 输入框下方按钮上显示的简称
  custom?: boolean // 第三方 / 自定义模型
  displayName: string // Claude Code 原始名称
  description: string // Claude Code 原始说明
  /** undefined = CLI 未报告，false = 明确不支持；不根据模型名猜测。 */
  supportsEffort?: boolean
  supportedEffortLevels?: EffortLevel[]
}

export interface ModelList {
  models: ModelEntry[]
  source: 'cli' | 'fallback' // 从 Claude Code 读取 / 读取失败时的内置列表
  updatedAt: number
  /** 此结果对应的绝对工作目录；跨任务监听 models:update 时须过滤。 */
  cwd?: string
  error?: string
}

export const MODE_OPTIONS: { value: PermissionMode; label: string; hint: string; danger?: boolean }[] = [
  { value: 'default', label: '每次询问', hint: '编辑文件、运行命令前先问你' },
  { value: 'acceptEdits', label: '自动接受编辑', hint: '文件修改自动通过，命令仍需确认' },
  { value: 'plan', label: '计划模式', hint: '只读分析，先给方案再动手' },
  { value: 'bypassPermissions', label: '完全放行', hint: '不再询问任何操作，请谨慎使用', danger: true }
]

// ---------- 版本校验与更新 ----------
export interface UpdateInfo {
  version: string
  name: string
  notes: string
  publishedAt: string
  pageUrl: string
  assetName?: string
  assetSize?: number
}
export interface UpdateProgress {
  received: number
  total: number
  speed?: number // 字节/秒（最近几秒的平均）
  via?: string // 当前线路，例如“GitHub 直连”“ghfast.top 加速”
  conns?: number // 正在使用的连接数
  note?: string // 例如“网络波动，正在自动重连…”
}
export interface UpdateInstallResult {
  ok: boolean
  /** 用户拒绝本次退出；不是安装错误，也没有启动 updater。 */
  canceled?: boolean
  error?: string
}
export type UpdateStatus = 'idle' | 'checking' | 'uptodate' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
export interface UpdateState {
  status: UpdateStatus
  /** 主进程正在询问退出 / 准备安装；不代表 helper 已经启动。 */
  installPending?: boolean
  current: string
  repo: string // 当前实际使用的更新源
  info?: UpdateInfo
  progress?: UpdateProgress
  error?: string
  /** 下载失败后会在这个时间自动重试（毫秒时间戳） */
  retryAt?: number
  lastCheck?: number
  /** 能否在应用内完成安装；不能时只提供手动下载，原因见 manualReason */
  canAutoInstall: boolean
  manualReason?: string
}
