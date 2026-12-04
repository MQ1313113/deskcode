// 应用内文件预览与文件操作：dcfile:// 协议、预览数据读取、打开/另存/复制/分享、每轮产出文件扫描
import { app, clipboard, dialog, nativeImage, protocol, session, shell, ShareMenu, type BrowserWindow, type WebContents, type WebFrameMain } from 'electron'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, copyFileSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { baseNameOf, dirNameOf, extOf, kindOf, mimeOf } from '@shared/files'
import { resolveFile } from './folders'
import type { FileStat, PreviewData, SheetData, ShareTarget } from '@shared/types'

// ---------------- dcfile:// 协议 ----------------
// local 仅供可信应用界面预览；HTML 是禁脚本、禁导航、禁外网的静态预览。
export function registerFileScheme() {
  protocol.registerSchemesAsPrivileged([{ scheme: 'dcfile', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])
}

const htmlRoots = new Map<string, { path: string; real: string }>()

export function htmlPreviewUrl(file: string, root?: string): string {
  const base = resolve(root || dirNameOf(file))
  const full = resolve(file)
  const real = realpathSync(base)
  // 同时检查用户路径和真实路径，不能用符号链接扩大根目录。
  if (!statSync(real).isDirectory() || !isInside(full, base) || !isInside(realpathSync(full), real)) throw new Error('HTML 静态预览文件必须位于预览根目录内')
  const token = 'h-' + randomBytes(32).toString('hex')
  htmlRoots.set(token, { path: base, real })
  if (htmlRoots.size > 512) htmlRoots.delete(htmlRoots.keys().next().value!)
  const rel = relative(base, full).split(sep).map(encodeURIComponent).join('/')
  return `dcfile://${token}/${rel}`
}

function isInside(file: string, root: string): boolean {
  const r = relative(root, file)
  return r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r)
}

function localPathFromUrl(u: URL): string | null {
  if (u.protocol !== 'dcfile:' || u.username || u.password || u.port) return null
  let p: string
  try {
    p = decodeURIComponent(u.pathname)
  } catch {
    return null
  }
  if (p.includes('\0') || p.includes('\\')) return null
  if (u.hostname === 'local') {
    if (process.platform === 'win32') p = p.replace(/^\/([A-Za-z]:)/, '$1')
    return resolveFile(p) // 历史里的旧路径：项目文件夹改过名就到新位置找
  }
  const root = htmlRoots.get(u.hostname)
  if (!root) return null
  const full = resolve(root.path, '.' + p)
  if (!isInside(full, root.path)) return null
  try {
    if (realpathSync(root.path) !== root.real) return null
    const real = realpathSync(full)
    return isInside(real, root.real) ? real : null
  } catch {
    return null
  }
}

function htmlHost(url: string): string | undefined {
  try {
    const u = new URL(url)
    return u.protocol === 'dcfile:' && /^h-[a-f0-9]{64}$/.test(u.hostname) ? u.hostname : undefined
  } catch { return undefined }
}

function previewFrameHost(frame?: WebFrameMain | null): string | undefined {
  try {
    for (let f = frame; f; f = f.parent) {
      const host = htmlHost(f.url)
      if (host) return host
    }
  } catch { /* 已销毁的 frame 不再有权限 */ }
  return undefined
}

function staticCsp(host?: string): string {
  const origin = host ? `dcfile://${host}` : "'none'"
  return `default-src 'none'; script-src 'none'; connect-src 'none'; img-src ${origin} data:; style-src ${origin} 'unsafe-inline'; font-src ${origin} data:; media-src ${origin}; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox`
}

function guardPreviewNavigation(contents: WebContents) {
  contents.on('will-frame-navigate', (event) => {
    if (previewFrameHost(event.frame) || htmlHost(event.initiator?.url || '')) event.preventDefault()
  })
}

