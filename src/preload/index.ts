import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { SetEffortResult, TaskEffort } from '@shared/effort'
import type { ConnectionTestInput } from '@shared/connection-test'

const invoke = (ch: string, ...args: any[]) => ipcRenderer.invoke(ch, ...args)

const on = (ch: string, cb: (payload: any) => void) => {
  const handler = (_e: unknown, payload: any) => cb(payload)
  ipcRenderer.on(ch, handler)
  return () => ipcRenderer.removeListener(ch, handler)
}

const api = {
  app: {
    info: () => invoke('app:info'),
    openExternal: (url: string) => invoke('app:openExternal', url)
  },
  update: {
    state: () => invoke('update:state'),
    check: () => invoke('update:check'),
    download: () => invoke('update:download'),
    cancel: () => invoke('update:cancel'),
    install: () => invoke('update:install'),
    skip: () => invoke('update:skip'),
    openPage: () => invoke('update:openPage'),
    seen: () => invoke('update:seen')
  },
  env: {
    check: (cwd?: string) => invoke('env:check', cwd),
    testContext: (input: ConnectionTestInput) => invoke('env:testContext', input),
    test: (input: ConnectionTestInput & { id: string; contextId: string }) => invoke('env:test', input),
    testCancel: (id: string) => invoke('env:testCancel', id),
    installClaude: () => invoke('env:installClaude'),
    installGit: () => invoke('env:installGit'),
    login: () => invoke('env:login'),
    loginCancel: () => invoke('env:loginCancel'),
    openTerminal: (cmd: string) => invoke('env:openTerminal', cmd),
    refresh: () => invoke('env:refresh')
  },
  settings: {
    get: () => invoke('settings:get'),
    set: (p: any) => invoke('settings:set', p)
  },
  tasks: {
    list: () => invoke('tasks:list'),
    create: (p: any) => invoke('tasks:create', p),
    send: (id: string, text: string, images: any[], files?: any[]) => invoke('tasks:send', id, text, images, files ?? []),
    interrupt: (id: string) => invoke('tasks:interrupt', id),
    setMemory: (id: string, mode: string) => invoke('tasks:setMemory', id, mode),
    history: (id: string) => invoke('tasks:history', id),
    historyPage: (id: string, request?: import('@shared/history').HistoryRequest) => invoke('tasks:historyPage', id, request),
    context: (id: string, full?: boolean) => invoke('tasks:context', id, full),
    compact: (id: string, focus: string) => invoke('tasks:compact', id, focus),
    recover: (id: string, kind: 'fresh' | 'fork', expected: string) => invoke('tasks:recover', id, kind, expected),
    setMode: (id: string, m: string) => invoke('tasks:setMode', id, m),
    setModel: (id: string, m: string) => invoke('tasks:setModel', id, m),
    setEffort: (id: string, effort: TaskEffort): Promise<SetEffortResult> => invoke('tasks:setEffort', id, effort),
    rename: (id: string, t: string) => invoke('tasks:rename', id, t),
    patch: (id: string | string[], p: any) => invoke('tasks:patch', id, p),
    move: (id: string | string[], project: string) => invoke('tasks:move', id, project),
    runDir: (id: string) => invoke('tasks:runDir', id),
    delete: (id: string | string[]) => invoke('tasks:delete', id),
    pending: () => invoke('tasks:pending'),
    dismissLost: (id: string | string[]) => invoke('tasks:dismissLost', id),
    commands: () => invoke('tasks:commands')
  },
  models: {
    list: (cwd?: string, force?: boolean) => invoke('models:list', cwd, force)
  },
  perm: {
    respond: (requestId: string, d: any) => invoke('perm:respond', requestId, d)
  },
  ui: {
    setActiveTask: (id: string | null) => invoke('ui:activeTask', id)
  },
  memory: {
    info: (scope: unknown) => invoke('memory:info', scope),
    read: (scope: unknown, name: string) => invoke('memory:read', scope, name),
    clear: (scope: unknown) => invoke('memory:clear', scope),
    copyFromProject: (taskId: string) => invoke('memory:copyFromProject', taskId),
    reveal: (scope: unknown) => invoke('memory:reveal', scope)
  },
  organize: {
    state: () => invoke('organize:state'),
    apply: (o: unknown) => invoke('organize:apply', o),
    undo: (id: string) => invoke('organize:undo', id),
    dismiss: (sig: string) => invoke('organize:dismiss', sig)
  },
  projects: {
    recent: () => invoke('projects:recent'),
    state: () => invoke('projects:state'),
    validate: (parent: string, name: string) => invoke('projects:validate', parent, name),
    pickParent: (current?: string) => invoke('projects:pickParent', current),
    pickExisting: () => invoke('projects:pickExisting'),
    create: (inp: unknown) => invoke('projects:create', inp),
    remove: (p: string) => invoke('projects:remove', p),
    rename: (p: string, name: string) => invoke('projects:rename', p, name),
    pin: (p: string, on: boolean) => invoke('projects:pin', p, on),
    setPrefs: (p: string, prefs: unknown) => invoke('projects:setPrefs', p, prefs),
    dirOptions: (p: string) => invoke('projects:dirOptions', p),
    reorder: (list: string[]) => invoke('projects:reorder', list),
    readNote: (p: string) => invoke('projects:readNote', p),
    writeNote: (p: string, text: string) => invoke('projects:writeNote', p, text),
    relocate: (from: string) => invoke('projects:relocate', from),
    pick: () => invoke('projects:pick'),
    isTrusted: (p: string) => invoke('projects:isTrusted', p),
    trust: (p: string) => invoke('projects:trust', p),
    reveal: (p: string) => invoke('projects:reveal', p),
    open: (p: string) => invoke('projects:open', p)
  },
  fs: {
    search: (cwd: string, q: string) => invoke('fs:search', cwd, q),
    /** 拖入 / 选择 / 粘贴的文件在本机上的真实路径（内存里的数据没有路径，返回空字符串） */
    pathOf: (f: File): string => {
      try {
        return webUtils.getPathForFile(f) || ''
      } catch {
        return ''
      }
    },
    /** 没有本机路径的附件（例如从网页复制的文件数据）先存到 DeskCode 的数据目录 */
    saveAttachment: (name: string, data: ArrayBuffer) => invoke('fs:saveAttachment', name, data),
    pickAttachments: () => invoke('fs:pickAttachments')
  },
  files: {
    stat: (paths: string[]) => invoke('files:stat', paths),
    preview: (p: string) => invoke('files:preview', p),
    htmlUrl: (p: string, root?: string) => invoke('files:htmlUrl', p, root),
    thumb: (p: string, w?: number, h?: number) => invoke('files:thumb', p, w, h),
    open: (p: string, taskId?: string) => invoke('files:open', p, taskId),
    reveal: (p: string, taskId?: string) => invoke('files:reveal', p, taskId),
    saveAs: (paths: string[], taskId?: string) => invoke('files:saveAs', paths, taskId),
    zipSave: (paths: string[], taskId?: string) => invoke('files:zipSave', paths, taskId),
    copy: (paths: string[], taskId?: string) => invoke('files:copy', paths, taskId),
    share: (paths: string[], target: string, taskId?: string) => invoke('files:share', paths, target, taskId),
    outputs: (taskId: string) => invoke('outputs:list', taskId)
  },
  search: {
    query: (q: any) => invoke('search:query', q),
    stats: () => invoke('search:stats')
  },
  git: {
    info: (cwd: string) => invoke('git:info', cwd)
  },
  notify: {
    list: () => invoke('notify:list'),
    read: (id: string) => invoke('notify:read', id),
    remove: (id: string): Promise<boolean> => invoke('notify:remove', id),
    readAll: () => invoke('notify:readAll'),
    clear: () => invoke('notify:clear')
  },
  oplog: {
    list: (q: any) => invoke('oplog:list', q),
    export: () => invoke('oplog:export')
  },
  services: {
    list: () => invoke('services:list'),
    add: (p: any) => invoke('services:add', p),
    update: (id: string, p: any) => invoke('services:update', id, p),
    remove: (id: string) => invoke('services:remove', id),
    start: (id: string, taskId?: string) => invoke('services:start', id, taskId),
    stop: (id: string, taskId?: string) => invoke('services:stop', id, taskId),
    restart: (id: string, taskId?: string) => invoke('services:restart', id, taskId),
    input: (id: string, text: string) => invoke('services:input', id, text),
    interrupt: (id: string) => invoke('services:interrupt', id),
    logs: (id: string, runId?: string) => invoke('services:logs', id, runId),
    logText: (id: string, runId?: string, errorsOnly?: boolean) => invoke('services:logText', id, runId, errorsOnly),
    watch: (ids: string[]) => invoke('services:watch', ids),
    detect: (cwd: string) => invoke('services:detect', cwd),
    bgStop: (id: string) => invoke('services:bgStop', id),
    saveLog: (id: string, runId?: string, errorsOnly?: boolean) => invoke('services:saveLog', id, runId, errorsOnly),
    openLogDir: (id: string) => invoke('services:openLogDir', id),
    openUrl: (url: string, inApp?: boolean) => invoke('services:openUrl', url, inApp)
  },
  on
}

contextBridge.exposeInMainWorld('api', api)

export type DeskApi = typeof api
