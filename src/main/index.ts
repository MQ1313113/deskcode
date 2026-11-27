import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron'
import { join, basename } from 'node:path'
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import * as store from './store'
import { oplog, onOpLog, readOpLog, exportOpLogCsv } from './oplog'
import * as engine from './engine'
import { initNotify, refreshBadge, setActiveTask } from './notify'
import { cancelDownload, checkForUpdate, downloadUpdate, getUpdateState, initUpdater, installUpdate, openReleasePage, resolveUpdateNotifs, skipVersion } from './updater'
import { cancelLogin, checkEnv, installClaude, installGit, openInTerminal, startLogin } from './env'
import { findClaude, invalidateClaudeCache, invalidateShellEnv, loadShellEnv, run } from './claude'
import type { EnvLogLine, FileHit, ImageAttachment, PermissionDecision, PermissionMode, ProjectInfo, Settings } from '@shared/types'

if (process.env.DESKCODE_USERDATA) app.setPath('userData', process.env.DESKCODE_USERDATA)
app.setName('DeskCode')

let win: BrowserWindow | null = null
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
      sandbox: false,
      spellcheck: false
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
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(join(__dirname, '../renderer/index.html'))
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
  const h = (ch: string, fn: (...a: any[]) => any) => ipcMain.handle(ch, async (_e, ...args) => fn(...args))
  const envLog = (l: EnvLogLine) => emit('env:log', l)

  h('app:info', () => ({ version: app.getVersion(), platform: process.platform, arch: process.arch, userData: app.getPath('userData'), home: homedir() }))
  h('app:openExternal', (url: string) => /^https?:\/\//.test(url) && shell.openExternal(url))
  // 版本校验与更新
  h('update:state', () => getUpdateState())
  h('update:check', () => checkForUpdate({ manual: true }))
  h('update:download', () => downloadUpdate({ manual: true }))
  h('update:cancel', () => cancelDownload())
  h('update:install', () => installUpdate())
  h('update:skip', () => skipVersion())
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
    oplog('user', 'settings.change', { detail: Object.keys(p).filter((k) => k !== 'apiKeyPlain' && k !== 'updateTokenPlain').join(',') + (apiKeyPlain !== undefined ? ',apiKey' : '') + (updateTokenPlain !== undefined ? ',updateToken' : '') })
    return maskSecrets(next)
  })

  // 任务
  h('tasks:list', () => engine.listTasks())
  h('tasks:create', async (p: { cwd: string; text: string; images: ImageAttachment[]; permissionMode: PermissionMode; model: string }) => {
    try {
      return { ok: true, task: await engine.createTask(p) }
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) }
    }
  })
  h('tasks:send', async (id: string, text: string, images: ImageAttachment[]) => {
    try {
      await engine.sendMessage(id, text, images)
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? e) }
    }
  })
  h('tasks:interrupt', (id: string) => engine.interrupt(id))
  h('tasks:history', (id: string) => engine.loadHistory(id))
  h('tasks:setMode', (id: string, m: PermissionMode) => engine.setPermissionMode(id, m))
  h('tasks:setModel', (id: string, m: string) => engine.setModel(id, m))
  h('tasks:rename', (id: string, t: string) => engine.renameTask(id, t))
  h('tasks:patch', (id: string, p: any) => {
    engine.patchTask(id, p)
    emit('tasks:changed', null)
  })
  h('tasks:delete', async (id: string) => {
    await engine.deleteTask(id)
    emit('tasks:changed', null)
  })
  h('tasks:pending', () => engine.pendingPermissions())
  h('tasks:commands', () => engine.getKnownCommands())
  h('perm:respond', (requestId: string, d: PermissionDecision) => engine.respondPermission(requestId, d))
  h('ui:activeTask', (id: string | null) => {
    setActiveTask(id)
    if (id) {
      store.upsertTaskMeta(id, { unread: false })
    }
  })

  // 项目
  h('projects:recent', async (): Promise<ProjectInfo[]> => {
    const map = new Map<string, number>()
    for (const p of store.recentProjects()) map.set(p.path, p.lastUsed)
    for (const p of await engine.knownProjectDirs()) map.set(p.path, Math.max(map.get(p.path) ?? 0, p.lastUsed))
    return [...map.entries()]
      .filter(([path]) => existsSync(path))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([path, lastUsed]) => ({ path, name: basename(path) || path, lastUsed, trusted: engine.isTrusted(path) }))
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
  h('git:info', async (cwd: string) => {
    const env = await loadShellEnv()
    const r = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, env, timeout: 4000 })
    if (r.code !== 0) return null
    const st = await run('git', ['status', '--porcelain'], { cwd, env, timeout: 4000 })
    return { branch: r.stdout.trim(), dirty: st.code === 0 ? st.stdout.split('\n').filter(Boolean).length : 0 }
  })

  // 站内信 / 操作记录
  h('notify:list', () => store.allNotifications())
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
    store.initStore()
    nativeTheme.themeSource = store.getSettings().theme
    engine.setEmitter(emit)
    initNotify(() => win, emit)
    initUpdater({ emit, getWin: () => win })
    registerIpc()
    createWindow()
    oplog('system', 'app.start', { detail: `v${app.getVersion()} ${process.platform}/${process.arch}` })
    refreshBadge()
    // 预热：提前读取登录 shell 环境并定位 claude
    void loadShellEnv().then(() => findClaude())
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else win?.show()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    oplog('system', 'app.quit')
    engine.shutdownAll()
    store.flushStore()
  })
}
