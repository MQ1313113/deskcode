import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { decryptSecret, getSettings } from './store'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

// ---------- 登录 shell 环境（Finder 启动的 GUI 应用拿不到终端里的 PATH / 代理 / API Key） ----------
let shellEnvCache: Record<string, string> | null = null

export async function loadShellEnv(force = false): Promise<Record<string, string>> {
  if (shellEnvCache && !force) return shellEnvCache
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') base[k] = v

  if (!isWin) {
    const shell = process.env.SHELL || (isMac ? '/bin/zsh' : '/bin/bash')
    const marker = '__DESKCODE_ENV_BEGIN__'
    try {
      const out = await new Promise<string>((resolve, reject) => {
        execFile(shell, ['-ilc', `echo ${marker}; env`], { timeout: 6000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, TERM: 'dumb' } }, (err, stdout) => {
          if (err && !stdout) reject(err)
          else resolve(stdout)
        })
      })
      const idx = out.indexOf(marker)
      if (idx >= 0) {
        for (const line of out.slice(idx + marker.length).split('\n')) {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
          if (m && !['_', 'SHLVL', 'PWD', 'OLDPWD', 'TERM', 'ELECTRON_RUN_AS_NODE'].includes(m[1])) base[m[1]] = m[2]
        }
      }
    } catch (e) {
      console.warn('[shellenv] 读取登录 shell 环境失败，使用默认 PATH', e)
    }
    // 兜底：补齐常见目录
    const extra = [join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    const cur = (base.PATH || '').split(delimiter).filter(Boolean)
    for (const e of extra) if (!cur.includes(e)) cur.push(e)
    base.PATH = cur.join(delimiter)
  } else {
    const extra = [join(homedir(), '.local', 'bin'), join(process.env.APPDATA || '', 'npm'), 'C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin']
    const key = Object.keys(base).find((k) => k.toLowerCase() === 'path') || 'Path'
    const cur = (base[key] || '').split(delimiter).filter(Boolean)
    for (const e of extra) if (e && !cur.includes(e)) cur.push(e)
    base[key] = cur.join(delimiter)
  }
  shellEnvCache = base
  return base
}

export function invalidateShellEnv() {
  shellEnvCache = null
}

/** 组合启动 claude 时使用的环境变量：登录 shell 环境 + 客户端设置 */
export async function buildSpawnEnv(): Promise<Record<string, string>> {
  const env = { ...(await loadShellEnv()) }
  const s = getSettings()
  if (s.apiBaseUrl) env.ANTHROPIC_BASE_URL = s.apiBaseUrl
  const secret = decryptSecret(s.apiKeyEnc)
  if (secret) {
    if (s.apiKeyKind === 'authToken') env.ANTHROPIC_AUTH_TOKEN = secret
    else env.ANTHROPIC_API_KEY = secret
  }
  if (s.proxy) {
    env.HTTPS_PROXY = s.proxy
    env.HTTP_PROXY = s.proxy
    env.https_proxy = s.proxy
    env.http_proxy = s.proxy
  }
  for (const line of s.extraEnv.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line)
    if (m && !line.trim().startsWith('#')) env[m[1]] = m[2]
  }
  // Windows：找到 Git Bash 则告知 Claude Code
  if (isWin && !env.CLAUDE_CODE_GIT_BASH_PATH) {
    const gb = findGitBash()
    if (gb) env.CLAUDE_CODE_GIT_BASH_PATH = gb
  }
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'deskcode/0.1.0'
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

export function findGitBash(): string | null {
  const cands = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')
  ]
  return cands.find((c) => existsSync(c)) ?? null
}

