import type {
  AppNotification,
  EnvLogLine,
  EnvReport,
  FileHit,
  ImageAttachment,
  OpLogEntry,
  PermissionDecision,
  PermissionMode,
  PermissionRequestInfo,
  ProjectInfo,
  Settings,
  SlashCommandInfo,
  TaskListItem,
  TaskMeta,
  TaskState,
  UpdateState
} from '@shared/types'

export interface AppInfo {
  version: string
  platform: 'darwin' | 'win32' | 'linux'
  arch: string
  userData: string
  home: string
}

export type SettingsPatch = Partial<Settings> & { apiKeyPlain?: string; updateTokenPlain?: string }

export interface Events {
  'task:event': { taskId: string; msg: any }
  'task:state': { taskId: string; state: TaskState; pendingCount: number }
  'task:init': { taskId: string; model?: string; tools?: string[]; permissionMode?: string; commands: SlashCommandInfo[]; mcp?: any[] }
  'tasks:changed': null
  'perm:request': PermissionRequestInfo
  'perm:resolved': { taskId: string; requestId: string }
  'notify:new': AppNotification
  'notify:changed': null
  'notify:open': { taskId?: string; id: string }
  'env:log': EnvLogLine
  'oplog:new': OpLogEntry
  'app:focus': null
  'update:state': UpdateState
}

export interface Api {
  app: { info(): Promise<AppInfo>; openExternal(url: string): Promise<void> }
  update: {
    state(): Promise<UpdateState>
    check(): Promise<UpdateState>
    download(): Promise<UpdateState>
    cancel(): Promise<void>
    install(): Promise<{ ok: boolean; error?: string }>
    skip(): Promise<void>
    openPage(): Promise<void>
    seen(): Promise<void>
  }
  env: {
    check(): Promise<EnvReport>
    installClaude(): Promise<boolean>
    installGit(): Promise<boolean>
    login(): Promise<void>
    loginCancel(): Promise<void>
    openTerminal(cmd: string): Promise<void>
    refresh(): Promise<void>
  }
  settings: { get(): Promise<Settings>; set(p: SettingsPatch): Promise<Settings> }
  tasks: {
    list(): Promise<TaskListItem[]>
    create(p: { id: string; cwd: string; text: string; images: ImageAttachment[]; permissionMode: PermissionMode; model: string }): Promise<{ ok: true; task: TaskListItem } | { ok: false; error: string }>
    send(id: string, text: string, images: ImageAttachment[]): Promise<{ ok: boolean; error?: string }>
    interrupt(id: string): Promise<void>
    history(id: string): Promise<any[]>
    setMode(id: string, m: PermissionMode): Promise<void>
    setModel(id: string, m: string): Promise<void>
    rename(id: string, t: string): Promise<void>
    patch(id: string, p: Partial<Pick<TaskMeta, 'pinned' | 'archived' | 'unread'>>): Promise<void>
    delete(id: string): Promise<void>
    pending(): Promise<PermissionRequestInfo[]>
    commands(): Promise<SlashCommandInfo[]>
  }
  perm: { respond(requestId: string, d: PermissionDecision): Promise<boolean> }
  ui: { setActiveTask(id: string | null): Promise<void> }
  projects: {
    recent(): Promise<ProjectInfo[]>
    pick(): Promise<string | null>
    isTrusted(p: string): Promise<boolean>
    trust(p: string): Promise<boolean>
    reveal(p: string): Promise<void>
    open(p: string): Promise<void>
  }
  fs: { search(cwd: string, q: string): Promise<FileHit[]> }
  git: { info(cwd: string): Promise<{ branch: string; dirty: number } | null> }
  notify: { list(): Promise<AppNotification[]>; read(id: string): Promise<void>; readAll(): Promise<void>; clear(): Promise<void> }
  oplog: { list(q: { taskId?: string; actor?: string; search?: string; limit?: number }): Promise<OpLogEntry[]>; export(): Promise<string | null> }
  on<K extends keyof Events>(ch: K, cb: (p: Events[K]) => void): () => void
}

export const api: Api = (window as any).api
