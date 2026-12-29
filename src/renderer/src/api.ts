import type {
  AppNotification,
  CreateProjectInput,
  CreateProjectResult,
  ProjectsState,
  EnvLogLine,
  EnvReport,
  MemoryInfo,
  MemoryMode,
  MemScope,
  OrganizeResult,
  OrganizeState,
  ProjectPrefs,
  TaskSetup,
  FileHit,
  FileStat,
  ImageAttachment,
  OpLogEntry,
  OutputFile,
  PermissionDecision,
  PermissionMode,
  PermissionRequestInfo,
  PreviewData,
  ProjectInfo,
  SearchQuery,
  SearchResult,
  Settings,
  ShareTarget,
  SlashCommandInfo,
  TaskListItem,
  TaskMeta,
  TaskState,
  UpdateInstallResult,
  UpdateState,
  ModelList
} from '@shared/types'
import type { FileAttachment } from '@shared/attachments'
import type { TaskEffort } from '@shared/effort'
import type { BgTaskView, DetectedService, ServiceInput, ServiceLogLine, ServiceView } from '@shared/services'
import type { ConnectionTestInput, ConnectionTestContext, ConnectionTestResult } from '@shared/connection-test'
import type { ContextInfo } from '@shared/context'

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
  'task:context': { taskId: string; info: ContextInfo | null }
  'task:init': { taskId: string; model?: string; tools?: string[]; permissionMode?: string; commands: SlashCommandInfo[]; mcp?: any[] }
  'tasks:changed': null
  'projects:moved': { from: string; to: string; name: string; manual?: boolean }
  'projects:changed': null
  'perm:request': PermissionRequestInfo
  'perm:resolved': { taskId: string; requestId: string }
  'notify:new': AppNotification
  'notify:changed': null
  'notify:open': { taskId?: string; id: string }
  'env:log': EnvLogLine
  'oplog:new': OpLogEntry
  'app:focus': null
  'connection:changed': { taskId: string; busy: boolean }
  'update:state': UpdateState
  'outputs:changed': { taskId: string }
  'preview:show': { taskId: string; path: string; title?: string }
  'search:progress': { done: number; total: number }
  'search:indexed': { sessions: number }
  'ui:menu': string
  'services:changed': { services: ServiceView[]; bg: BgTaskView[] }
  'services:log': { id: string; runId?: string; lines: ServiceLogLine[] }
  'models:update': ModelList
}

export type SaveResult = { ok: boolean; dest?: string; count?: number; error?: string }
export type ShareResult = { ok: boolean; copied: 'files' | 'path' | 'fail'; launched: boolean; zipped?: string; error?: string }
export type SearchStats = { sessions: number; indexing: boolean; progress?: { done: number; total: number }; lastScan: number }

