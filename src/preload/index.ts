import { contextBridge, ipcRenderer } from 'electron'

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
    check: () => invoke('env:check'),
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
    send: (id: string, text: string, images: any[]) => invoke('tasks:send', id, text, images),
    interrupt: (id: string) => invoke('tasks:interrupt', id),
    history: (id: string) => invoke('tasks:history', id),
    setMode: (id: string, m: string) => invoke('tasks:setMode', id, m),
    setModel: (id: string, m: string) => invoke('tasks:setModel', id, m),
    rename: (id: string, t: string) => invoke('tasks:rename', id, t),
    patch: (id: string, p: any) => invoke('tasks:patch', id, p),
    delete: (id: string) => invoke('tasks:delete', id),
    pending: () => invoke('tasks:pending'),
    commands: () => invoke('tasks:commands')
  },
  perm: {
    respond: (requestId: string, d: any) => invoke('perm:respond', requestId, d)
  },
  ui: {
    setActiveTask: (id: string | null) => invoke('ui:activeTask', id)
  },
  projects: {
    recent: () => invoke('projects:recent'),
    pick: () => invoke('projects:pick'),
    isTrusted: (p: string) => invoke('projects:isTrusted', p),
    trust: (p: string) => invoke('projects:trust', p),
    reveal: (p: string) => invoke('projects:reveal', p),
    open: (p: string) => invoke('projects:open', p)
  },
  fs: {
    search: (cwd: string, q: string) => invoke('fs:search', cwd, q)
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
    readAll: () => invoke('notify:readAll'),
    clear: () => invoke('notify:clear')
  },
  oplog: {
    list: (q: any) => invoke('oplog:list', q),
    export: () => invoke('oplog:export')
  },
  on
}

contextBridge.exposeInMainWorld('api', api)

export type DeskApi = typeof api