// ---------- 执行外部命令 ----------
export function run(cmd: string, args: string[], opts: { env?: Record<string, string>; timeout?: number; cwd?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let done = false
    const finish = (r: { code: number | null; error?: string }) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ...r, stdout, stderr })
    }
    let child
    try {
      child = spawn(cmd, args, { env: opts.env, cwd: opts.cwd, windowsHide: true, shell: false })
    } catch (e: any) {
      return resolve({ code: null, stdout: '', stderr: '', error: String(e?.message ?? e) })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finish({ code: null, error: 'timeout' })
    }, opts.timeout ?? 15000)
    child.stdout?.on('data', (d) => (stdout += d.toString()))
    child.stderr?.on('data', (d) => (stderr += d.toString()))
    child.on('error', (e) => finish({ code: null, error: e.message }))
    child.on('close', (code) => finish({ code }))
  })
}

// ---------- 定位 claude ----------
export interface ClaudeLocation {
  path: string
  version: string
  source: 'custom' | 'system' | 'bundled'
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

function whichInPath(name: string, pathVar: string): string[] {
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : ['']
  const out: string[] = []
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const p = join(dir, name + ext)
      if (isFile(p)) out.push(p)
    }
  }
  return out
}

/** Windows 下 npm 安装会得到 claude.cmd 包装脚本，尝试解析到真实可执行文件 */
function resolveNpmShim(p: string): string | null {
  if (!isWin || !/\.(cmd|bat)$/i.test(p)) return null
  try {
    const dir = join(p, '..')
    const pkg = join(dir, 'node_modules', '@anthropic-ai', 'claude-code')
    for (const rel of [join('bin', 'claude.exe'), 'cli.js']) {
      const c = join(pkg, rel)
      if (existsSync(c)) return c
    }
  } catch {
    /* ignore */
  }
  return null
}

function bundledCandidates(): string[] {
  const out: string[] = []
  const names = [`${process.platform}-${process.arch}`]
  if (process.platform === 'linux') names.push(`linux-${process.arch}-musl`)
  const exe = isWin ? 'claude.exe' : 'claude'
  const roots = [join(process.cwd(), 'node_modules', '@anthropic-ai'), join(__dirname, '..', '..', 'node_modules', '@anthropic-ai'), join(process.resourcesPath || '', 'app.asar.unpacked', 'node_modules', '@anthropic-ai')]
  for (const r of roots) for (const n of names) out.push(join(r, `claude-agent-sdk-${n}`, exe))
  return out
}

export async function probeVersion(path: string, env?: Record<string, string>): Promise<string | null> {
  const isJs = /\.(js|mjs|cjs)$/i.test(path)
  const r = isJs ? await run(process.execPath, [path, '--version'], { env: { ...(env ?? process.env), ELECTRON_RUN_AS_NODE: '1' } as any, timeout: 20000 }) : await run(path, ['--version'], { env, timeout: 20000 })
  const m = /(\d+\.\d+\.\d+)/.exec(r.stdout || r.stderr || '')
  return m ? m[1] : null
}

let locCache: { loc: ClaudeLocation | null; at: number } | null = null

export function invalidateClaudeCache() {
  locCache = null
}

