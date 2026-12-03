// 主动选择或经任务产物白名单授权的单个文件可预览。不接受 renderer 任意本地路径。
import { dialog, nativeImage, shell, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { extOf, kindOf, mimeOf } from '@shared/files'
import type { ExtraFile, ExtraPreviewData, ExtraResult } from '@shared/extras'
import { readPreview } from './richPreview'
import { extrasDataDir, oplog } from './oplog'
import { validateZip } from './safeZip'
import type { ArtifactIdentity } from './artifactTracker'

interface FileGrant { path: string; device: number; inode: number; owner: number; expires: number; artifact?: ArtifactIdentity; validate?: () => void }
const grants = new Map<string, FileGrant>()
const externalPdfSnapshots = new Set<string>()
const TTL = 30 * 60 * 1000
const MEDIA_MAX = 32 * 1024 * 1024
const OFFICE_MAX = 40 * 1024 * 1024
const TEXT_MAX = 1024 * 1024
const RASTER = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'apng'])
function getGrant(token: unknown, win: BrowserWindow): FileGrant {
  if (typeof token !== 'string') throw new Error('文件令牌无效')
  const grant = grants.get(token)
  if (!grant || win.isDestroyed() || grant.owner !== win.webContents.id || grant.expires < Date.now()) { if (grant) grants.delete(token); throw new Error('文件授权已失效，请重新主动选择文件') }
  try { grant.validate?.() } catch (error) { grants.delete(token); throw error }
  return grant
}
function checkArtifactRoot(grant: FileGrant) {
  grant.validate?.()
  if (!grant.artifact) return
  const { root, rootDevice, rootInode } = grant.artifact
  const info = lstatSync(root)
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(root) !== root || info.dev !== rootDevice || info.ino !== rootInode) throw new Error('产物任务目录已被替换')
}
function createGrant(grant: FileGrant): string {
  for (const [key, value] of grants) if (value.expires < Date.now()) grants.delete(key)
  if (grants.size >= 12) grants.delete(grants.keys().next().value!)
  const token = randomUUID()
  grants.set(token, grant)
  return token
}
function snapshot(grant: FileGrant, limit: number): { buffer: Buffer; size: number } {
  // 打开后 fstat 校验文件身份；拒绝替换文件和符号链接变化，避免 TOCTOU 任意文件读取。
  checkArtifactRoot(grant)
  if (realpathSync(grant.path) !== grant.path) throw new Error('文件路径已变化，请重新选择')
  const fd = openSync(grant.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.dev !== grant.device || info.ino !== grant.inode || (grant.artifact && info.nlink > 1) || realpathSync(grant.path) !== grant.path) throw new Error('文件已被替换，请重新选择')
    const length = Math.min(info.size, limit)
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) { const count = readSync(fd, buffer, read, length - read, read); if (count === 0) break; read += count }
    checkArtifactRoot(grant)
    if (realpathSync(grant.path) !== grant.path) throw new Error('文件路径已变化，请重新选择')
    return { buffer: buffer.subarray(0, read), size: info.size }
  } finally { closeSync(fd) }
}
/** Main-process only: identity comes from ArtifactTracker.authorize(), never directly from IPC. */
export async function previewArtifactFile(identity: ArtifactIdentity, win: BrowserWindow, validate: () => void): Promise<ExtraFile> {
  validate()
  const info = lstatSync(identity.path)
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1 || info.dev !== identity.device || info.ino !== identity.inode || realpathSync(identity.path) !== identity.path) throw new Error('产物已变化或不是普通独立文件')
  const grant: FileGrant = { path: identity.path, device: identity.device, inode: identity.inode, owner: win.webContents.id, expires: Date.now() + TTL, artifact: identity, validate }
  checkArtifactRoot(grant)
  const token = createGrant(grant)
  try { return await previewFile(token, win) } catch (error) { grants.delete(token); throw error }
}
export async function pickPreviewFile(win: BrowserWindow, defaultPath?: string): Promise<ExtraFile | null> {
  const selection = await dialog.showOpenDialog(win, { title: '主动选择文件以在工作台预览（不会发送给任何模型）', buttonLabel: '安全预览', properties: ['openFile'], ...(defaultPath ? { defaultPath } : {}) })
  if (selection.canceled || !selection.filePaths[0] || win.isDestroyed()) return null
  const path = realpathSync(selection.filePaths[0])
  const info = statSync(path)
  if (!info.isFile()) throw new Error('只能选择普通文件')
  if (/(^|[\\/])(\.env(?:\.|$)|\.ssh|\.aws|\.gnupg|credentials|id_(?:rsa|ed25519)|[^\\/]+\.(?:pem|key|p12|pfx)$)/i.test(path)) {
    const answer = await dialog.showMessageBox(win, { type: 'warning', title: '敏感文件确认', message: '这个文件可能包含凭证或私人内容', detail: '仅在本机预览，不会发送给模型或读取相邻文件。请确认这是你要主动查看的文件。', buttons: ['取消', '仍然预览'], defaultId: 0, cancelId: 0, noLink: true })
    if (answer.response !== 1 || win.isDestroyed()) return null
  }
  const token = createGrant({ path, device: info.dev, inode: info.ino, owner: win.webContents.id, expires: Date.now() + TTL })
  oplog('user', 'file.preview.selected')
  return previewFile(token, win)
}
export async function previewFile(token: string, win: BrowserWindow): Promise<ExtraFile> {
  const grant = getGrant(token, win)
  const kind = kindOf(grant.path)
  const extension = extOf(grant.path)
  const isMedia = RASTER.has(extension) || kind === 'pdf' || kind === 'audio' || kind === 'video'
  const isOffice = ['word', 'excel', 'ppt', 'csv'].includes(kind)
  const limit = isMedia ? MEDIA_MAX : isOffice ? OFFICE_MAX : TEXT_MAX
  const { buffer, size } = snapshot(grant, limit)
  let preview: ExtraPreviewData
  if ((isMedia || isOffice) && size > limit) preview = { type: 'error', error: `文件超过安全预览上限（${Math.round(limit / 1048576)} MB），未解析其内容` }
  else if (kind === 'audio' || kind === 'video') preview = { type: 'error', error: '当前安全预览仅支持图片、文本、表格、Office 文本及 PDF；音视频未接入' }
  else if (isMedia) {
    if (kind === 'pdf' && buffer.subarray(0, 5).toString('ascii') !== '%PDF-') preview = { type: 'error', error: 'PDF 文件头无效，未加载' }
    else if (kind === 'pdf') {
      let thumb: string | undefined
      if (process.platform === 'darwin' || process.platform === 'win32') {
        const dir = mkdtempSync(join(extrasDataDir(), 'preview-'))
        try {
          const file = join(dir, 'selected.pdf'); writeFileSync(file, buffer, { mode: 0o600 })
          const image = await Promise.race([nativeImage.createThumbnailFromPath(file, { width: 1100, height: 1400 }), new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('缩略图超时')), 5000))])
          if (!image.isEmpty()) thumb = image.toDataURL()
        } catch { /* 系统未提供缩略图时，主动打开阅读器而不是空白 iframe */ }
        finally { rmSync(dir, { recursive: true, force: true }) }
      }
      preview = { type: 'pdf', thumb }
    } else preview = { type: 'image', dataUrl: `data:${mimeOf(grant.path)};base64,${buffer.toString('base64')}` }
  } else if (kind === 'archive') preview = { type: 'error', error: '不预览或执行安装器、压缩包；请主动选择其中的普通文件' }
  else {
    // 独立私有快照让异步格式读取器不受原路径被替换 / symlink 改写影响。
    const dir = mkdtempSync(join(extrasDataDir(), 'preview-'))
    const path = join(dir, 'selected' + extname(grant.path))
    try {
      if (['docx', 'xlsx', 'xlsm', 'pptx', 'ods'].includes(extension)) await validateZip(buffer, { entries: 5000, total: 64 * 1024 * 1024, entry: 16 * 1024 * 1024, symlinks: false })
      // SVG / HTML / markdown / 代码按静态文本，不加载脚本、资源或链接。
      writeFileSync(path, buffer, { mode: 0o600 })
      preview = await readPreview(path)
      if (preview.type === 'text') { preview.size = size; preview.truncated ||= size > limit }
      if (preview.type === 'word') preview = { type: 'error', error: '禁止在特权页面注入文档 HTML' }
    } catch (error) { preview = { type: 'error', error: String((error as Error).message || error) } }
    finally { rmSync(dir, { recursive: true, force: true }) }
  }
  getGrant(token, win) // Async parsing must not return into a removed task/window or revoked grant.
  return { token, name: basename(grant.path), size, kind: extension === 'svg' ? 'code' : kind, preview }
}
export function releasePreviewFile(token: string, win: BrowserWindow) { getGrant(token, win); grants.delete(token) }
/** Copies actual bytes, not the truncated preview. Only explicit native save confirmation writes. */
export async function savePreviewFileAs(token: string, win: BrowserWindow): Promise<ExtraResult> {
  const grant = getGrant(token, win)
  const selected = await dialog.showSaveDialog(win, {
    title: '另存为已授权文件（仅本机）', defaultPath: basename(grant.path),
    properties: ['showOverwriteConfirmation', 'dontAddToRecent']
  })
  if (selected.canceled || !selected.filePath || win.isDestroyed()) return { ok: false, canceled: true }
  getGrant(token, win)
  checkArtifactRoot(grant)
  const target = selected.filePath
  if (!isAbsolute(target) || resolve(target) !== target || /[\u0000-\u001f\u007f]/.test(target)) throw new Error('保存目标路径无效')
  const parent = dirname(target)
  if (await realpath(parent) !== parent || !(await lstat(parent)).isDirectory()) throw new Error('保存目标目录存在链接或已变化')
  if (target === grant.path) throw new Error('另存为不能覆盖原文件')
  const source = await open(grant.path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  let temporary: string | undefined
  let output: Awaited<ReturnType<typeof open>> | undefined
  try {
    const info = await source.stat()
    if (!info.isFile() || info.dev !== grant.device || info.ino !== grant.inode || (grant.artifact && info.nlink > 1) || await realpath(grant.path) !== grant.path) throw new Error('源文件已被替换或不是普通文件')
    if (info.size > 256 * 1024 * 1024) throw new Error('另存为文件超过 256 MiB 安全上限')
    let previous: Awaited<ReturnType<typeof lstat>> | undefined
    try { previous = await lstat(target) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (previous && (!previous.isFile() || previous.isSymbolicLink() || previous.nlink > 1)) throw new Error('不能覆盖链接或特殊文件')
    if (previous && previous.dev === info.dev && previous.ino === info.ino) throw new Error('另存为不能覆盖原文件')
    if (previous) {
      // Capture identity before this confirmation too: a file created just after the save chooser
      // must not get silently overwritten merely because the OS chooser saw no existing file.
      const answer = await dialog.showMessageBox(win, { type: 'warning', title: '确认覆盖保存目标', message: `替换「${basename(target)}」？`, detail: '只替换你选择的这个普通目标文件。原授权文件保持不变。', buttons: ['取消', '替换文件'], defaultId: 0, cancelId: 0, noLink: true })
      if (answer.response !== 1 || win.isDestroyed()) return { ok: false, canceled: true }
      getGrant(token, win)
      checkArtifactRoot(grant)
    }
    temporary = join(parent, `.deskcode-save-${randomUUID()}.tmp`)
    output = await open(temporary, 'wx', 0o600)
    const outputIdentity = await output.stat()
    const buffer = Buffer.alloc(128 * 1024)
    let position = 0
    while (position < info.size) {
      const read = await source.read(buffer, 0, Math.min(buffer.length, info.size - position), position)
      if (!read.bytesRead) throw new Error('复制期间源文件被截断')
      let written = 0
      while (written < read.bytesRead) {
        const result = await output.write(buffer, written, read.bytesRead - written, position + written)
        if (!result.bytesWritten) throw new Error('无法写入保存目标')
        written += result.bytesWritten
      }
      position += read.bytesRead
    }
    const after = await source.stat()
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || await realpath(grant.path) !== grant.path) throw new Error('复制期间源文件发生变化，未保存')
    const currentSource = await lstat(grant.path)
    if (!currentSource.isFile() || currentSource.dev !== info.dev || currentSource.ino !== info.ino) throw new Error('复制期间源文件被替换，未保存')
    await output.sync()
    await output.close()
    output = undefined
    getGrant(token, win)
    checkArtifactRoot(grant)
    if (await realpath(parent) !== parent) throw new Error('保存目标目录已变化')
    let current: Awaited<ReturnType<typeof lstat>> | undefined
    try { current = await lstat(target) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if ((previous && (!current || !current.isFile() || current.isSymbolicLink() || current.dev !== previous.dev || current.ino !== previous.ino || current.size !== previous.size || current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs)) || (!previous && current)) throw new Error('确认后保存目标被替换，未覆盖')
    const staged = await lstat(temporary)
    if (!staged.isFile() || staged.isSymbolicLink() || staged.nlink > 1 || staged.dev !== outputIdentity.dev || staged.ino !== outputIdentity.ino || staged.size !== info.size) throw new Error('保存临时文件被替换，未保存')
    // Atomic replacement never follows a destination symlink. Existing ordinary-file overwrite
    // is approved by the OS save dialog, not by a renderer-provided flag.
    await rename(temporary, target)
    temporary = undefined
    oplog('user', 'file.preview.saved-as')
    return { ok: true }
  } finally {
    await source.close()
    await output?.close()
    if (temporary) await unlink(temporary).catch(() => undefined)
  }
}
export async function openSelectedPdf(token: string, win: BrowserWindow) {
  const grant = getGrant(token, win)
  if (extOf(grant.path) !== 'pdf') throw new Error('仅允许主动选择的 PDF 用系统阅读器打开')
  const { buffer, size } = snapshot(grant, MEDIA_MAX)
  if (size > MEDIA_MAX || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('PDF 文件无效或超过安全上限')
  const answer = await dialog.showMessageBox(win, { type: 'question', title: '打开系统 PDF 阅读器', message: '用系统 PDF 阅读器打开已选文件？', detail: 'DeskCode 主窗口不加载 PDF 脚本。系统阅读器在 DeskCode 隔离边界之外运行，请只打开你信任的文档。将打开本次主动选择内容的只读副本。', buttons: ['取消', '打开阅读器'], defaultId: 0, cancelId: 0, noLink: true })
  if (answer.response !== 1 || win.isDestroyed()) return { ok: false, canceled: true }
  getGrant(token, win)
  checkArtifactRoot(grant)
  const dir = mkdtempSync(join(extrasDataDir(), 'pdf-open-'))
  const path = join(dir, 'selected.pdf')
  writeFileSync(path, buffer, { mode: 0o400 })
  externalPdfSnapshots.add(dir)
  const error = await shell.openPath(path)
  return error ? { ok: false, error } : { ok: true }
}
export function clearPreviewGrants(owner?: number) { for (const [token, grant] of grants) if (owner === undefined || owner === grant.owner) grants.delete(token)
  if (owner === undefined) { for (const dir of externalPdfSnapshots) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 系统阅读器可能仍锁定文件 */ } }; externalPdfSnapshots.clear() }
}
