import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { decryptSecret, getSettings } from './store'
import { resolveConnectionConfig, type ConnectionConfig } from './connection-config'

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
        const seen = new Set<string>()
        for (const line of out.slice(idx + marker.length).split('\n')) {
          const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
          if (m && !['_', 'SHLVL', 'PWD', 'OLDPWD', 'TERM', 'ELECTRON_RUN_AS_NODE'].includes(m[1])) { base[m[1]] = m[2]; seen.add(m[1]) }
        }
        // 登录 shell 显式 unset 的连接变量不能从 GUI 进程的旧快照复活。
        for (const key of Object.keys(base)) if (/^(ANTHROPIC_|CLAUDE_|AWS_|AZURE_|GOOGLE_|DISABLE_)|^(https?_proxy|all_proxy|no_proxy)$/i.test(key) && !seen.has(key)) delete base[key]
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

/** 客户端覆盖只在显式自定义模式生效；保留旧值但不混入跟随模式。 */
export function clientConnectionOverrides(): Record<string, string> {
  const s = getSettings()
  const custom = s.connectionMode === 'custom' || (!s.connectionMode && !!(s.apiBaseUrl || s.apiKeyEnc || s.extraEnv))
  if (!custom) return {}
  const env: Record<string, string> = {}
  if (s.apiBaseUrl) env.ANTHROPIC_BASE_URL = s.apiBaseUrl
  const secret = decryptSecret(s.apiKeyEnc)
  if (secret) {
    // 覆盖整个凭据组，避免与终端的另一类型凭据混用。
    env.ANTHROPIC_API_KEY = s.apiKeyKind === 'authToken' ? '' : secret
    env.ANTHROPIC_AUTH_TOKEN = s.apiKeyKind === 'authToken' ? secret : ''
  }
  for (const line of s.extraEnv.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && !line.trim().startsWith('#')) env[m[1]] = m[2]
  }
  return env
}

/** 仅装配启动环境；不调用模型、认证或网络接口。 */
export async function buildSpawnEnv(force = false): Promise<Record<string, string>> {
  const env = { ...(await loadShellEnv(force)), ...clientConnectionOverrides() }
  const s = getSettings()
  if (s.proxy) for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) env[key] = s.proxy
  if (isWin && !env.CLAUDE_CODE_GIT_BASH_PATH) {
    const gb = findGitBash()
    if (gb) env.CLAUDE_CODE_GIT_BASH_PATH = gb
  }
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'deskcode/0.1.0'
  Object.assign(env, NONESSENTIAL_OFF)
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

export const NONESSENTIAL_OFF = {
  DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1'
}

/** 环境页、能力缓存与真实运行使用同一个只读快照。 */
export function resolveSpawnConnection(base: Record<string, string>, cwd?: string): ConnectionConfig {
  const overrides = clientConnectionOverrides()
  const s = getSettings()
  if (s.proxy) for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) overrides[key] = s.proxy
  Object.assign(overrides, NONESSENTIAL_OFF)
  const connection = resolveConnectionConfig(base, cwd, overrides)
  connection.fingerprint = createHash('sha256').update(JSON.stringify([s.connectionMode || 'follow', connection.fingerprint])).digest('hex')
  return connection
}
export async function resolveClaudeConnection(cwd?: string, force = false): Promise<ConnectionConfig> {
  return resolveSpawnConnection(await buildSpawnEnv(force), cwd)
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

/** 只检查本地配置是否存在，不运行 auth status，也不执行 apiKeyHelper。 */
export async function getAuthStatus(_claudePath?: string, cwd?: string): Promise<AuthStatus> {
  const config = await resolveClaudeConnection(cwd)
  if (config.credential === 'conflict') return { loggedIn: false, method: 'conflict', detail: '检测到多种凭据同时配置，请在本机 Claude / CC Switch 中确认；未验证服务可用性' }
  if (config.credential === 'configured' || config.cloud || config.oauthConfigured || config.apiKeyHelper) {
    return { loggedIn: true, method: config.authMethod, detail: '本地凭据已配置，未验证密钥或服务可用性' }
  }
  return { loggedIn: false, method: 'none', detail: '未能从本地文件确认凭据；系统钥匙串中的登录状态无法在此验证，请沿用本机 Claude 配置' }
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
