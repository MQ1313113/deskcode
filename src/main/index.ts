import { getDeskSessionInfo } from './classicHistory'
import { app, clipboard, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell, type MenuItemConstructorOptions } from 'electron'
import { join, basename, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import * as store from './store'
import { oplog, onOpLog, readOpLog, exportOpLogCsv } from './oplog'
import * as engine from './engine'
import { ClassicDirectoryImport } from './classicDirectoryImport'
import { ensureClassicWorkspace } from './classicWorkspace'
import { initNotify, refreshBadge, setActiveTask } from './notify'
import { cancelDownload, checkForUpdate, downloadUpdate, getUpdateState, initUpdater, installUpdate, openReleasePage, resolveUpdateNotifs, shutdownUpdater, skipVersion } from './updater'
import { cancelLogin, checkEnv, installClaude, installGit, openInTerminal, startLogin } from './env'
import { findClaude, invalidateClaudeCache, invalidateShellEnv, loadShellEnv, run } from './claude'
import * as files from './files'
import { initSearch, search, searchStats } from './search'
import * as services from './services'
import { detectServices } from './detect'
import { listModels, initModels } from './models'
import * as projects from './projects'
import * as folders from './folders'
import * as organize from './organize'
import { INLINE_IMAGE, INLINE_IMAGE_MAX, MAX_ATTACHMENTS, type FileAttachment } from '@shared/attachments'
import type { CreateProjectInput, EnvLogLine, FileHit, ImageAttachment, MemScope, MemoryMode, PermissionDecision, PermissionMode, ProjectInfo, ProjectPrefs, SearchQuery, Settings, ShareTarget, TaskSetup, UpdateInstallResult, UpdateState } from '@shared/types'
import type { ServiceInput } from '@shared/services'

// v0.3.7 正式包 productName / Electron app name 均为 DeskCode（大小写不可改）。
// 正式版沿用同一 userData，绝不读取或迁入 DeskCodeClassicPreview。
app.setName('DeskCode')
if (!app.isPackaged && process.env.DESKCODE_USERDATA) app.setPath('userData', process.env.DESKCODE_USERDATA)
else if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', join(app.getPath('appData'), 'DeskCode'))
if (process.platform === 'win32') app.setAppUserModelId('com.deskcode.app')
const rendererFile = join(__dirname, '../renderer/index.html')
const expectedPage = pathToFileURL(rendererFile).href
files.registerFileScheme()

let win: BrowserWindow | null = null
let directoryImport: ClassicDirectoryImport | null = null
const emit = (channel: string, payload: any) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

function createWindow() {
  const isMac = process.platform === 'darwin'
  const iconPath = join(__dirname, '../../resources/icon.png')
  const hasIcon = existsSync(iconPath)
  if (isMac && hasIcon) {
    try {
      app.dock?.setIcon(iconPath)
    } catch {
      /* 打包后由 .app 自带图标，忽略 */
    }
  }
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 980,
    minHeight: 620,
    show: false,
    title: 'DeskCode',
    ...(hasIcon && !isMac ? { icon: iconPath } : {}),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161618' : '#ffffff',
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 18 } }
      : { titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e6e6e6' : '#333333', height: 44 } }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      plugins: true // 内置 PDF 预览
    }
  })
  const imports = new ClassicDirectoryImport()
  directoryImport = imports
  win.webContents.once('destroyed', () => { imports.dispose(); if (directoryImport === imports) directoryImport = null })
  win.on('close', (e) => {
    // 安装询问 / helper 启动期间保留窗口；失败后必须还能显示错误。
    if (!quitReady && (exitKind === 'update' || process.platform !== 'darwin')) {
      e.preventDefault()
      if (!exitRequest) void requestExit('quit')
    }
  })
  win.on('ready-to-show', () => win?.show())
  win.on('focus', () => {
    try {
      win?.flashFrame(false)
    } catch {
      /* ignore */
    }
    emit('app:focus', null)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win?.webContents.getURL()) {
      e.preventDefault()
      if (/^https?:\/\//.test(url)) shell.openExternal(url)
    }
  })
  void win.loadFile(rendererFile)
}

