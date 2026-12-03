// 从 v0.3 文件模块拆出的纯格式读取器；只能由授权文件能力代理调用。
import { nativeImage } from 'electron'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { extOf, kindOf } from '@shared/files'
import type { ExtraPreviewData as PreviewData, SheetData } from '@shared/extras'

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
  const utf16Bom = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)
  if (!utf16Bom && looksBinary(buf)) return { type: 'error', error: '这是二进制文件，无法以文本方式预览' }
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
  const r = await mammoth.extractRawText({ path: p })
  const text = String(r.value || '')
  return { type: 'text', text: text.slice(0, TEXT_MAX), truncated: text.length > TEXT_MAX, encoding: 'DOCX 文本提取', size: statSync(p).size }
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
  if (statSync(p).size > 40 * 1024 * 1024) return { type: 'slides', thumb: native, slides: [] }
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
