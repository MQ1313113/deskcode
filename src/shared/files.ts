// 主进程与渲染进程共用：按扩展名判断文件类型、MIME、路径处理（不依赖 Node / DOM）
import type { FileKind } from './types'

const KIND: Record<string, FileKind> = {}
const add = (kind: FileKind, exts: string) => exts.split(' ').forEach((e) => (KIND[e] = kind))
add('image', 'png jpg jpeg gif webp svg bmp ico avif apng')
add('pdf', 'pdf')
add('html', 'html htm xhtml')
add('markdown', 'md markdown mdx')
add('csv', 'csv tsv')
add('excel', 'xlsx xlsm xls xlsb ods')
add('word', 'docx')
add('ppt', 'pptx ppt key')
add('audio', 'mp3 wav m4a ogg oga flac aac opus')
add('video', 'mp4 webm mov m4v ogv')
add('archive', 'zip tar gz tgz bz2 xz 7z rar dmg pkg exe msi')
add(
  'code',
  'js mjs cjs jsx ts mts cts tsx vue svelte py rb go rs java kt kts swift c h cc cpp hpp cs m mm php lua pl r scala dart ' +
    'sh bash zsh fish ps1 psm1 bat cmd sql graphql gql css scss sass less json jsonc json5 yaml yml toml ini cfg conf xml ' +
    'gradle properties dockerfile makefile mk cmake proto tf hcl nix ex exs erl hs ml clj elm zig'
)
add('text', 'txt log text rtf env gitignore gitattributes editorconfig license lock csv~')

const SPECIAL_NAMES: Record<string, FileKind> = { dockerfile: 'code', makefile: 'code', procfile: 'code', license: 'text', readme: 'text', '.env': 'text' }

/** 代码高亮语言（highlight.js 名称） */
const LANG: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp',
  cs: 'csharp', m: 'objectivec', mm: 'objectivec', php: 'php', lua: 'lua', pl: 'perl', r: 'r', scala: 'scala', dart: 'dart',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash', ps1: 'powershell', psm1: 'powershell', bat: 'dos', cmd: 'dos', sql: 'sql', graphql: 'graphql', gql: 'graphql',
  css: 'css', scss: 'scss', sass: 'scss', less: 'less', json: 'json', jsonc: 'json', json5: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini',
  xml: 'xml', html: 'html', htm: 'html', xhtml: 'html', svg: 'xml', vue: 'xml', svelte: 'xml', md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  gradle: 'gradle', properties: 'properties', dockerfile: 'dockerfile', makefile: 'makefile', mk: 'makefile', cmake: 'cmake', proto: 'protobuf',
  tf: 'hcl', hcl: 'hcl', nix: 'nix', ex: 'elixir', exs: 'elixir', erl: 'erlang', hs: 'haskell', ml: 'ocaml', clj: 'clojure', elm: 'elm', zig: 'zig', diff: 'diff', patch: 'diff'
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', apng: 'image/apng',
  pdf: 'application/pdf', html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  json: 'application/json', map: 'application/json', txt: 'text/plain', md: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values', xml: 'application/xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac', opus: 'audio/ogg',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', ogv: 'video/ogg',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm'
}

export function baseNameOf(p: string): string {
  const s = p.replace(/[\\/]+$/, '')
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return i >= 0 ? s.slice(i + 1) : s
}

export function dirNameOf(p: string): string {
  const s = p.replace(/[\\/]+$/, '')
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return i > 0 ? s.slice(0, i) : i === 0 ? s.slice(0, 1) : ''
}

export function extOf(p: string): string {
  const n = baseNameOf(p)
  const i = n.lastIndexOf('.')
  if (i <= 0) return n.toLowerCase() === 'dockerfile' || n.toLowerCase() === 'makefile' ? n.toLowerCase() : ''
  return n.slice(i + 1).toLowerCase()
}