export async function findClaude(force = false): Promise<ClaudeLocation | null> {
  if (!force && locCache && Date.now() - locCache.at < 60_000) return locCache.loc
  const env = await loadShellEnv()
  const pathVar = env.PATH || env.Path || ''
  const s = getSettings()
  const cands: { p: string; source: ClaudeLocation['source'] }[] = []
  if (s.claudePath) cands.push({ p: s.claudePath, source: 'custom' })
  for (const p of whichInPath('claude', pathVar)) cands.push({ p, source: 'system' })
  const home = homedir()
  const known = isWin
    ? [join(home, '.local', 'bin', 'claude.exe'), join(process.env.LOCALAPPDATA || '', 'Programs', 'claude', 'claude.exe'), join(process.env.APPDATA || '', 'npm', 'claude.cmd')]
    : [join(home, '.local', 'bin', 'claude'), join(home, '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  for (const p of known) if (isFile(p)) cands.push({ p, source: 'system' })
  for (const p of bundledCandidates()) if (isFile(p)) cands.push({ p, source: 'bundled' })

  const seen = new Set<string>()
  for (const c of cands) {
    let p = c.p
    const shim = resolveNpmShim(p)
    if (shim) p = shim
    if (seen.has(p)) continue
    seen.add(p)
    const version = await probeVersion(p, env)
    if (version) {
      const loc = { path: p, version, source: c.source }
      locCache = { loc, at: Date.now() }
      return loc
    }
  }
  locCache = { loc: null, at: Date.now() }
  return null
}

// ---------- 认证状态 ----------
export interface AuthStatus {
  loggedIn: boolean
  method: string // oauth / api_key / auth_token / third_party / none
  detail: string
  raw?: any
}

export async function getAuthStatus(claudePath: string): Promise<AuthStatus> {
  const env = await buildSpawnEnv()
  const hasCustom = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN)
  const third = env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY
  const isJs = /\.(js|mjs|cjs)$/i.test(claudePath)
  const r = isJs ? await run(process.execPath, [claudePath, 'auth', 'status'], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 20000 }) : await run(claudePath, ['auth', 'status'], { env, timeout: 20000 })
  let raw: any = null
  try {
    raw = JSON.parse(r.stdout)
  } catch {
    /* 老版本没有 JSON 输出 */
  }
  if (raw?.loggedIn) return { loggedIn: true, method: raw.authMethod ?? 'oauth', detail: describeAuth(raw), raw }
  if (hasCustom) return { loggedIn: true, method: env.ANTHROPIC_AUTH_TOKEN ? 'auth_token' : 'api_key', detail: env.ANTHROPIC_BASE_URL ? `使用 API 密钥 · 网关 ${env.ANTHROPIC_BASE_URL}` : '使用 API 密钥', raw }
  if (third) return { loggedIn: true, method: 'third_party', detail: '使用云厂商模型服务（Bedrock / Vertex / Foundry）', raw }
  // 兜底：读取 ~/.claude/settings.json 里的 env
  try {
    const sf = join(homedir(), '.claude', 'settings.json')
    if (existsSync(sf)) {
      const j = JSON.parse(readFileSync(sf, 'utf8'))
      const e = j?.env ?? {}
      if (e.ANTHROPIC_API_KEY || e.ANTHROPIC_AUTH_TOKEN) return { loggedIn: true, method: 'settings', detail: e.ANTHROPIC_BASE_URL ? `settings.json 中的密钥 · 网关 ${e.ANTHROPIC_BASE_URL}` : 'settings.json 中的密钥', raw }
      if (j?.apiKeyHelper) return { loggedIn: true, method: 'helper', detail: '使用 apiKeyHelper', raw }
    }
  } catch {
    /* ignore */
  }
  return { loggedIn: false, method: raw?.authMethod ?? 'none', detail: '尚未登录', raw }
}

function describeAuth(raw: any): string {
  const parts: string[] = []
  if (raw.authMethod) parts.push(String(raw.authMethod))
  if (raw.email) parts.push(raw.email)
  if (raw.subscriptionType) parts.push(raw.subscriptionType)
  if (raw.orgName) parts.push(raw.orgName)
  return parts.length ? `已登录 · ${parts.join(' · ')}` : '已登录'
}

/** ~/.claude.json 中记录的「已信任」目录（终端里点过 Yes, I trust this folder） */
export function trustedByClaudeCode(dir: string): boolean {
  try {
    const f = join(homedir(), '.claude.json')
    if (!existsSync(f)) return false
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const projects = j?.projects ?? {}
    // 目录自身或任意父目录被信任均可
    let cur = dir
    for (let i = 0; i < 64; i++) {
      if (projects[cur]?.hasTrustDialogAccepted) return true
      const parent = join(cur, '..')
      if (parent === cur) break
      cur = parent
    }
  } catch {
    /* ignore */
  }
  return false
}