export function installFileProtocol() {
  // 请求层兜底，不能只依赖 iframe sandbox/CSP（尤其是导航）。
  app.on('web-contents-created', (_event, contents) => guardPreviewNavigation(contents))
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const host = previewFrameHost(details.frame) || htmlHost(details.referrer)
    const passive = ['image', 'stylesheet', 'font', 'media'].includes(details.resourceType)
    callback({ cancel: !!host && (!passive || htmlHost(details.url) !== host) })
  })
  protocol.handle('dcfile', async (req) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('method not allowed', { status: 405 })
    let u: URL
    try {
      u = new URL(req.url)
    } catch {
      return new Response('bad url', { status: 400 })
    }
    if (u.hostname === 'local' && (htmlHost(req.headers.get('referer') || '') || htmlHost(req.headers.get('origin') || ''))) return new Response('forbidden', { status: 403 })
    let p = localPathFromUrl(u)
    if (!p) return new Response('forbidden', { status: 403 })
    let st
    try {
      p = realpathSync(p)
      st = statSync(p)
      if (st.isDirectory()) {
        p = join(p, 'index.html')
        // 目录通过不代表 index.html 通过：它本身也可能是符号链接。
        const root = htmlRoots.get(u.hostname)
        if (root && (realpathSync(root.path) !== root.real || !isInside(realpathSync(p), root.real))) return new Response('forbidden', { status: 403 })
        p = realpathSync(p)
        st = statSync(p)
      }
      if (!st.isFile()) return new Response('forbidden', { status: 403 })
    } catch {
      return new Response('not found', { status: 404 })
    }
    const size = st.size
    const headers: Record<string, string> = { 'content-type': mimeOf(p), 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
    if (u.hostname !== 'local' || ['html', 'htm', 'xhtml', 'svg', 'xml'].includes(extOf(p))) headers['content-security-policy'] = staticCsp(u.hostname === 'local' ? undefined : u.hostname)
    if (headers['content-type'].startsWith('text/') && !headers['content-type'].includes('charset') && headers['content-type'] !== 'text/html') headers['content-type'] += '; charset=utf-8'
    const range = req.headers.get('range')
    let start = 0
    let end = size - 1
    let status = 200
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      if (m) {
        if (m[1] === '' && m[2] !== '') {
          start = Math.max(0, size - Number(m[2]))
        } else {
          start = Number(m[1] || 0)
          if (m[2] !== '') end = Math.min(size - 1, Number(m[2]))
        }
        if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } })
        status = 206
        headers['content-range'] = `bytes ${start}-${end}/${size}`
      }
    }
    headers['content-length'] = String(size === 0 ? 0 : end - start + 1)
    if (req.method === 'HEAD' || size === 0) return new Response(null, { status, headers })
    let fd: number | undefined
    try {
      fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      const opened = fstatSync(fd)
      const root = htmlRoots.get(u.hostname)
      if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || (root && (realpathSync(root.path) !== root.real || !isInside(realpathSync(p), root.real)))) {
        closeSync(fd)
        return new Response('forbidden', { status: 403 })
      }
    } catch {
      if (fd !== undefined) closeSync(fd)
      return new Response('forbidden', { status: 403 })
    }
    const body = Readable.toWeb(createReadStream(p, { fd, autoClose: true, start, end })) as unknown as ReadableStream
    return new Response(body, { status, headers })
  })
}

// ---------------- 基本信息 ----------------
export function statFile(p: string): FileStat {
  const base: FileStat = { path: p, name: baseNameOf(p), ext: extOf(p), kind: kindOf(p), exists: false, isDir: false, size: 0, mtime: 0 }
  try {
    const st = statSync(p)
    return { ...base, exists: true, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs }
  } catch {
    return base
  }
}
export const statFiles = (paths: string[]) => paths.slice(0, 500).map(statFile)

// ---------------- 文本解码（UTF-8 优先，失败回退 GBK） ----------------
function decodeText(buf: Buffer, truncated: boolean): { text: string; encoding: string } {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString('utf8'), encoding: 'UTF-8' }
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'UTF-16LE' }
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'UTF-16BE' }
  // 截断处可能切开一个多字节字符：最多回退 3 个字节再严格解码
  for (let k = 0; k <= (truncated ? 3 : 0); k++) {
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(k ? buf.subarray(0, buf.length - k) : buf), encoding: 'UTF-8' }
    } catch {
      /* try next */
    }
  }
  try {
    return { text: new TextDecoder('gb18030').decode(buf), encoding: 'GBK' }
  } catch {
    return { text: buf.toString('latin1'), encoding: 'Latin-1' }
  }
}

