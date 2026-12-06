import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

// 不导入 SDK / engine，也不解释命令。调用者必须保证这些精确名称来自可信内置工具，
// 不可把第三方 MCP 的 readOnlyHint / 名称别名映射到这个白名单。
type Scope = { cwd: string; attached: ReadonlyMap<string, boolean>; extraDir?: string }
type Root = { lexical: string; real: string; dir: boolean; dev: number }
const windows = process.platform === 'win32'
const key = (p: string) => windows ? p.toLowerCase() : p
const sensitiveDirs = new Set([
  '.git', '.ssh', '.aws', '.azure', '.gcloud', '.gnupg', '.kube', '.docker',
  '.config', '.claude', '.codex', '.cursor', '.npm', '.pki', '.password-store',
  'appdata', 'library', 'keychains', 'credentials', 'secrets', '.secrets', '.terraform'
])
const sensitiveFile = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|_netrc|\.git-credentials|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|kdbx|keychain(?:-db)?))$/i
const systemRoots = windows
  ? ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData']
  : ['/dev', '/proc', '/sys', '/etc', '/System', '/Library', '/private/etc']

function inside(p: string, root: string): boolean {
  const r = relative(key(root), key(p))
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r))
}

function validPath(p: unknown): p is string {
  if (typeof p !== 'string' || !p || p.length > 4096 || /[\x00-\x1f\x7f]/.test(p) || p.trim() !== p) return false
  // UNC / 网络卷、设备命名空间、盘符相对路径、ADS 均不能验证为本地查询。
  if (/^[\\/]{2}/.test(p) || /^[a-z][a-z\d+.-]*:\/\//i.test(p) || p.startsWith('~')) return false
  if (windows) {
    if (p.includes(':') && !/^[A-Za-z]:[\\/][^:]*$/.test(p)) return false
    if (/[*?<>|"]/.test(p)) return false
    return p.split(/[\\/]/).every((s) => !/[. ]$/.test(s) || s === '.' || s === '..') &&
      !p.split(/[\\/]/).some((s) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s))
  }
  // 在 Apple/POSIX 上不把 Windows 拼写当作相对文件；不擅自折叠大小写 / Unicode。
  return !p.includes('\\') && !p.includes(':')
}

function sensitive(p: string): boolean {
  if (systemRoots.some((r) => inside(p, r))) return true
  return p.split(/[\\/]/).some((s) => sensitiveDirs.has(s.toLowerCase()) || sensitiveFile.test(s))
}

function broad(p: string): boolean {
  if (key(p) === key(parse(p).root) || key(p) === key(resolve(homedir()))) return true
  const list = windows ? ['C:\\Users', 'C:\\Temp'] : ['/home', '/Users', '/Volumes', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']
  return list.some((r) => key(resolve(r)) === key(p))
}

function rootOf(raw: string, dir: boolean): Root | undefined {
  if (!validPath(raw) || !isAbsolute(raw)) return
  const lexical = resolve(raw)
  const real = realpathSync.native(lexical)
  if (!validPath(real) || !isAbsolute(real) || lstatSync(lexical).isSymbolicLink()) return
  const st = statSync(real)
  if ((dir ? !st.isDirectory() : !st.isFile()) || sensitive(lexical) || sensitive(real) ||
      (dir && (broad(lexical) || broad(real))) || (!dir && st.nlink > 1)) return
  accessSync(real, constants.R_OK | (dir ? constants.X_OK : 0))
  return { lexical, real, dir, dev: st.dev }
}

function rootsOf(scope: Scope): Root[] {
  const out: Root[] = []
  const add = (p: string, dir: boolean) => {
    try { const r = rootOf(p, dir); if (r) out.push(r) } catch { /* 不存在 / 无权限：不能授予范围 */ }
  }
  add(scope.cwd, true)
  if (scope.extraDir) add(scope.extraDir, true)
  for (const [p, dir] of scope.attached) if (typeof dir === 'boolean') add(p, dir)
  return out
}

function targetOf(raw: unknown, cwd: string, roots: Root[]): { path: string; real: string; root: Root; dir: boolean } | undefined {
  if (!validPath(raw)) return
  const path = resolve(cwd, raw)
  // 必须先验证词法授权，再 realpath；不会为越界请求读取其内容。
  const candidates = roots.filter((r) => r.dir ? inside(path, r.lexical) : key(path) === key(r.lexical))
  if (!candidates.length || sensitive(path)) return
  const real = realpathSync.native(path)
  if (!validPath(real) || !isAbsolute(real)) return
  const st = statSync(real)
  if ((!st.isFile() && !st.isDirectory()) || sensitive(real) || (st.isFile() && st.nlink > 1)) return
  const root = candidates.find((r) => st.dev === r.dev && (r.dir ? inside(real, r.real) : key(real) === key(r.real)))
  if (!root) return
  accessSync(real, constants.R_OK | (st.isDirectory() ? constants.X_OK : 0))
  return { path, real, root, dir: st.isDirectory() }
}

// 不依赖 .gitignore / 工具是否遵循 ignore。任何不明、敏感项、跨设备或符号链接均询问。
// 仅枚举元数据，不打开文件内容；限额 / 失效即 ask，没有“超时视为通过”的后门。
function safeTree(t: NonNullable<ReturnType<typeof targetOf>>): boolean {
  if (!t.dir) return true
  const started = Date.now()
  let entries = 0
  const walk = (dir: string, depth: number): boolean => {
    if (depth > 32 || Date.now() - started > 75) return false
    for (const name of readdirSync(dir)) {
      if (++entries > 4000 || Date.now() - started > 75) return false
      const p = join(dir, name)
      if (sensitive(p)) return false
      const st = lstatSync(p)
      if (st.isSymbolicLink() || st.dev !== t.root.dev || (!st.isFile() && !st.isDirectory()) || (st.isFile() && st.nlink > 1)) return false
      accessSync(p, constants.R_OK | (st.isDirectory() ? constants.X_OK : 0))
      if (st.isDirectory() && !walk(p, depth + 1)) return false
    }
    return true
  }
  return walk(t.real, 0)
}

function only(i: Record<string, unknown>, keys: string[]): boolean {
  return Object.getOwnPropertySymbols(i).length === 0 && Object.keys(i).every((k) => keys.includes(k))
}
const text = (v: unknown, max = 8192): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00\r\n]/.test(v)
const optionalInt = (v: unknown, min: number, max: number) => v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max)
const optionalBool = (v: unknown) => v === undefined || typeof v === 'boolean'
function safePattern(v: unknown): v is string {
  return text(v, 1024) && !/[\\:{}\[\]()!+@|<>]/.test(v) && !v.startsWith('/') && !v.startsWith('~') && !v.startsWith('-') &&
    !v.split('/').some((s) => s === '..')
}

/** queryConfirm 专用。read 仅代表当前元数据检查通过，不是任意命令只读认证。
 * scope 只能由客户端提供；参数无法自报额外授权。文件访问仍有 TOCTOU，调用者应紧邻执行验证。
 * 无法验证一律 ask；deny 仅用于明确非法的文件路径（NUL / 控制字符）。
 */
export function classifyQueryTool(tool: string, input: Record<string, unknown>, scope: { cwd: string; attached: ReadonlyMap<string, boolean>; extraDir?: string }): 'read' | 'ask' | 'deny' {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !scope || !validPath(scope.cwd) || !isAbsolute(scope.cwd)) return 'ask'
    // 服务工具只读取客户端内存中的当前项目记录；其执行端必须继续验证项目归属。
    if (tool === 'mcp__deskcode__service_list') return only(input, []) ? 'read' : 'ask'
    if (tool === 'mcp__deskcode__service_logs') {
      return only(input, ['service', 'lines', 'errors_only']) && text(input.service, 200) && optionalInt(input.lines, 1, 500) && optionalBool(input.errors_only) ? 'read' : 'ask'
    }
    // 普通 Git 命令与未实现的 git_diff / git_log 均走未知工具分支；已有 diff 文本可用 Read。
    let raw: unknown
    let kind: 'file' | 'directory' | 'either'
    if (tool === 'Read') {
      if (!only(input, ['file_path', 'offset', 'limit', 'pages', 'allow_large']) || !optionalInt(input.offset, 1, 1_000_000_000) ||
          !optionalInt(input.limit, 1, 1_000_000_000) || !optionalBool(input.allow_large) ||
          (input.pages !== undefined && (!text(input.pages, 100) || !/^\d+(?:-\d+)?$/.test(input.pages)))) return 'ask'
      raw = input.file_path; kind = 'file'
    } else if (tool === 'NotebookRead') {
      if (!only(input, ['notebook_path', 'cell_id']) || (input.cell_id !== undefined && !text(input.cell_id, 200))) return 'ask'
      raw = input.notebook_path; kind = 'file'
    } else if (tool === 'Glob') {
      if (!only(input, ['pattern', 'path']) || !safePattern(input.pattern)) return 'ask'
      raw = input.path === undefined ? scope.cwd : input.path; kind = 'directory'
    } else if (tool === 'Grep') {
      if (!only(input, ['pattern', 'path', 'glob', 'output_mode', '-A', '-B', '-C', 'context', '-n', '-i', '-o', 'type', 'head_limit', 'offset', 'multiline']) ||
          !text(input.pattern) || input.pattern.startsWith('-') ||
          (input.glob !== undefined && !safePattern(input.glob)) ||
          (input.type !== undefined && (!text(input.type, 40) || !/^[a-zA-Z0-9_-]+$/.test(input.type) || input.type.startsWith('-'))) ||
          (input.output_mode !== undefined && (typeof input.output_mode !== 'string' || !['content', 'files_with_matches', 'count'].includes(input.output_mode))) ||
          !['-A', '-B', '-C', 'context', 'head_limit', 'offset'].every((k) => optionalInt(input[k], 0, 1_000_000)) ||
          !['-n', '-i', '-o', 'multiline'].every((k) => optionalBool(input[k]))) return 'ask'
      raw = input.path === undefined ? scope.cwd : input.path; kind = 'either'
    } else if (tool === 'LS') {
      if (!only(input, ['path', 'ignore']) || (input.ignore !== undefined && (!Array.isArray(input.ignore) || !input.ignore.every(safePattern)))) return 'ask'
      raw = input.path === undefined ? scope.cwd : input.path; kind = 'directory'
    } else {
      // Write / Shell / 网络 / 脚本 / TaskOutput / 全部外部 MCP 都询问，绝不按命令前缀或 annotation 放行。
      return 'ask'
    }
    if (typeof raw === 'string' && /[\x00-\x1f\x7f]/.test(raw)) return 'deny'
    const t = targetOf(raw, scope.cwd, rootsOf(scope))
    if (!t || (kind === 'file' && t.dir) || (kind === 'directory' && !t.dir)) return 'ask'
    if (tool === 'Glob') {
      // src/**/*.ts 只需检查 src，不因为无关的 .git / node_modules 阻塞查询。
      // 这是工具明确模式中的固定路径，不是对 ignore 行为的猜测；通配符后的树仍完整验证。
      const pattern = input.pattern as string
      const segments = pattern.split('/')
      const wildcard = segments.findIndex((s) => /[*?]/.test(s))
      const prefix = (wildcard < 0 ? segments : segments.slice(0, wildcard)).join('/')
      if (prefix) {
        const narrowed = targetOf(join(t.path, prefix), scope.cwd, [t.root])
        if (!narrowed || !inside(narrowed.path, t.path) || !inside(narrowed.real, t.real)) return 'ask'
        return safeTree(narrowed) ? 'read' : 'ask'
      }
    }
    return kind === 'file' || safeTree(t) ? 'read' : 'ask'
  } catch {
    return 'ask'
  }
}
