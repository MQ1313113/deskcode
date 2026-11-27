// 主进程 / 预加载 / 渲染进程共用的类型

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

export type TaskState = 'idle' | 'running' | 'waiting' | 'error'

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  defaultPermissionMode: PermissionMode
  defaultModel: string // '' = Claude Code 默认
  claudePath: string // 手动指定 claude 可执行文件；空 = 自动检测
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
  skippedVersion: string // 用户选择“跳过此版本”
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  defaultPermissionMode: 'default',
  defaultModel: '',
  claudePath: '',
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
  skippedVersion: ''
}

/** 每个任务（= 一个 Claude Code 会话）在客户端侧的元数据 */
export interface TaskMeta {
  id: string // = sessionId
  cwd: string
  title: string
  pinned: boolean
  archived: boolean
  createdAt: number
  updatedAt: number
  permissionMode: PermissionMode
  model: string
  source: 'desk' | 'terminal' // 在本客户端创建 / 来自终端的历史会话
  gitBranch?: string
  unread: boolean
  lastError?: string
}

export interface TaskListItem extends TaskMeta {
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
  kind: 'approval' | 'question' | 'done' | 'error' | 'system'
  level: 'strong' | 'normal'
  taskId?: string
  title: string
  body: string
  read: boolean
  handled?: boolean // 强提醒类事项是否已处理
  ref?: string // 关联的审批请求 id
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
}

// ---------- 环境检测 ----------
export type CheckStatus = 'ok' | 'warn' | 'missing' | 'error' | 'checking'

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
  ready: boolean // 必需项均通过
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

export const MODEL_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: '默认模型' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' }
]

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
export type UpdateStatus = 'idle' | 'checking' | 'uptodate' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
export interface UpdateState {
  status: UpdateStatus
  current: string
  repo: string // 当前实际使用的更新源
  info?: UpdateInfo
  progress?: { received: number; total: number }
  error?: string
  lastCheck?: number
  /** 能否在应用内完成安装；不能时只提供手动下载，原因见 manualReason */
  canAutoInstall: boolean
  manualReason?: string
}
