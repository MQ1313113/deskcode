import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { closeSync, constants, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import type { ExtraDirectories, ExtraServiceInput, UpdateInstallResult, UpdateState } from '@shared/extras'
import * as services from './services'
import * as files from './files'
import * as updater from './updater'
import type { ArtifactTracker } from './artifactTracker'

export interface ExtrasOptions {
  getDirectories?: () => ExtraDirectories
  artifacts?: ArtifactTracker
  /** Authoritative WorkbenchStore.taskDirectory: checks existence, project ownership and symlinks. */
  getTaskDirectory?: (id: string) => string
  /** 核心任务的退出许可 / 停止；此回调不可 app.quit，必须在启动更新助手前完成。 */
  requestUpdateQuit?: (prepare: () => Promise<boolean>) => Promise<boolean>
}
const PREFIX = 'workbench:extras:'
let mainWindow: BrowserWindow | null = null
let options: ExtrasOptions = {}
let registered = false
let installRequest: Promise<UpdateInstallResult> | null = null
let exitRequest: Promise<boolean> | null = null
let exitConfirmed = false
const directoryGrants = new Map<string, { owner: number; path: string; expires: number }>()

function currentWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('主窗口不可用')
  return mainWindow
}
/** 必须来自当前主窗的顶层可信应用页面；嵌入 PDF / 预览 iframe / 旧窗口不可调用。 */
export function validateExtrasSender(event: IpcMainInvokeEvent) {
  const win = currentWindow()
  if (event.sender !== win.webContents || !event.senderFrame || event.senderFrame !== win.webContents.mainFrame) throw new Error('拒绝非主窗口请求')
  const url = new URL(event.senderFrame.url)
  // 主入口始终 loadFile（包括源码运行）；不继承 electron-vite 的 HMR URL 信任。
  if (url.protocol !== 'file:' || realpathSync(fileURLToPath(url)) !== realpathSync(join(__dirname, '../renderer/index.html'))) throw new Error('拒绝非工作台页面请求')
}
function directories(): ExtraDirectories {
  const dirs = options.getDirectories?.() || { projectPath: null, cwd: null }
  const safe = (value: string | null) => { try { return value ? services.canonicalDirectory(value) : null } catch { return null } }
  return { projectPath: safe(dirs.projectPath), cwd: safe(dirs.cwd) }
}
function inside(path: string, root: string) { const tail = relative(root, path); return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('../') && !tail.startsWith('..\\') }
function allowedDirectory(path: string, directoryToken?: string): boolean {
  const dirs = directories()
  if ([dirs.projectPath, dirs.cwd].some((root) => root && inside(path, root))) return true
  const win = currentWindow()
  if (directoryToken) { const grant = directoryGrants.get(directoryToken); return !!grant && grant.owner === win.webContents.id && grant.expires > Date.now() && path === grant.path }
  return [...directoryGrants.values()].some((grant) => grant.owner === win.webContents.id && grant.expires > Date.now() && path === grant.path)
}
function authorizedService(id: string) {
  const service = services.getService(id)
  const actual = services.canonicalDirectory(service.cwd)
  if (actual !== service.cwd || !allowedDirectory(actual)) throw new Error('服务目录不在当前主进程认可目录中；请切换项目或主动选择该服务目录')
  return service
}
function publishUpdate(state = updater.getUpdateState()) { mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send(PREFIX + 'updateState', { ...state, installPending: !!installRequest }) }
function handle(name: string, fn: (...args: any[]) => unknown) {
  ipcMain.handle(PREFIX + name, async (event, ...args) => { validateExtrasSender(event); return fn(...args) })
}
function artifactTask(id: unknown) {
  if (typeof id !== 'string' || !options.artifacts || !options.getTaskDirectory) throw new Error('产物功能未接入安全任务目录校验')
  return { tracker: options.artifacts, cwd: options.getTaskDirectory(id) }
}