// ---------- 应用菜单（mac 菜单栏；Windows 上隐藏，仅保留编辑快捷键） ----------
function buildMenu() {
  const isMac = process.platform === 'darwin'
  const send = (cmd: string) => () => emit('ui:menu', cmd)
  // 快捷键由页面自己处理（registerAccelerator: false 只在菜单里显示提示），避免触发两次
  const acc = (a: string) => ({ accelerator: a, registerAccelerator: false })
  const checkUpdate: MenuItemConstructorOptions = { label: '检查更新…', click: send('checkUpdate') }
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: 'DeskCode',
            submenu: [
              { role: 'about', label: '关于 DeskCode' },
              checkUpdate,
              { type: 'separator' },
              { label: '设置…', ...acc('Cmd+,'), click: send('settings') },
              { type: 'separator' },
              { role: 'services', label: '服务' },
              { type: 'separator' },
              { role: 'hide', label: '隐藏 DeskCode' },
              { role: 'hideOthers', label: '隐藏其他' },
              { role: 'unhide', label: '全部显示' },
              { type: 'separator' },
              { role: 'quit', label: '退出 DeskCode' }
            ]
          } as MenuItemConstructorOptions
        ]
      : []),
    {
      label: '文件',
      submenu: [
        { label: '新任务', ...acc('CmdOrCtrl+N'), click: send('newTask') },
        { label: '新建项目…', ...acc('CmdOrCtrl+Shift+N'), click: send('newProject') },
        { type: 'separator' },
        { label: '搜索历史…', ...acc('CmdOrCtrl+K'), click: send('search') },
        { label: '在对话中查找…', ...acc('CmdOrCtrl+F'), click: send('find') },
        ...(isMac ? [] : ([{ type: 'separator' }, checkUpdate, { label: '设置…', ...acc('Ctrl+,'), click: send('settings') }, { type: 'separator' }, { role: 'quit', label: '退出' }] as MenuItemConstructorOptions[]))
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        ...(app.isPackaged ? [] : [{ role: 'reload', label: '重新载入' } as MenuItemConstructorOptions]),
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' }
      ]
    },
    { role: 'windowMenu', label: '窗口' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ---------- 文件搜索（@ 提及） ----------
const IGNORE = new Set(['node_modules', '.git', '.next', 'dist', 'out', 'build', '.venv', '__pycache__', '.idea', '.vscode', 'target', '.cache', 'release', '.DS_Store'])
const fileCache = new Map<string, { at: number; files: FileHit[] }>()
function listFiles(cwd: string): FileHit[] {
  const hit = fileCache.get(cwd)
  if (hit && Date.now() - hit.at < 30_000) return hit.files
  const out: FileHit[] = []
  const walk = (dir: string, depth: number) => {
    if (out.length > 4000 || depth > 6) return
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const n of names) {
      if (IGNORE.has(n) || (n.startsWith('.') && n !== '.github')) continue
      const full = join(dir, n)
      let isDir = false
      try {
        isDir = statSync(full).isDirectory()
      } catch {
        continue
      }
      out.push({ rel: full.slice(cwd.length + 1), isDir })
      if (isDir) walk(full, depth + 1)
      if (out.length > 4000) return
    }
  }
  walk(cwd, 0)
  fileCache.set(cwd, { at: Date.now(), files: out })
  return out
}

function searchFiles(cwd: string, q: string): FileHit[] {
  const all = listFiles(cwd)
  const s = q.toLowerCase()
  if (!s) return all.slice(0, 30)
  const scored: { h: FileHit; score: number }[] = []
  for (const h of all) {
    const low = h.rel.toLowerCase()
    const base = basename(low)
    let score = -1
    if (base === s) score = 100
    else if (base.startsWith(s)) score = 80
    else if (base.includes(s)) score = 60
    else if (low.includes(s)) score = 40
    if (score >= 0) scored.push({ h, score: score - low.length * 0.01 })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 30).map((x) => x.h)
}

