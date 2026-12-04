import { app, BrowserWindow, Menu, nativeTheme, type MenuItemConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Workbench, isWorkbenchQuitApproved, requestWorkbenchQuit, setWorkbenchExtrasExit, shutdownWorkbench } from './workbench'
import { attachExtras, confirmExtrasExit, resumeExtras, shutdownExtras, type ExtrasOptions } from './workbenchExtras'
import { oplog } from './oplog'

// The side-by-side preview has its own profile, single-instance lock and platform identity.
// --user-data-dir is handled natively by Electron; the pre-existing test override is retained.
if (process.env.DESKCODE_USERDATA) app.setPath('userData', process.env.DESKCODE_USERDATA)
else if (!app.commandLine.hasSwitch('user-data-dir')) app.setPath('userData', join(app.getPath('appData'), 'DeskCodePreview'))
app.setName('DeskCodePreview')
if (process.platform === 'win32') app.setAppUserModelId('com.deskcode.preview')
// Local-file-only mode also makes Extras use the same trusted file sender policy in dev.
delete process.env.ELECTRON_RENDERER_URL

let win: BrowserWindow | null = null
const rendererFile = join(__dirname, '../renderer/index.html')
const rendererUrl = pathToFileURL(rendererFile).href

function createWindow(): void {
  const isMac = process.platform === 'darwin'
  const icon = join(__dirname, '../../resources/icon.png')
  if (isMac && existsSync(icon)) {
    try { app.dock?.setIcon(icon) } catch { /* packaged app already has an icon */ }
  }
  const window = new BrowserWindow({
    width: 1360, height: 880, minWidth: 980, minHeight: 620, show: false,
    title: 'DeskCode · 对话预览版', backgroundColor: nativeTheme.shouldUseDarkColors ? '#161618' : '#ffffff',
    ...(existsSync(icon) && !isMac ? { icon } : {}),
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 18 } } : { titleBarStyle: 'hidden' as const, titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#e6e6e6' : '#333333', height: 44 } }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'), contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, spellcheck: false, plugins: false
    }
  })
  win = window
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (url.split('#')[0] !== rendererUrl) event.preventDefault()
  })
  window.webContents.on('will-frame-navigate', (event) => {
    // File/service previews are owned by Extras in separate, sandboxed windows, never this bridge.
    if (!event.isMainFrame || event.url.split('#')[0] !== rendererUrl) event.preventDefault()
  })
  window.webContents.on('will-redirect', (event) => event.preventDefault())
  window.webContents.on('will-attach-webview', (event) => event.preventDefault())
  window.webContents.on('will-prevent-unload', (event) => event.preventDefault())
  const browserSession = window.webContents.session
  let lastNativeGesture = 0
  window.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown') lastNativeGesture = Date.now()
  })
  window.webContents.on('before-mouse-event', (_event, input) => {
    if (input.type === 'mouseDown' || input.type === 'mouseUp') lastNativeGesture = Date.now()
  })
  const clipboardGesture = (contents: typeof window.webContents | null, isMainFrame: boolean, requestingUrl?: string) =>
    contents === window.webContents && isMainFrame && requestingUrl?.split('#')[0] === rendererUrl && window.isFocused() && Date.now() - lastNativeGesture < 1500
  browserSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission !== 'clipboard-read' || !clipboardGesture(contents, details.isMainFrame, details.requestingUrl)) return callback(false)
    // Never synthesize activation, and never expose a general clipboard or permission IPC.
    void contents.executeJavaScript('navigator.userActivation.isActive').then((active) => callback(active === true && clipboardGesture(contents, details.isMainFrame, details.requestingUrl)), () => callback(false))
  })
  browserSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    permission === 'clipboard-read' && clipboardGesture(contents, details.isMainFrame, details.requestingUrl))
  // HTTP(S) pages can never inherit this preload. HMR URLs are intentionally NOT loaded.
  // Build the renderer before running this entry in development.
  browserSession.webRequest.onBeforeRequest((details, callback) => {
    if (details.webContentsId !== window.webContents.id) return callback({})
    const protocol = new URL(details.url).protocol
    callback({ cancel: !['file:', 'data:', 'blob:', 'devtools:'].includes(protocol) })
  })
  browserSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.webContentsId !== window.webContents.id) return callback({})
    callback({ responseHeaders: { ...details.responseHeaders,
      'Content-Security-Policy': ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"]
    } })
  })
  window.on('close', (event) => {
    if (!isWorkbenchQuitApproved()) {
      event.preventDefault()
      void requestWorkbenchQuit()
    }
  })
  window.on('closed', () => { if (win === window) win = null })
  window.once('ready-to-show', () => window.show())
  const workbench = new Workbench(window, rendererUrl, (action, detail) => oplog('user', action, { detail }))
  setWorkbenchExtrasExit({ confirm: confirmExtrasExit, resume: resumeExtras, shutdown: shutdownExtras })
  const extrasOptions: ExtrasOptions = {
    getDirectories: () => workbench.getDirectories(),
    artifacts: workbench.artifacts,
    getTaskDirectory: (id) => workbench.store.taskDirectory(id),
    // Update installation preparation must be passed INTO this coordinator.
    requestUpdateQuit: requestWorkbenchQuit
  }
  attachExtras(window, extrasOptions)
  void window.loadFile(rendererFile)
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ label: 'DeskCode', submenu: [
      { role: 'about', label: '关于 DeskCode' }, { type: 'separator' },
      { role: 'hide', label: '隐藏 DeskCode' }, { role: 'hideOthers', label: '隐藏其他' },
      { type: 'separator' }, { role: 'quit', label: '退出 DeskCode' }
    ] } as MenuItemConstructorOptions] : []),
    { label: '文件', submenu: [{ role: 'quit', label: '退出 DeskCode' }] },
    { label: '编辑', submenu: [{ role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' }, { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }] },
    { label: '视图', submenu: [{ role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'togglefullscreen', label: '全屏' }] },
    { role: 'windowMenu', label: '窗口' }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  app.whenReady().then(() => {
    buildMenu()
    createWindow()
    app.on('activate', () => {
      if (!win || win.isDestroyed()) createWindow()
      else win.show()
    })
  })
  app.on('before-quit', (event) => {
    if (!isWorkbenchQuitApproved()) { event.preventDefault(); void requestWorkbenchQuit(); return }
    shutdownWorkbench()
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('will-quit', () => shutdownWorkbench())
}