export function kindOf(p: string): FileKind {
  const n = baseNameOf(p).toLowerCase()
  if (SPECIAL_NAMES[n]) return SPECIAL_NAMES[n]
  if (/^readme(\.|$)/.test(n) && !n.endsWith('.md')) return 'text'
  return KIND[extOf(p)] ?? 'other'
}

export const langOf = (p: string): string => LANG[extOf(p)] ?? ''
export const mimeOf = (p: string): string => MIME[extOf(p)] ?? 'application/octet-stream'

export const isAbsPath = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')

/** 把相对路径解析到工作目录下；~ 开头的路径展开为家目录 */
export function resolveIn(cwd: string, p: string, home = ''): string {
  let s = (p || '').trim()
  if (!s) return ''
  if (s.startsWith('file://')) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\//, ''))
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1)
    } catch {
      /* ignore */
    }
  }
  if ((s === '~' || s.startsWith('~/')) && home) s = home + s.slice(1)
  if (isAbsPath(s)) return normalize(s)
  const sepc = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/'
  return normalize(cwd.replace(/[\\/]+$/, '') + sepc + s)
}

/** 去掉路径里的 ./ 和 ../（不访问文件系统） */
export function normalize(p: string): string {
  const win = /^[A-Za-z]:/.test(p) || (p.includes('\\') && !p.includes('/'))
  const sepc = win ? '\\' : '/'
  const lead = p.startsWith('\\\\') ? '\\\\' : p.startsWith('/') ? '/' : ''
  const parts = p.slice(lead.length).split(/[\\/]+/)
  const out: string[] = []
  for (const s of parts) {
    if (!s || s === '.') continue
    if (s === '..' && out.length && out[out.length - 1] !== '..' && !/^[A-Za-z]:$/.test(out[out.length - 1])) out.pop()
    else out.push(s)
  }
  return lead + out.join(sepc)
}

export function samePath(a: string, b: string): boolean {
  const n = (s: string) => normalize(s).replace(/\\/g, '/')
  return /^[A-Za-z]:/.test(a) ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b)
}

/** 仅供可信应用界面的图片/PDF/媒体预览；不可信 HTML 必须使用主进程 htmlPreviewUrl 的随机根目录能力。 */
export function fileUrl(p: string, v?: number): string {
  let s = p.replace(/\\/g, '/')
  if (!s.startsWith('/')) s = '/' + s
  return 'dcfile://local' + s.split('/').map(encodeURIComponent).join('/') + (v ? `?v=${Math.floor(v)}` : '')
}

export function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`
  return `${(n / 1073741824).toFixed(1)} GB`
}

/** 卡片上的类型标签与配色 */
export const KIND_BADGE: Record<FileKind, { label: string; color: string }> = {
  image: { label: 'IMG', color: '#7c3aed' },
  pdf: { label: 'PDF', color: '#e5484d' },
  html: { label: 'HTML', color: '#e5732e' },
  markdown: { label: 'MD', color: '#6b7280' },
  csv: { label: 'CSV', color: '#16a34a' },
  excel: { label: 'XLS', color: '#15803d' },
  word: { label: 'DOC', color: '#2563eb' },
  ppt: { label: 'PPT', color: '#ea580c' },
  audio: { label: 'AUD', color: '#db2777' },
  video: { label: 'VID', color: '#9333ea' },
  code: { label: '</>', color: '#475569' },
  text: { label: 'TXT', color: '#64748b' },
  archive: { label: 'ZIP', color: '#a16207' },
  other: { label: 'FILE', color: '#71717a' }
}

/** 能在应用内直接预览的类型 */
export const PREVIEWABLE = new Set<FileKind>(['image', 'pdf', 'html', 'markdown', 'csv', 'excel', 'word', 'ppt', 'audio', 'video', 'code', 'text'])

/** 拦截「open 文件」命令后返回给 Claude 的说明前缀；界面据此把这类结果显示为提示而非错误 */
export const PREVIEW_MARK = '已在 DeskCode 内预览'