// ---------- IPC ----------
function registerIpc() {
  const h = (ch: string, fn: (...a: any[]) => any) => ipcMain.handle(ch, async (e, ...args) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame || e.senderFrame.url.split('#')[0] !== expectedPage) throw new Error('只接受本地经典工作台主页面的请求。')
    if (quitReady) throw new Error('应用正在退出，不能再启动任务或变更授权。')
    return fn(...args)
  })
  const envLog = (l: EnvLogLine) => emit('env:log', l)

  h('app:quickWorkspace', () => {
    const { path, created } = ensureClassicWorkspace(homedir())
    store.addProject(path)
    // 只预信任刚由本次调用独占新建的空目录；同名已有目录仍需用户确认。
    if (created) store.trustPath(path)
    oplog('user', 'project.quick-workspace', { cwd: path, detail: created ? '首次发送，新建默认工作区' : '首次发送，使用已有默认工作区' })
    return path
  })
  h('classicDirectoryImport:pick', (...args: unknown[]) => {
    if (args.length || !directoryImport || !win) throw new Error('请在当前经典工作台中选择目录。')
    return directoryImport.pick(win)
  })
  h('classicDirectoryImport:confirm', (token: unknown, picks: unknown) => {
    if (!directoryImport) throw new Error('预览未打开，请重新选择目录。')
    const result = directoryImport.confirm(token, picks)
    emit('projects:changed', null); emit('tasks:changed', null)
    return result
  })
  h('classicDirectoryImport:cancel', (token: unknown) => directoryImport?.cancel(token))
  h('app:info', () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch, userData: app.getPath('userData'), home: homedir() }))
  h('app:openExternal', (url: string) => /^https?:\/\//.test(url) && shell.openExternal(url))
  // 版本校验与更新
  h('update:state', () => publicUpdateState())
  h('update:check', async () => {
    if (exitRequest || installStarted) return publicUpdateState()
    installError = undefined
    await checkForUpdate({ manual: true })
    return publicUpdateState()
  })
  h('update:download', async () => {
    if (exitRequest || installStarted) return publicUpdateState()
    installError = undefined
    await downloadUpdate({ manual: true })
    return publicUpdateState()
  })
  h('update:cancel', () => cancelDownload())
  h('update:install', () => requestExit('update'))
  h('update:skip', () => { if (!exitRequest && !installStarted) skipVersion() })
  h('update:openPage', () => openReleasePage())
  h('update:seen', () => resolveUpdateNotifs())

  // 环境
  h('env:check', () => checkEnv())
  h('env:installClaude', async () => {
    const ok = await installClaude(envLog)
    invalidateClaudeCache()
    return ok
  })
  h('env:installGit', () => installGit(envLog))
  h('env:login', () => startLogin(envLog))
  h('env:loginCancel', () => cancelLogin())
  h('env:openTerminal', (cmd: string) => openInTerminal(cmd || 'claude'))
  h('env:refresh', () => {
    invalidateClaudeCache()
    invalidateShellEnv()
  })

  // 设置
  const maskSecrets = (s: Settings): Settings => ({ ...s, apiKeyEnc: s.apiKeyEnc ? '__set__' : '', updateTokenEnc: s.updateTokenEnc ? '__set__' : '' })
  h('settings:get', () => maskSecrets(store.getSettings()))
  h('settings:set', (p: Partial<Settings> & { apiKeyPlain?: string; updateTokenPlain?: string }) => {
    const { apiKeyPlain, updateTokenPlain, ...rest } = p as any
    const patch: Partial<Settings> = { ...rest }
    delete (patch as any).apiKeyEnc
    delete (patch as any).updateTokenEnc
    if (apiKeyPlain !== undefined) patch.apiKeyEnc = store.encryptSecret(apiKeyPlain)
    if (updateTokenPlain !== undefined) patch.updateTokenEnc = updateTokenPlain ? store.encryptSecret(updateTokenPlain) : ''
    const next = store.patchSettings(patch)
    if (patch.theme) nativeTheme.themeSource = patch.theme
    invalidateClaudeCache()
    // Key / 网关 / 环境变量可能变了：后台重新读取模型列表（变了会推送 models:update）
    if (['apiBaseUrl', 'apiKeyPlain', 'apiKeyKind', 'extraEnv', 'claudePath', 'proxy'].some((k) => k in p)) setTimeout(() => void listModels({ force: true }).catch(() => undefined), 300)
    oplog('user', 'settings.change', { detail: Object.keys(p).filter((k) => k !== 'apiKeyPlain' && k !== 'updateTokenPlain').join(',') + (apiKeyPlain !== undefined ? ',apiKey' : '') + (updateTokenPlain !== undefined ? ',updateToken' : '') })
    return maskSecrets(next)
  })

  // 任务
  h('tasks:list', () => engine.listTasks())
  h('tasks:create', async (p: { cwd: string; text: string; images: ImageAttachment[]; permissionMode: PermissionMode; fullAccessConfirmed?: boolean; model: string; setup?: TaskSetup }) => {
    try {
      const r = await engine.createTask(p)
      return { ok: true, task: r.task, warning: r.warning }
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) }
    }
  })
  h('tasks:send', async (id: string, text: string, images: ImageAttachment[], fileList?: FileAttachment[]) => {
    try {
      await engine.sendMessage(id, text, images, fileList)
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) }
    }
  })
  h('tasks:interrupt', (id: string) => engine.interrupt(id))
  h('tasks:history', (id: string) => engine.loadHistory(id))
  // 仅确认对话的正向操作传 true；模式字符串、全局默认和计划审批不代表授权。
  h('tasks:setMode', (id: string, m: PermissionMode, fullAccessConfirmed?: boolean) => engine.setPermissionMode(id, m, fullAccessConfirmed))
  h('tasks:setModel', (id: string, m: string) => engine.setModel(id, m))
  h('tasks:rename', (id: string, t: string) => engine.renameTask(id, t))
  // 拖到其他项目分组（只改归属，不动工作文件夹和会话记录）
  h('tasks:copyResume', (id: unknown) => {
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) throw new Error('无效的任务标识。')
    const info = getDeskSessionInfo(id)
    if (!info || info.resumeSessionId !== id) throw new Error('此任务尚没有经过本机命令确认的会话。')
    clipboard.writeText(`claude --resume ${id}`)
    return { cwd: info.cwd }
  })
  h('tasks:runDir', (id: string) => engine.runDirOf(id))
  h('tasks:move', (ids: string | string[], project: string) => engine.moveTasks(Array.isArray(ids) ? ids : [ids], project, projects.displayName))
  h('tasks:patch', async (ids: string | string[], p: any) => {
    await engine.patchTasks(Array.isArray(ids) ? ids : [ids], p)
    emit('tasks:changed', null)
  })
  h('tasks:delete', async (ids: string | string[]) => {
    for (const id of new Set(Array.isArray(ids) ? ids : [ids])) if (typeof id === 'string' && id) await engine.deleteTask(id)
    emit('tasks:changed', null)
  })
  h('tasks:pending', () => engine.pendingPermissions())
  // 任务里“上次退出时有确认被取消”的提醒：知道了
  h('tasks:dismissLost', (ids: string | string[]) => {
    engine.dismissLost((Array.isArray(ids) ? ids : [ids]).filter((x) => typeof x === 'string' && x))
    emit('tasks:changed', null)
  })
  h('tasks:commands', () => engine.getKnownCommands())
  h('models:list', (cwd?: string, force?: boolean) => listModels({ cwd, force }))
  h('perm:respond', (requestId: string, d: PermissionDecision) => engine.respondPermission(requestId, d))
  h('ui:activeTask', (id: string | null) => {
    setActiveTask(id)
    if (id) {
      store.upsertTaskMeta(id, { unread: false })
    }
  })

  // 项目
  h('projects:recent', (): Promise<ProjectInfo[]> => projects.recentProjects())
  h('projects:state', () => projects.projectsState())
  h('projects:validate', (parent: string, name: string) => projects.validateNew(parent, name))
  h('projects:pickParent', async (current?: string) => {
    const r = await dialog.showOpenDialog(win!, {
      title: '选择项目存放位置',
      buttonLabel: '选择',
      defaultPath: current && existsSync(current) ? current : homedir(),
      properties: ['openDirectory', 'createDirectory']
    })
    return r.canceled ? null : r.filePaths[0]
  })
  h('projects:pickExisting', async () => {
    const r = await dialog.showOpenDialog(win!, { title: '选择项目文件夹', buttonLabel: '选择', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  h('projects:create', (inp: CreateProjectInput) => projects.createProject(inp))
  h('projects:remove', (p: string) => projects.removeProject(p))
  h('projects:rename', (p: string, name: string) => projects.renameProject(p, name))
  h('projects:pin', (p: string, on: boolean) => projects.pinProject(p, on))
  h('projects:setPrefs', (p: string, prefs: Partial<ProjectPrefs>) => {
    const r = projects.setPrefs(p, prefs)
    if (r.ok) emit('projects:changed', null)
    return r
  })
  h('projects:dirOptions', (p: string) => projects.dirOptions(p))
  h('tasks:setMemory', (id: string, mode: MemoryMode) => engine.setTaskMemory(id, mode))
  h('memory:info', (scope: MemScope) => engine.memoryInfo(scope))
  h('memory:read', (scope: MemScope, name: string) => engine.memoryRead(scope, String(name)))
  h('memory:clear', (scope: MemScope) => engine.memoryClear(scope))
  h('memory:copyFromProject', (taskId: string) => engine.memoryCopyFromProject(taskId))
  h('memory:reveal', async (scope: MemScope) => {
    const d = await engine.memoryDirOf(scope)
    if (d && existsSync(d)) void shell.openPath(d)
    return !!d
  })
  h('organize:state', () => organize.buildState())
  h('organize:apply', (o: { projects?: string[]; copyMemory?: boolean }) => organize.applyOrganize(o ?? {}))
  h('organize:undo', (id: string) => organize.undoOrganize(String(id)))
  h('organize:dismiss', (sig: string) => store.setOrganizeDismissed(String(sig)))
  h('projects:reorder', (list: string[]) => projects.reorderProjects(list))
  // 项目说明：项目文件夹里的 CLAUDE.md
  h('projects:readNote', (p: string) => projects.readNote(p))
  h('projects:writeNote', (p: string, text: string) => projects.writeNote(p, text))
  // 文件夹被手动改名、又没能自动认出（例如连上级文件夹一起改了）：让用户指出改名后的文件夹
  h('projects:relocate', async (from: string) => {
    const par = dirname(from)
    const r = await dialog.showOpenDialog(win!, {
      title: `找到「${basename(from) || from}」改名后的文件夹`,
      buttonLabel: '就是这个',
      defaultPath: par && existsSync(par) ? par : homedir(),
      properties: ['openDirectory']
    })
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true }
    return projects.relocateProject(from, r.filePaths[0])
  })
  h('projects:pick', async () => {
    const r = await dialog.showOpenDialog(win!, { title: '选择工作目录', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  h('projects:isTrusted', (p: string) => engine.isTrusted(p))
  h('projects:trust', (p: string) => {
    store.trustPath(p)
    oplog('user', 'project.trust', { cwd: p })
    return true
  })
  h('projects:reveal', (p: string) => {
    if (existsSync(p)) shell.showItemInFolder(p)
  })
  h('projects:open', (p: string) => existsSync(p) && shell.openPath(p))
  h('fs:search', (cwd: string, q: string) => searchFiles(cwd, q))
  // 输入框“添加文件”：系统文件选择框（mac 可同时选文件和文件夹）；可直接发给模型的图片顺带读出内容
  h('fs:pickAttachments', async () => {
    const props: ('openFile' | 'openDirectory' | 'multiSelections')[] = process.platform === 'darwin' ? ['openFile', 'openDirectory', 'multiSelections'] : ['openFile', 'multiSelections']
    const r = await dialog.showOpenDialog(win!, { title: '添加文件', buttonLabel: '添加', properties: props })
    if (r.canceled) return []
    return r.filePaths.slice(0, MAX_ATTACHMENTS).map((p) => {
      try {
        const st = statSync(p)
        const isDir = st.isDirectory()
        const mediaType = INLINE_IMAGE[p.split('.').pop()?.toLowerCase() ?? '']
        const image = !isDir && mediaType && st.size <= INLINE_IMAGE_MAX ? { mediaType, data: readFileSync(p).toString('base64') } : undefined
        return { path: p, name: basename(p) || p, size: isDir ? undefined : st.size, isDir, image }
      } catch {
        return { path: p, name: basename(p) || p }
      }
    })
  })
  // 没有本机路径的附件（从网页 / 聊天软件里复制的文件数据）：存到数据目录，再把路径交给 Claude
  h('fs:saveAttachment', (name: string, data: ArrayBuffer | Uint8Array) => {
    const safe = (String(name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/^\.+/, '').trim() || 'file').slice(0, 120)
    const d = new Date()
    const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
    const dir = join(app.getPath('userData'), 'attachments', day, Math.random().toString(36).slice(2, 8))
    mkdirSync(dir, { recursive: true })
    const p = join(dir, safe)
    writeFileSync(p, Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data))
    return p
  })

  // 文件预览 / 文件操作 / 分享
  h('files:stat', async (paths: string[]) => {
    // 文件夹改过名的旧路径：按新位置查，结果里仍用原路径（渲染端按原路径对应）
    const real = (paths ?? []).map(folders.resolveFile)
    const r: any[] = await files.statFiles(real)
    return r.map((x, i) => (x && typeof x === 'object' && real[i] !== paths[i] ? { ...x, path: paths[i] } : x))
  })
  h('files:preview', (p: string) => files.readPreview(folders.resolveFile(p)))
  h('files:htmlUrl', (p: string, root?: string) => files.htmlPreviewUrl(folders.resolveFile(p), root && folders.resolveFile(root)))
  h('files:thumb', (p: string, w?: number, hgt?: number) => files.thumbOf(folders.resolveFile(p), w, hgt))
  h('files:open', async (p: string, taskId?: string) => {
    p = folders.resolveFile(p)
    const err = await files.openWithDefault(p)
    oplog('user', 'file.open', { taskId, detail: p + (err ? ` · ${err}` : '') })
    return err
  })
  h('files:reveal', (p: string, taskId?: string) => {
    p = folders.resolveFile(p)
    files.reveal(p)
    oplog('user', 'file.reveal', { taskId, detail: p })
  })
  h('files:saveAs', async (paths: string[], taskId?: string) => {
    paths = paths.map(folders.resolveFile)
    const r = await files.saveAs(win, paths)
    if (r.ok) oplog('user', 'file.saveAs', { taskId, detail: `${paths.length > 1 ? `${paths.length} 个文件` : paths[0]} → ${r.dest}` })
    return r
  })
  h('files:zipSave', async (paths: string[], taskId?: string) => {
    paths = paths.map(folders.resolveFile)
    try {
      const zip = await files.zipFiles(paths)
      const r = await files.saveAs(win, [zip])
      if (r.ok) oplog('user', 'file.zip', { taskId, detail: `${paths.length} 个文件 → ${r.dest}` })
      return r
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) }
    }
  })
  h('files:copy', async (paths: string[], taskId?: string) => {
    paths = paths.map(folders.resolveFile)
    const r = await files.copyFilesToClipboard(paths)
    oplog('user', 'file.copy', { taskId, detail: `${paths.join(', ')} · ${r}` })
    return r
  })
  h('files:share', async (paths: string[], target: ShareTarget, taskId?: string) => {
    paths = paths.map(folders.resolveFile)
    const r = await files.share(win, paths, target)
    oplog('user', `file.share.${target}`, { taskId, detail: `${paths.join(', ')}${r.ok ? '' : ' · ' + (r.error || '失败')}` })
    return r
  })
  h('outputs:list', (taskId: string) => store.getOutputs(taskId))

  // 历史搜索
  h('search:query', (q: SearchQuery) => search(q))
  h('search:stats', () => searchStats())

  h('git:info', async (cwd: string) => {
    const env = await loadShellEnv()
    const r = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env, timeout: 4000 })
    if (r.code !== 0) return null
    const st = await run('git', ['status', '--porcelain'], { cwd, env, timeout: 4000 })
    return { branch: r.stdout.trim(), dirty: st.code === 0 ? st.stdout.split('\n').filter(Boolean).length : 0 }
  })

  // 站内信 / 操作记录
  h('notify:list', () => {
    // 还显示“待处理”、但请求已经不在了的审批（应用重启 / 会话中断留下的）先标为已取消，避免一直提醒
    engine.reconcileStale()
    return store.allNotifications()
  })
  h('notify:read', (id: string) => {
    store.patchNotification(id, { read: true })
    emit('notify:changed', null)
  })
  h('notify:readAll', () => {
    store.markAllRead()
    emit('notify:changed', null)
  })
  h('notify:clear', () => {
    store.clearNotifications()
    refreshBadge()
    emit('notify:changed', null)
  })
  h('oplog:list', (q: any) => readOpLog(q))
  h('oplog:export', async () => {
    const r = await dialog.showSaveDialog(win!, { title: '导出操作记录', defaultPath: `deskcode-oplog-${new Date().toISOString().slice(0, 10)}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (r.canceled || !r.filePath) return null
    writeFileSync(r.filePath, '\ufeff' + exportOpLogCsv(), 'utf8')
    oplog('user', 'oplog.export', { detail: r.filePath })
    return r.filePath
  })
  onOpLog((e) => emit('oplog:new', e))

  // 服务面板
  h('services:list', () => ({ services: services.listServices(), bg: services.listBgTasks() }))
  h('services:add', (p: ServiceInput & { project: string; origin?: 'user' | 'detected'; taskId?: string }) => services.addService({ ...p, origin: p.origin ?? 'user' }, 'user'))
  h('services:update', (id: string, p: Partial<ServiceInput>) => services.updateService(id, p, 'user'))
  h('services:remove', (id: string) => services.removeService(id))
  h('services:start', (id: string, taskId?: string) => services.startService(id, 'user', taskId))
  h('services:stop', (id: string, taskId?: string) => services.stopService(id, 'user', false, taskId))
  h('services:restart', (id: string, taskId?: string) => services.restartService(id, 'user', taskId))
  h('services:input', (id: string, text: string) => services.sendInput(id, text))
  h('services:interrupt', (id: string) => services.interruptService(id))
  h('services:logs', (id: string, runId?: string) => services.getLogs(id, runId))
  h('services:logText', (id: string, runId?: string, errorsOnly?: boolean) => services.logText(id, runId, !!errorsOnly))
  h('services:watch', (ids: string[]) => services.setWatched(Array.isArray(ids) ? ids : []))
  h('services:detect', (cwd: string) => detectServices(cwd))
  h('services:bgStop', (id: string) => services.stopBgTask(id))
  h('services:saveLog', async (id: string, runId?: string, errorsOnly?: boolean) => {
    const def = services.getService(id.startsWith('bg:') ? '' : id)
    const name = (def?.name ?? (id.startsWith('bg:') ? '后台命令' : 'service')).replace(/[\\/:*?"<>|\s]+/g, '-')
    const r = await dialog.showSaveDialog(win!, { title: '保存日志', defaultPath: `${name}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}${errorsOnly ? '-errors' : ''}.log`, filters: [{ name: '日志', extensions: ['log', 'txt'] }] })
    if (r.canceled || !r.filePath) return null
    writeFileSync(r.filePath, services.logText(id, runId, !!errorsOnly) + '\n', 'utf8')
    oplog('user', 'service.saveLog', { cwd: def?.cwd, detail: `${def?.name ?? id} → ${r.filePath}` })
    return r.filePath
  })
  h('services:openLogDir', (id: string) => {
    const d = services.logDirOf(id)
    void shell.openPath(d)
  })
  h('services:openUrl', (url: string, inApp?: boolean) => {
    if (!/^https?:\/\//.test(url)) return
    if (!inApp) return void shell.openExternal(url)
    const w = new BrowserWindow({ width: 1200, height: 820, title: url, backgroundColor: nativeTheme.shouldUseDarkColors ? '#161618' : '#ffffff', autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: 'classic-service-preview' } })
    w.webContents.setWindowOpenHandler(({ url: u }) => {
      if (/^https?:\/\//.test(u)) shell.openExternal(u)
      return { action: 'deny' }
    })
    void w.loadURL(url)
  })
}

// ---------- 统一退出协调：所有询问都在启动 updater 之前，许可只对本次请求有效 ----------
type ExitKind = 'quit' | 'update'
type ServiceQuitMode = 'stop' | 'keep'
let quitReady = false
let quitDone = false
let exitKind: ExitKind | null = null
let exitRequest: Promise<UpdateInstallResult> | null = null
let installStarted = false
let installError: string | undefined

function publicUpdateState(state: UpdateState = getUpdateState()): UpdateState {
  return { ...state, installPending: exitKind === 'update', error: installError ?? state.error }
}
const publishUpdateState = () => emit('update:state', publicUpdateState())

function showMainWindow() {
  if (!win || win.isDestroyed()) createWindow()
  if (win!.isMinimized()) win!.restore()
  win!.show()
  win!.focus()
}

async function confirmPending(list: ReturnType<typeof engine.pendingPermissions>): Promise<boolean> {
  showMainWindow()
  const lines = list.slice(0, 6).map((p) => {
    const t = engine.describePermission(p)
    return `· ${store.getTaskMeta(p.taskId)?.title || '任务'}：${t.title.replace(/^需要你确认：/, '')}${t.detail ? ' · ' + t.detail.slice(0, 60) : ''}`
  })
  const r = await dialog.showMessageBox(win!, {
    type: 'warning', buttons: ['回去处理', '仍然退出'], defaultId: 0, cancelId: 0, noLink: true,
    title: 'DeskCode', message: `还有 ${list.length} 项在等你确认`,
    detail: lines.join('\n') + (list.length > 6 ? `\n…等 ${list.length} 项` : '') + '\n\n现在退出会取消这些确认，Claude 不会执行它们。下次打开时，任务里会提示你，可以一键让 Claude 重新执行。'
  })
  if (r.response !== 1) {
    oplog('user', 'app.quit.cancel', { detail: `${list.length} 项在等你确认` })
    showMainWindow()
    emit('notify:open', { taskId: list[0].taskId, id: '' })
    return false
  }
  return true
}

async function confirmExit(kind: ExitKind): Promise<ServiceQuitMode | null> {
  const approved = new Set<string>()
  const approvePending = async () => {
    for (;;) {
      const waiting = engine.pendingPermissions().filter((p) => !approved.has(p.requestId))
      if (!waiting.length) return true
      if (!await confirmPending(waiting)) return false
      for (const p of waiting) approved.add(p.requestId)
    }
  }
  if (!await approvePending()) return null
  if (kind === 'update') {
    const running = (await engine.listTasks()).filter((t) => t.state === 'running' || t.state === 'waiting')
    if (running.length) {
      showMainWindow()
      const r = await dialog.showMessageBox(win!, {
        type: 'warning', buttons: ['稍后更新', '中断任务并更新'], defaultId: 0, cancelId: 0, noLink: true,
        title: 'DeskCode', message: `还有 ${running.length} 个任务正在运行`,
        detail: running.slice(0, 8).map((t) => `· ${t.title}`).join('\n') + '\n\n重启更新会中断这些任务。任务历史会保留，稍后可以继续。'
      })
      if (r.response !== 1) {
        oplog('user', 'app.quit.cancel', { detail: `${running.length} 个任务正在运行` })
        return null
      }
    }
  }
  let mode = store.getSettings().servicesOnQuit ?? 'ask'
  const live = services.liveServices()
  if (live.length && mode === 'ask') {
    showMainWindow()
    const r = await dialog.showMessageBox(win!, {
      type: 'question', buttons: ['停止服务并退出', '保持运行并退出', '取消'], defaultId: 0, cancelId: 2, noLink: true,
      title: 'DeskCode', message: `还有 ${live.length} 个服务在运行`,
      detail: live.slice(0, 8).map((s) => `· ${s.name}${s.run.pid ? `（PID ${s.run.pid}）` : ''}`).join('\n') + (live.length > 8 ? `\n…等 ${live.length} 个` : '') + '\n\n选择“保持运行”，退出 DeskCode 后服务会继续运行，下次打开时自动接管。',
      checkboxLabel: '记住我的选择（可在设置里修改）', checkboxChecked: false
    })
    if (r.response !== 0 && r.response !== 1) {
      oplog('user', 'app.quit.cancel', { detail: `${live.length} 个服务在运行` })
      showMainWindow()
      return null
    }
    mode = r.response === 0 ? 'stop' : 'keep'
    if (r.checkboxChecked) store.patchSettings({ servicesOnQuit: mode })
  }
  // 询问运行任务 / 服务期间可能新出现审批；不能被前一次许可永久放行。
  if (!await approvePending()) return null
  // 停止服务可能等待数秒，期间任务仍可发起审批；同样属于本次退出许可范围。
  if (mode === 'stop' && !(kind === 'update' && !app.isPackaged && process.env.DESKCODE_UPDATE_DRYRUN)) {
    await stopServicesForQuit()
    if (!await approvePending()) return null
  }
  return mode === 'stop' ? 'stop' : 'keep'
}

async function stopServicesForQuit() {
  if (!services.liveServices().length) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      services.stopAll(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('停止服务超时，请先在服务面板停止服务后重试。')), 12_000) })
    ])
    if (services.liveServices().length) throw new Error('部分服务仍在运行，请先在服务面板停止服务后重试。')
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function requestExit(kind: ExitKind): Promise<UpdateInstallResult> {
  if (exitRequest) {
    if (exitKind === kind) return exitRequest // 主进程单飞：包括重复 IPC 和重挂载的 UI
    return Promise.resolve({ ok: false, error: '应用正在处理退出请求，请稍后重试。' })
  }
  if (installStarted && kind === 'update') return Promise.resolve({ ok: true })
  if (quitReady || quitDone) return Promise.resolve({ ok: false, error: '应用正在退出。' })
  if (kind === 'update') {
    const state = getUpdateState()
    if (state.status !== 'ready') return Promise.resolve({ ok: false, error: '新版本还没有准备好。' })
    if (!state.canAutoInstall) return Promise.resolve({ ok: false, error: state.manualReason || '当前环境不支持应用内更新。' })
    installError = undefined
  }
  exitKind = kind
  // 延迟进入异步主体，确保任何询问 / 推送之前就已经设置单飞锁。
  exitRequest = Promise.resolve().then(async (): Promise<UpdateInstallResult> => {
    try {
      const mode = await confirmExit(kind)
      if (!mode) return { ok: false, canceled: true }
      // dry-run 仍走完整询问与 helper 流程，但不停止 / 脱离用户服务或退出应用。
      const dryRun = kind === 'update' && !app.isPackaged && !!process.env.DESKCODE_UPDATE_DRYRUN
      if (kind === 'update') {
        const result = await installUpdate()
        if (!result.ok) throw new Error(result.error || '更新程序启动失败。')
        installStarted = true
        if (dryRun) return result
      }
      // helper 启动后不能再出现可取消的询问；后续收尾即使个别失败也必须退出。
      quitReady = true
      if (mode === 'keep') {
        try { services.detachAll() } catch (e) { console.error('[quit] 保持服务运行的记录失败', e) }
      }
      app.quit()
      return { ok: true }
    } catch (e: any) {
      const error = String(e?.message || e)
      oplog('system', kind === 'update' ? 'update.install.fail' : 'app.quit.fail', { detail: error })
      showMainWindow()
      if (kind === 'update') installError = error
      else void dialog.showMessageBox(win!, { type: 'error', title: '无法退出 DeskCode', message: error }).catch(() => undefined)
      return { ok: false, error }
    } finally {
      exitRequest = null
      exitKind = null
      if (kind === 'update') publishUpdateState()
    }
  })
  if (kind === 'update') publishUpdateState()
  return exitRequest
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })

  app.whenReady().then(async () => {
    // 数据代理在此入口先完成备份 / 迁移；抛错时绝不能继续写入模块或显示主窗口。
    store.initStore()
    nativeTheme.themeSource = store.getSettings().theme
    files.installFileProtocol()
    engine.setEmitter(emit)
    initModels(emit)
    initNotify(() => win, emit)
    // 上次退出 / 崩溃时还在等你确认的事项，现在已经没有对应的请求了：标为已取消，并在任务里提醒
    engine.reconcileStale()
    services.initServices(emit)
    initUpdater({ emit: (ch, payload) => emit(ch, ch === 'update:state' ? publicUpdateState(payload) : payload), getWin: () => win })
    initSearch(emit)
    // 项目文件夹在访达 / 资源管理器里被改名：通知界面刷新左侧列表
    folders.onFolderMoved((m, how) => {
      emit('projects:moved', { from: m.from, to: m.to, name: projects.displayName(m.to), manual: how === 'manual' })
      emit('tasks:changed', null)
    })
    // 项目文件夹不见了（或又回来了）：刷新侧栏提示，不用等窗口重新获得焦点
    folders.onMissingChanged(() => emit('projects:changed', null))
    // 窗口在前台时每 5 秒、在后台时每 30 秒看一眼项目文件夹还在不在（只 stat，开销很小）
    let lastSync = 0
    setInterval(() => {
      const fg = !!win && !win.isDestroyed() && win.isFocused()
      if (Date.now() - lastSync < (fg ? 4_500 : 29_500)) return
      lastSync = Date.now()
      folders.syncFolders()
    }, 5_000).unref?.()
    registerIpc()
    buildMenu()
    createWindow()
    oplog('system', 'app.start', { detail: `v${app.getVersion()} ${process.platform}/${process.arch}` })
    refreshBadge()
    // 预热：提前读取登录 shell 环境并定位 claude
    void loadShellEnv().then(() => findClaude())
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else win?.show()
    })
  }).catch((error: unknown) => {
    // 迁移错误已由数据模块脱敏；其它启动异常不展示可能含凭据的原始内容。
    const detail = error instanceof Error && error.name === 'StableMigrationError'
      ? error.message
      : '启动安全检查失败。未继续打开工作台；请保留原数据与备份后重试。'
    try {
      dialog.showErrorBox('DeskCode 无法安全启动', detail)
    } finally {
      // app.exit 不走 before-quit，避免失败启动触发 store / services / oplog 收尾写入。
      app.exit(1)
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', (e) => {
    if (!quitReady) {
      e.preventDefault()
      // 菜单退出 / 窗口关闭不能抢跑或覆盖正在进行的更新询问。
      if (!exitRequest) void requestExit('quit')
      return
    }
    // 关窗口后 window-all-closed 还会再触发一次 app.quit()，收尾只做一次
    if (quitDone) return
    quitDone = true
    for (const cleanup of [() => oplog('system', 'app.quit'), () => shutdownUpdater(), () => engine.shutdownAll(), () => services.flushServices(), () => store.flushStore()]) {
      try { cleanup() } catch (error) { console.error('[quit] 收尾失败', error) }
    }
  })
}