export interface Api {
  app: { info(): Promise<AppInfo>; openExternal(url: string): Promise<void> }
  update: {
    state(): Promise<UpdateState>
    check(): Promise<UpdateState>
    download(): Promise<UpdateState>
    cancel(): Promise<void>
    install(): Promise<UpdateInstallResult>
    skip(): Promise<void>
    openPage(): Promise<void>
    seen(): Promise<void>
  }
  env: {
    check(cwd?: string): Promise<EnvReport>
    testContext(input: ConnectionTestInput): Promise<ConnectionTestContext>
    test(input: ConnectionTestInput & { id: string; contextId: string }): Promise<ConnectionTestResult>
    testCancel(id: string): Promise<void>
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
    create(p: { id: string; cwd: string; text: string; images: ImageAttachment[]; files: FileAttachment[]; permissionMode: PermissionMode; model: string; effort?: TaskEffort; setup?: TaskSetup }): Promise<{ ok: true; task: TaskListItem; warning?: string; messageId?: string } | { ok: false; error: string }>
    send(id: string, text: string, images: ImageAttachment[], files?: FileAttachment[]): Promise<{ ok: boolean; error?: string; messageId?: string }>
    /** 下一条消息会在哪个文件夹里运行；原文件夹已不在、也没法在项目文件夹里继续时为 null */
    runDir(id: string): Promise<string | null>
    interrupt(id: string): Promise<void>
    /** 改这个任务的记忆方式：从下一条消息起生效 */
    setMemory(id: string, mode: MemoryMode): Promise<{ ok: boolean; error?: string }>
    history(id: string): Promise<any[]>
    historyPage(id: string, request?: import('@shared/history').HistoryRequest): Promise<import('@shared/history').HistoryPage>
    /** 默认仅读取已有用量；完整分类可能联网，仅由用户主动请求。 */
    context(id: string, full?: boolean): Promise<ContextInfo | null>
    compact(id: string, focus: string): Promise<{ ok: boolean; error?: string }>
    recover(id: string, kind: 'fork' | 'fresh', expectedSessionId: string): Promise<{ ok: boolean; error?: string }>
    setMode(id: string, m: PermissionMode): Promise<void>
    setModel(id: string, m: string): Promise<void>
    setEffort(id: string, effort: TaskEffort): Promise<{ ok: boolean; effort?: TaskEffort; error?: string }>
    rename(id: string, t: string): Promise<void>
    /** 置顶 / 归档 / 已读：可一次传多个任务 */
    patch(id: string | string[], p: Partial<Pick<TaskMeta, 'pinned' | 'archived' | 'unread'>>): Promise<void>
    /** 放进另一个项目分组（任务仍在原来的文件夹里运行）：可一次传多个任务 */
    move(id: string | string[], project: string): Promise<{ ok: boolean; moved?: number; error?: string }>
    delete(id: string | string[]): Promise<void>
    pending(): Promise<PermissionRequestInfo[]>
    /** 知道了：不再在任务里提醒“有确认被取消” */
    dismissLost(id: string | string[]): Promise<void>
    commands(): Promise<SlashCommandInfo[]>
  }
  models: { list(cwd?: string, force?: boolean): Promise<ModelList> }
  perm: { respond(requestId: string, d: PermissionDecision): Promise<boolean> }
  ui: { setActiveTask(id: string | null): Promise<void> }
  /** Claude 自己记的记忆：查看、清空、在访达里打开 */
  memory: {
    info(scope: MemScope): Promise<MemoryInfo | null>
    read(scope: MemScope, name: string): Promise<{ ok: boolean; text?: string; error?: string }>
    clear(scope: MemScope): Promise<number>
    /** 把项目共用的记忆复制一份给这个任务 */
    copyFromProject(taskId: string): Promise<number>
    reveal(scope: MemScope): Promise<boolean>
  }
  /** 一键整理：给共用项目文件夹的任务各建专属文件夹 */
  organize: {
    state(): Promise<OrganizeState>
    apply(o: { projects?: string[]; copyMemory?: boolean }): Promise<OrganizeResult>
    undo(batchId: string): Promise<OrganizeResult>
    dismiss(sig: string): Promise<void>
  }
  projects: {
    recent(): Promise<ProjectInfo[]>
    state(): Promise<ProjectsState>
    validate(parent: string, name: string): Promise<{ path?: string; error?: string }>
    pickParent(current?: string): Promise<string | null>
    pickExisting(): Promise<string | null>
    create(inp: CreateProjectInput): Promise<CreateProjectResult>
    remove(p: string): Promise<boolean>
    rename(p: string, name: string): Promise<boolean>
    pin(p: string, on: boolean): Promise<boolean>
    /** 项目里新建任务的默认设置 */
    setPrefs(p: string, prefs: Partial<ProjectPrefs>): Promise<{ ok: boolean; prefs?: ProjectPrefs; error?: string }>
    /** 能不能给任务建独立 Git 副本 */
    dirOptions(p: string): Promise<{ worktree: { ok: boolean; why?: string } }>
    /** 拖动后侧栏里全部项目的新顺序 */
    reorder(list: string[]): Promise<boolean>
    /** 项目说明：项目文件夹里的 CLAUDE.md */
    readNote(p: string): Promise<{ ok: boolean; file?: string; exists?: boolean; text?: string; error?: string }>
    writeNote(p: string, text: string): Promise<{ ok: boolean; file?: string; reloaded?: number; error?: string }>
    /** 文件夹被手动改名后，让用户指出改名后的文件夹 */
    relocate(from: string): Promise<{ ok: boolean; canceled?: boolean; path?: string; name?: string; error?: string }>
    pick(): Promise<string | null>
    isTrusted(p: string): Promise<boolean>
    trust(p: string): Promise<boolean>
    reveal(p: string): Promise<void>
    open(p: string): Promise<void>
  }
  fs: { search(cwd: string, q: string): Promise<FileHit[]>; pathOf(f: File): string; saveAttachment(name: string, data: ArrayBuffer): Promise<string>; pickAttachments(): Promise<{ path: string; name: string; size?: number; isDir?: boolean; image?: { mediaType: string; data: string } }[]> }
  files: {
    stat(paths: string[]): Promise<FileStat[]>
    preview(p: string): Promise<PreviewData>
    htmlUrl(p: string, root?: string): Promise<string>
    thumb(p: string, w?: number, h?: number): Promise<string | undefined>
    open(p: string, taskId?: string): Promise<string>
    reveal(p: string, taskId?: string): Promise<void>
    saveAs(paths: string[], taskId?: string): Promise<SaveResult>
    zipSave(paths: string[], taskId?: string): Promise<SaveResult>
    copy(paths: string[], taskId?: string): Promise<'files' | 'path' | 'fail'>
    share(paths: string[], target: ShareTarget, taskId?: string): Promise<ShareResult>
    outputs(taskId: string): Promise<OutputFile[]>
  }
  search: { query(q: SearchQuery): Promise<SearchResult>; stats(): Promise<SearchStats> }
  git: { info(cwd: string): Promise<{ branch: string; dirty: number } | null> }
  notify: { list(): Promise<AppNotification[]>; read(id: string): Promise<void>; remove(id: string): Promise<boolean>; readAll(): Promise<void>; clear(): Promise<void> }
  oplog: { list(q: { taskId?: string; actor?: string; search?: string; limit?: number }): Promise<OpLogEntry[]>; export(): Promise<string | null> }
  services: {
    list(): Promise<{ services: ServiceView[]; bg: BgTaskView[] }>
    add(p: ServiceInput & { project: string; origin?: 'user' | 'detected'; taskId?: string }): Promise<ServiceView>
    update(id: string, p: Partial<ServiceInput>): Promise<ServiceView>
    remove(id: string): Promise<void>
    start(id: string, taskId?: string): Promise<ServiceView>
    stop(id: string, taskId?: string): Promise<ServiceView | null>
    restart(id: string, taskId?: string): Promise<ServiceView>
    input(id: string, text: string): Promise<boolean>
    interrupt(id: string): Promise<'sent' | 'stopped' | 'none'>
    logs(id: string, runId?: string): Promise<{ runId?: string; lines: ServiceLogLine[] }>
    logText(id: string, runId?: string, errorsOnly?: boolean): Promise<string>
    watch(ids: string[]): Promise<void>
    detect(cwd: string): Promise<DetectedService[]>
    bgStop(id: string): Promise<boolean>
    saveLog(id: string, runId?: string, errorsOnly?: boolean): Promise<string | null>
    openLogDir(id: string): Promise<void>
    openUrl(url: string, inApp?: boolean): Promise<void>
  }
  on<K extends keyof Events>(ch: K, cb: (p: Events[K]) => void): () => void
}

export const api: Api = (window as any).api

/** IPC 抛出的错误去掉 “Error invoking remote method …: Error:” 前缀 */
export const errMsg = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