function readHead(p: string, max: number): { buf: Buffer; truncated: boolean; size: number } {
  const size = statSync(p).size
  const n = Math.min(size, max)
  const buf = Buffer.alloc(n)
  const fd = openSync(p, 'r')
  try {
    let off = 0
    while (off < n) {
      const r = readSync(fd, buf, off, n - off, off)
      if (r <= 0) break
      off += r
    }
  } finally {
    closeSync(fd)
  }
  return { buf, truncated: size > max, size }
}

const looksBinary = (buf: Buffer) => {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

// ---------------- 预览数据 ----------------
const TEXT_MAX = 1024 * 1024
const MAX_ROWS = 1000
const MAX_COLS = 60

async function thumbnail(p: string, w = 1200, h = 900): Promise<string | undefined> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return undefined
  try {
    const img = await Promise.race([nativeImage.createThumbnailFromPath(p, { width: w, height: h }), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))])
    return img.isEmpty() ? undefined : img.toDataURL()
  } catch {
    return undefined
  }
}

export async function readPreview(p: string): Promise<PreviewData> {
  try {
    const st = statSync(p)
    if (st.isDirectory()) return { type: 'error', error: '这是一个文件夹' }
    const kind = kindOf(p)
    const ext = extOf(p)
    if (kind === 'csv' || kind === 'excel') return await readSheet(p, kind === 'csv', ext === 'tsv')
    if (kind === 'word') return await readWord(p)
    if (kind === 'ppt') return await readSlides(p, ext === 'pptx')
    if (kind === 'markdown' || kind === 'code' || kind === 'text' || kind === 'html') return readText(p)
    // 其它：小于 1 MB 且像文本就当文本显示，否则给系统缩略图
    const head = readHead(p, 8192)
    if (!looksBinary(head.buf) && st.size < 4 * 1024 * 1024) return readText(p)
    return { type: 'thumb', thumb: await thumbnail(p) }
  } catch (e: any) {
    return { type: 'error', error: String(e?.message || e) }
  }
}

function readText(p: string): PreviewData {
  const { buf, truncated, size } = readHead(p, TEXT_MAX)
  if (looksBinary(buf)) return { type: 'error', error: '这是二进制文件，无法以文本方式预览' }
  const { text, encoding } = decodeText(buf, truncated)
  return { type: 'text', text, truncated, encoding, size }
}

async function readSheet(p: string, isCsv: boolean, isTsv: boolean): Promise<PreviewData> {
  const XLSX = await import('xlsx')
  const size = statSync(p).size
  if (size > 60 * 1024 * 1024) return { type: 'error', error: '表格文件太大（超过 60 MB），请用默认应用打开' }
  let wb
  if (isCsv) {
    const { buf, truncated } = readHead(p, 8 * 1024 * 1024)
    let { text } = decodeText(buf, truncated)
    if (truncated) text = text.slice(0, text.lastIndexOf('\n') + 1)
    wb = XLSX.read(text, { type: 'string', raw: true, sheetRows: MAX_ROWS + 1, ...(isTsv ? { FS: '\t' } : {}) } as any)
  } else {
    wb = XLSX.read(readFileSync(p), { type: 'buffer', cellDates: true, sheetRows: MAX_ROWS + 1, dense: true } as any)
  }
  const sheets: SheetData[] = []
  for (const name of wb.SheetNames.slice(0, 30)) {
    const ws = wb.Sheets[name]
    if (!ws) continue
    const full = (ws as any)['!fullref'] || ws['!ref']
    let totalRows = 0
    let totalCols = 0
    if (full) {
      const r = XLSX.utils.decode_range(full)
      totalRows = r.e.r - r.s.r + 1
      totalCols = r.e.c - r.s.c + 1
    }
    const rows = (XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: false }) as any[][]).slice(0, MAX_ROWS).map((r) => r.slice(0, MAX_COLS).map((c) => (c == null ? '' : String(c))))
    sheets.push({ name, rows, totalRows: Math.max(totalRows, rows.length), totalCols, truncated: totalRows > MAX_ROWS || totalCols > MAX_COLS })
  }
  return { type: 'sheet', sheets }
}

async function readWord(p: string): Promise<PreviewData> {
  if (statSync(p).size > 40 * 1024 * 1024) return { type: 'error', error: '文档太大（超过 40 MB），请用默认应用打开' }
  const mammoth = await import('mammoth')
  const r = await (mammoth as any).convertToHtml({ path: p }, { styleMap: ["p[style-name='Title'] => h1.doc-title:fresh", "p[style-name='Subtitle'] => p.doc-subtitle:fresh"] })
  return { type: 'word', html: String(r.value || ''), warnings: (r.messages || []).length }
}