/** 可在窗口重建时重复调用；只更新当前主窗和 callback，不重复注册 IPC。 */
export function attachExtras(win: BrowserWindow, opts: ExtrasOptions = {}) {
  mainWindow = win; options = opts
  const ownerId = win.webContents.id
  win.once('closed', () => { files.clearPreviewGrants(ownerId); for (const [token, grant] of directoryGrants) if (grant.owner === ownerId) directoryGrants.delete(token); if (mainWindow === win) mainWindow = null })
  if (registered) return
  registered = true
  services.initServices()
  updater.initUpdater({ emit: (channel, state) => { if (channel === 'update:state') publishUpdate(state as UpdateState) }, getWin: () => mainWindow })
  handle('directories', directories)
  handle('chooseServiceDirectory', async () => {
    const win = currentWindow()
    const result = await dialog.showOpenDialog(win, { title: '选择手动服务运行目录', buttonLabel: '选择此目录', properties: ['openDirectory'], ...(directories().cwd ? { defaultPath: directories().cwd! } : {}) })
    if (result.canceled || !result.filePaths[0] || win !== mainWindow || win.isDestroyed()) return null
    const path = services.canonicalDirectory(result.filePaths[0])
    const token = randomUUID()
    for (const [key, grant] of directoryGrants) if (grant.expires < Date.now()) directoryGrants.delete(key)
    if (directoryGrants.size > 100) directoryGrants.delete(directoryGrants.keys().next().value!)
    directoryGrants.set(token, { owner: win.webContents.id, path, expires: Date.now() + 60 * 60 * 1000 })
    return { token, path }
  })
  handle('services', () => services.listServices().filter((service) => { try { return allowedDirectory(services.canonicalDirectory(service.cwd)) } catch { return false } }))
  handle('addService', (input: ExtraServiceInput, directoryToken?: string) => {
    if (!input || typeof input !== 'object') throw new Error('服务参数无效')
    const path = services.canonicalDirectory(input.cwd)
    if (!allowedDirectory(path, directoryToken)) throw new Error('拒绝未授权运行目录；请主动选择目录')
    return services.addService({ name: input.name, command: input.command, cwd: path, projectPath: directories().projectPath })
  })
  handle('startService', async (id: string) => {
    if (exitConfirmed || exitRequest || installRequest) return { ok: false, error: '正在退出或更新，不能启动新服务' }
    const service = authorizedService(id)
    if (['running', 'starting', 'stopping'].includes(service.status)) return { ok: true }
    const win = currentWindow()
    const result = await dialog.showMessageBox(win, { type: 'warning', title: '手动启动本机服务', message: `启动「${service.name}」？`, detail: `工作目录：${service.cwd}\n\n命令：\n${service.command}\n\n该命令可读写你的文件并访问网络；这不是安全沙箱。只运行你理解的命令。不注入旧模型或密钥设置。`, buttons: ['取消', '启动服务'], defaultId: 0, cancelId: 0, noLink: true })
    if (result.response !== 1 || win !== mainWindow || win.isDestroyed()) return { ok: false, canceled: true }
    authorizedService(id) // 询问期间目录切换或授权过期时必须再次校验。
    if (exitConfirmed || exitRequest || installRequest) return { ok: false, error: '退出流程已开始' }
    services.startService(id)
    return { ok: true }
  })
  handle('stopService', async (id: string) => { authorizedService(id); await services.stopService(id); return { ok: true } })
  handle('removeService', async (id: string) => { authorizedService(id); await services.removeService(id); return { ok: true } })
  handle('serviceLogs', (id: string) => { authorizedService(id); return services.serviceLogs(id) })
  handle('saveServiceLog', async (id: string) => {
    const service = authorizedService(id)
    const win = currentWindow()
    const result = await dialog.showSaveDialog(win, { title: '保存当前服务日志（本机）', defaultPath: `${service.name.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80)}.log`, filters: [{ name: '日志', extensions: ['log', 'txt'] }] })
    if (result.canceled || !result.filePath || win !== mainWindow || win.isDestroyed()) return { ok: false, canceled: true }
    authorizedService(id)
    try { const st = lstatSync(result.filePath); if (!st.isFile() || st.isSymbolicLink()) throw new Error('不能写入链接或特殊文件') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const fd = openSync(result.filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0), 0o600)
    try { writeFileSync(fd, services.serviceLogs(id) + '\n', 'utf8') } finally { closeSync(fd) }
    return { ok: true }
  })
  handle('artifacts', async (id: string) => {
    const win = currentWindow()
    const { tracker, cwd } = artifactTask(id)
    const result = await tracker.list(id, cwd)
    if (win !== mainWindow || win.isDestroyed() || artifactTask(id).cwd !== cwd) throw new Error('窗口或任务目录已变化')
    return result
  })
  handle('previewArtifact', async (id: string, path: string) => {
    const win = currentWindow()
    const { tracker, cwd } = artifactTask(id)
    const identity = await tracker.authorize(id, cwd, path)
    if (win !== mainWindow || win.isDestroyed() || artifactTask(id).cwd !== cwd) throw new Error('窗口或任务目录已变化')
    return files.previewArtifactFile(identity, win, () => {
      if (win !== mainWindow || win.isDestroyed() || artifactTask(id).cwd !== cwd) throw new Error('产物所属任务或窗口已失效')
    })
  })
  handle('pickFile', () => files.pickPreviewFile(currentWindow(), directories().cwd || directories().projectPath || undefined))
  handle('refreshFile', (token: string) => files.previewFile(token, currentWindow()))
  handle('saveFileAs', (token: string) => files.savePreviewFileAs(token, currentWindow()))
  handle('releaseFile', (token: string) => files.releasePreviewFile(token, currentWindow()))
  handle('openPdf', (token: string) => files.openSelectedPdf(token, currentWindow()))
  handle('updateState', () => ({ ...updater.getUpdateState(), installPending: !!installRequest }))
  handle('checkUpdate', () => installRequest ? updater.getUpdateState() : updater.checkForUpdate({ manual: true }))
  handle('downloadUpdate', () => installRequest ? updater.getUpdateState() : updater.downloadUpdate({ manual: true }))
  handle('cancelUpdate', () => updater.cancelDownload())
  handle('installUpdate', requestUpdateInstall)
  handle('openReleasePage', () => updater.openReleasePage())
}