const xmlDecode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')

const BLANK_THUMBS = new Set(['60c78ee65f008d337c02ab0a10753b69'])

async function readSlides(p: string, isPptx: boolean): Promise<PreviewData> {
  const native = await thumbnail(p, 1280, 960)
  if (!isPptx) return { type: 'thumb', thumb: native }
  if (statSync(p).size > 300 * 1024 * 1024) return { type: 'slides', thumb: native, slides: [] }
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(readFileSync(p))
  const names = Object.keys(zip.files)
    .map((n) => ({ n, m: /^ppt\/slides\/slide(\d+)\.xml$/.exec(n) }))
    .filter((x) => x.m)
    .sort((a, b) => Number(a.m![1]) - Number(b.m![1]))
  const slides: { n: number; texts: string[] }[] = []
  for (const { n, m } of names.slice(0, 300)) {
    const xml = await zip.file(n)!.async('string')
    const texts: string[] = []
    for (const para of xml.split(/<\/a:p>/)) {
      const runs = [...para.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((r) => xmlDecode(r[1]))
      const line = runs.join('').trim()
      if (line) texts.push(line)
    }
    slides.push({ n: Number(m![1]), texts })
  }
  let thumb = native
  if (!thumb) {
    const t = zip.file('docProps/thumbnail.jpeg') || zip.file('docProps/thumbnail.png')
    const buf = t ? await t.async('nodebuffer') : null
    // python-pptx 等工具生成的文件自带一张固定的空白缩略图，显示出来只会误导
    if (t && buf && !BLANK_THUMBS.has(createHash('md5').update(buf).digest('hex'))) thumb = `data:image/${t.name.endsWith('png') ? 'png' : 'jpeg'};base64,` + buf.toString('base64')
  }
  return { type: 'slides', thumb, slides }
}

export async function thumbOf(p: string, w = 480, h = 360): Promise<string | undefined> {
  return thumbnail(p, w, h)
}

// ---------------- 打开 / 显示 / 另存为 ----------------
export async function openWithDefault(p: string): Promise<string> {
  if (!existsSync(p)) return '文件不存在'
  return shell.openPath(p)
}
export function reveal(p: string) {
  if (existsSync(p)) shell.showItemInFolder(p)
}

function uniqueTarget(dir: string, name: string): string {
  let target = join(dir, name)
  if (!existsSync(target)) return target
  const { name: stem, ext } = parsePath(name)
  for (let i = 2; i < 1000; i++) {
    target = join(dir, `${stem} (${i})${ext}`)
    if (!existsSync(target)) return target
  }
  return join(dir, `${stem}-${Date.now()}${ext}`)
}

export async function saveAs(win: BrowserWindow | null, paths: string[]): Promise<{ ok: boolean; dest?: string; count?: number; error?: string }> {
  const files = paths.filter((p) => existsSync(p) && statSync(p).isFile())
  if (!files.length) return { ok: false, error: '文件不存在' }
  try {
    if (files.length === 1) {
      const opts = { title: '另存为', defaultPath: join(app.getPath('downloads'), baseNameOf(files[0])) }
      const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (r.canceled || !r.filePath) return { ok: false }
      if (resolve(r.filePath) !== resolve(files[0])) copyFileSync(files[0], r.filePath)
      return { ok: true, dest: r.filePath, count: 1 }
    }
    const opts = { title: `把 ${files.length} 个文件另存到…`, defaultPath: app.getPath('downloads'), properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || !r.filePaths[0]) return { ok: false }
    const dir = r.filePaths[0]
    for (const f of files) copyFileSync(f, uniqueTarget(dir, baseNameOf(f)))
    return { ok: true, dest: dir, count: files.length }
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) }
  }
}