/** 主入口在最终 app.quit 前调用。始终询问，不继承旧“保持运行”配置。 */
export function confirmExtrasExit(): Promise<boolean> {
  if (exitConfirmed) return Promise.resolve(true)
  if (exitRequest) return exitRequest
  services.lockServiceStarts(true)
  exitRequest = Promise.resolve().then(async () => {
    const running = services.liveServices()
    if (running.length) {
      const result = await dialog.showMessageBox(currentWindow(), { type: 'warning', title: '退出前停止手动服务', message: `还有 ${running.length} 个服务正在运行`, detail: running.map((service) => `· ${service.name}`).join('\n') + '\n\n退出或重启更新将停止这些服务。下次不会自动重启。', buttons: ['取消退出', '停止服务并继续'], defaultId: 0, cancelId: 0, noLink: true })
      if (result.response !== 1) return false
      await services.stopAll()
      if (services.liveServices().length) throw new Error('服务未完全停止，不能安全退出')
    }
    exitConfirmed = true
    return true
  }).catch(async (error: Error) => {
    if (mainWindow && !mainWindow.isDestroyed()) await dialog.showMessageBox(mainWindow, { type: 'error', title: '无法安全退出', message: error.message, buttons: ['返回工作台'] })
    return false
  }).finally(() => { exitRequest = null; if (!exitConfirmed) services.lockServiceStarts(false) })
  return exitRequest
}
export function resumeExtras() { exitConfirmed = false; services.lockServiceStarts(false) }
function requestUpdateInstall(): Promise<UpdateInstallResult> {
  if (installRequest) return installRequest
  const state = updater.getUpdateState()
  if (state.status !== 'ready' || !state.canAutoInstall) return Promise.resolve({ ok: false, error: state.manualReason || '更新尚未准备好' })
  installRequest = Promise.resolve().then(async () => {
    const answer = await dialog.showMessageBox(currentWindow(), { type: 'warning', title: '重启并更新', message: `重启并更新到 v${state.info?.version}？`, detail: '正在运行的任务与服务需要先安全停止。更新失败会保留安装日志和恢复备份。', buttons: ['稍后更新', '继续更新'], defaultId: 0, cancelId: 0, noLink: true })
    if (answer.response !== 1) return { ok: false, canceled: true }
    // 未提供核心退出协调时，不能越过任务确认抢先启动助手。
    if (!options.requestUpdateQuit) return { ok: false, error: '主进程尚未接入安全退出协调；请到发布页手动更新' }
    let prepared: UpdateInstallResult | null = null
    const approved = await options.requestUpdateQuit(async () => {
      if (!await confirmExtrasExit()) return false
      prepared = await updater.installUpdate()
      if (!prepared.ok) { resumeExtras(); return false }
      if (!app.isPackaged && process.env.DESKCODE_UPDATE_DRYRUN) { resumeExtras(); return false }
      return true // 所有询问均完成，由核心 coordinator 停终端并最终退出。
    })
    if (!approved) resumeExtras()
    return approved ? { ok: true } : prepared || { ok: false, canceled: true }
  }).catch((error: Error) => { resumeExtras(); return { ok: false, error: error.message } }).finally(() => { installRequest = null; publishUpdate() })
  publishUpdate()
  return installRequest
}
export function shutdownExtras() { files.clearPreviewGrants(); directoryGrants.clear(); updater.shutdownUpdater() }