/** 把多个文件打包成 zip（放在临时目录），返回 zip 路径 */
export async function zipFiles(paths: string[], name?: string): Promise<string> {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  const used = new Set<string>()
  for (const p of paths) {
    if (!existsSync(p) || !statSync(p).isFile()) continue
    let n = baseNameOf(p)
    const { name: stem, ext } = parsePath(n)
    for (let i = 2; used.has(n.toLowerCase()); i++) n = `${stem} (${i})${ext}`
    used.add(n.toLowerCase())
    zip.file(n, readFileSync(p), { date: new Date(statSync(p).mtimeMs) })
  }
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } })
  const dir = join(app.getPath('temp'), 'deskcode-share', String(Date.now()))
  mkdirSync(dir, { recursive: true })
  const d = new Date()
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`
  const out = join(dir, `${(name || 'DeskCode-文件').replace(/[\\/:*?"<>|]/g, '_')}-${stamp}.zip`)
  writeFileSync(out, buf)
  return out
}

// ---------------- 剪贴板：复制文件本身（可直接粘贴到微信 / 飞书 / 访达） ----------------
function exec(cmd: string, args: string[], env?: Record<string, string>, timeout = 15000): Promise<{ ok: boolean; out: string }> {
  return new Promise((res) => {
    execFile(cmd, args, { timeout, windowsHide: true, env: { ...process.env, ...(env || {}) } }, (err, stdout, stderr) => res({ ok: !err, out: String(stdout || stderr || err?.message || '') }))
  })
}

const JXA_COPY = `function run(argv){ObjC.import('AppKit');var pb=$.NSPasteboard.generalPasteboard;pb.clearContents;var arr=$.NSMutableArray.array;for(var i=0;i<argv.length;i++){arr.addObject($.NSURL.fileURLWithPath(argv[i]))}return pb.writeObjects(arr)?'ok':'fail'}`
const PS_COPY = `Add-Type -AssemblyName System.Windows.Forms; $c = New-Object System.Collections.Specialized.StringCollection; foreach ($p in ($env:DC_FILES -split '\\|')) { if ($p) { [void]$c.Add($p) } }; [System.Windows.Forms.Clipboard]::SetFileDropList($c); 'ok'`

/** 返回 'files' 表示已复制文件本身；'path' 表示当前系统只复制了路径文本 */
export async function copyFilesToClipboard(paths: string[]): Promise<'files' | 'path' | 'fail'> {
  const files = paths.filter((p) => existsSync(p))
  if (!files.length) return 'fail'
  if (process.platform === 'darwin') {
    const r = await exec('osascript', ['-l', 'JavaScript', '-e', JXA_COPY, ...files])
    if (r.ok && r.out.trim() === 'ok') return 'files'
  } else if (process.platform === 'win32') {
    const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', PS_COPY], { DC_FILES: files.join('|') })
    if (r.ok && r.out.includes('ok')) return 'files'
  }
  clipboard.writeText(files.join('\n'))
  return 'path'
}

// ---------------- 打开微信 / 飞书 ----------------
const MAC_APPS: Record<'wechat' | 'feishu', { ids: string[]; names: string[] }> = {
  wechat: { ids: ['com.tencent.xinWeChat'], names: ['WeChat', '微信'] },
  feishu: { ids: ['com.electron.lark', 'com.larksuite.larkApp', 'com.bytedance.lark'], names: ['Feishu', '飞书', 'Lark'] }
}

function winCandidates(target: 'wechat' | 'feishu'): string[] {
  const pf = process.env.ProgramFiles || 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  if (target === 'wechat') {
    return [join(pf, 'Tencent', 'Weixin', 'Weixin.exe'), join(pf, 'Tencent', 'WeChat', 'WeChat.exe'), join(pf86, 'Tencent', 'WeChat', 'WeChat.exe'), join(pf86, 'Tencent', 'Weixin', 'Weixin.exe')]
  }
  return [join(local, 'Feishu', 'Feishu.exe'), join(local, 'Lark', 'Lark.exe'), join(pf, 'Feishu', 'Feishu.exe'), join(pf86, 'Feishu', 'Feishu.exe')]
}

async function winRegistryExe(target: 'wechat' | 'feishu'): Promise<string | null> {
  const keys = target === 'wechat' ? ['HKCU\\Software\\Tencent\\Weixin', 'HKCU\\Software\\Tencent\\WeChat'] : ['HKCU\\Software\\Feishu', 'HKCU\\Software\\Lark']
  for (const k of keys) {
    const r = await exec('reg', ['query', k, '/v', 'InstallPath'], undefined, 5000)
    const m = /InstallPath\s+REG_\w+\s+(.+)/i.exec(r.out)
    if (m) {
      const dir = m[1].trim()
      for (const exe of target === 'wechat' ? ['Weixin.exe', 'WeChat.exe'] : ['Feishu.exe', 'Lark.exe']) if (existsSync(join(dir, exe))) return join(dir, exe)
    }
  }
  return null
}

export async function launchApp(target: 'wechat' | 'feishu'): Promise<boolean> {
  if (process.platform === 'darwin') {
    const a = MAC_APPS[target]
    for (const id of a.ids) if ((await exec('open', ['-b', id], undefined, 8000)).ok) return true
    for (const n of a.names) if ((await exec('open', ['-a', n], undefined, 8000)).ok) return true
    return false
  }
  if (process.platform === 'win32') {
    const exe = winCandidates(target).find((p) => existsSync(p)) || (await winRegistryExe(target))
    if (exe) {
      const r = await shell.openPath(exe)
      if (!r) return true
    }
    try {
      await shell.openExternal(target === 'wechat' ? 'weixin://' : 'feishu://')
      return true
    } catch {
      return false
    }
  }
  return false
}

export async function share(win: BrowserWindow | null, paths: string[], target: ShareTarget): Promise<{ ok: boolean; copied: 'files' | 'path' | 'fail'; launched: boolean; zipped?: string; error?: string }> {
  let files = paths.filter((p) => existsSync(p) && statSync(p).isFile())
  if (!files.length) return { ok: false, copied: 'fail', launched: false, error: '文件不存在' }
  let zipped: string | undefined
  if (files.length > 1) {
    zipped = await zipFiles(files)
    files = [zipped]
  }
  if (target === 'system') {
    if (process.platform !== 'darwin' || !win) return { ok: false, copied: 'fail', launched: false, error: '系统分享菜单仅在 macOS 上可用' }
    new ShareMenu({ filePaths: files }).popup({ window: win })
    return { ok: true, copied: 'fail', launched: true, zipped }
  }
  const copied = await copyFilesToClipboard(files)
  const launched = await launchApp(target)
  return { ok: copied !== 'fail', copied, launched, zipped }
}

// ---------------- 每轮结束后扫描工作目录里新出现 / 被修改的文件 ----------------
const SCAN_IGNORE = new Set(['node_modules', '.git', '.next', '.nuxt', 'dist', 'out', 'build', '.venv', 'venv', '__pycache__', '.idea', '.vscode', 'target', '.cache', 'release', 'coverage', '.turbo', '.gradle', 'Pods', 'DerivedData', 'Library', 'AppData', '.Trash'])
const NOISE = /(^|[\\/])(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|\.DS_Store|Thumbs\.db)$|\.(pyc|pyo|tsbuildinfo|swp|swo|tmp|crdownload|part)$|~$/i

export async function scanChangedFiles(cwd: string, since: number, opts: { budgetMs?: number; max?: number } = {}): Promise<string[]> {
  const budget = opts.budgetMs ?? 1500
  const max = opts.max ?? 40
  if (!cwd || !existsSync(cwd)) return []
  const norm = resolve(cwd)
  if (norm === resolve(homedir()) || norm === parsePath(norm).root) return [] // 家目录 / 根目录不扫描
  const t0 = Date.now()
  const found: { p: string; m: number }[] = []
  let visited = 0
  const walk = async (dir: string, depth: number) => {
    if (depth > 6 || Date.now() - t0 > budget || visited > 20000) return
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      return
    }
    for (const n of names) {
      if (Date.now() - t0 > budget) return
      if (SCAN_IGNORE.has(n) || n.startsWith('.')) continue
      const full = join(dir, n)
      visited++
      let st
      try {
        st = await stat(full)
      } catch {
        continue
      }
      if (st.isDirectory()) await walk(full, depth + 1)
      else if (st.isFile() && Math.max(st.mtimeMs, st.birthtimeMs || 0) >= since && !NOISE.test(full)) found.push({ p: full, m: st.mtimeMs })
    }
  }
  await walk(norm, 0)
  return found
    .sort((a, b) => b.m - a.m)
    .slice(0, max)
    .map((x) => x.p)
}

/** 同步版：目录是否存在且可列出（给 open 拦截判断用） */
export function isExistingFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

export function listDirSafe(p: string): string[] {
  try {
    return readdirSync(p)
  } catch {
    return []
  }
}
