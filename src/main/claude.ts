import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { decryptSecret, getSettings } from './store'

const isWin = process.platform === 'win32'
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const BLOCKED_ENV = /^(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|ZDOTDIR|LD_PRELOAD|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE)$/i
const RUNTIMES = /^(?:sh|bash|zsh|fish|dash|ash|ksh|cmd|powershell|pwsh|env|npm|npx|pnpm|yarn|node|nodejs|python\d*|ruby|perl|sudo|su|doas|ssh|wsl|osascript)(?:\.(?:exe|com|cmd|bat))?$/i
const canonical = (p: string) => { try { return realpathSync(p) } catch { return p } }
function inside(file: string, directory: string): boolean { const rel = relative(directory, file); return !rel || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel)) }
function projectLocal(file: string, directory: string): boolean {
  if (directory === dirname(directory) || directory === canonical(homedir())) return file === directory || dirname(file) === directory
  return inside(file, directory)
}
const neutralCwd = () => { try { return statSync(homedir()).isDirectory() ? homedir() : dirname(process.execPath) } catch { return dirname(process.execPath) } }
function nvmBins(home: string, env: Record<string, string>): string[] {
  const roots = [join(home, '.nvm', 'versions', 'node')]
  if (env.NVM_DIR && isAbsolute(env.NVM_DIR) && !CONTROL.test(env.NVM_DIR)) roots.push(join(env.NVM_DIR, 'versions', 'node'))
  const bins: string[] = []
  for (const root of [...new Set(roots)]) {
    try { for (const version of readdirSync(root).filter((v) => /^v\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).slice(0, 16)) bins.push(join(root, version, 'bin')) } catch { /* no NVM installation */ }
  }
  return bins
}
/** Historical name retained for 0.3.7 callers. Never invokes a shell or reads shell startup files. */
export async function loadShellEnv(_force = false): Promise<Record<string, string>> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string' && !BLOCKED_ENV.test(key)) env[key] = value
  const home = homedir()
  const key = isWin ? Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path' : 'PATH'
  const extra = isWin
    ? [join(home, '.local', 'bin'), join(home, '.volta', 'bin'), ...(env.APPDATA && isAbsolute(env.APPDATA) ? [join(env.APPDATA, 'npm')] : []), ...(env.LOCALAPPDATA && isAbsolute(env.LOCALAPPDATA) ? [join(env.LOCALAPPDATA, 'Programs', 'claude')] : []), 'C:\\Program Files\\Git\\cmd', 'C:\\Program Files\\Git\\bin']
    : [...nvmBins(home, env), join(home, '.volta', 'bin'), join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
  env[key] = safePath([...(env[key] || '').split(delimiter), ...extra]).join(delimiter)
  return env
}
function safePath(paths: string[], cwd?: string): string[] {
  const excluded = [canonical(process.cwd()), ...(cwd ? [canonical(cwd)] : [])]
  const seen = new Set<string>()
  return paths.filter((p) => {
    if (!p || !isAbsolute(p) || CONTROL.test(p)) return false
    const real = canonical(p)
    // Exclude project-local PATH entries, including node_modules/.bin and symlink aliases.
    if (excluded.some((dir) => projectLocal(real, dir)) || seen.has(real)) return false
    seen.add(real); return true
  }).slice(0, 96)
}
export function invalidateShellEnv(): void { /* no shell or stale credential/environment cache */ }
/** Only explicit settings in this isolated app and inherited CLI configuration are passed through. */
export async function buildSpawnEnv(cwd?: string, program?: string): Promise<Record<string, string>> {
  const env = { ...(await loadShellEnv()) }
  const s = getSettings()
  if (s.apiBaseUrl) env.ANTHROPIC_BASE_URL = s.apiBaseUrl
  const secret = decryptSecret(s.apiKeyEnc)
  if (secret) {
    delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN
    env[s.apiKeyKind === 'authToken' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'] = secret
  }
  if (s.proxy) for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) env[key] = s.proxy
  for (const line of (s.extraEnv || '').split('\n')) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (match && !line.trim().startsWith('#') && !BLOCKED_ENV.test(match[1])) env[match[1]] = match[2]
  }
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || (isWin ? 'Path' : 'PATH')
  // Preserve the Node paired with an NVM-installed CLI rather than finding an unrelated project Node.
  const nvm = nvmBins(homedir(), env)
  const matching = program ? nvm.find((bin) => inside(canonical(program), dirname(bin))) : undefined
  env[key] = safePath([...(matching ? [matching] : []), ...(env[key] || '').split(delimiter)], cwd).join(delimiter)
  for (const name of Object.keys(env)) if (BLOCKED_ENV.test(name)) delete env[name]
  if (isWin && !env.CLAUDE_CODE_GIT_BASH_PATH) { const bash = findGitBash(); if (bash) env.CLAUDE_CODE_GIT_BASH_PATH = bash }
  return env
}
export function findGitBash(): string | null {
  const candidates = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']
  if (process.env.LOCALAPPDATA && isAbsolute(process.env.LOCALAPPDATA)) candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'))
  return candidates.find(isFile) ?? null
}
export function run(cmd: string, args: string[], opts: { env?: Record<string, string>; timeout?: number; cwd?: string; maxOutput?: number } = {}): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let stdout = ''; let stderr = ''; let size = 0; let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let child: ReturnType<typeof spawn>
    const finish = (code: number | null, error?: string) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ code, stdout, stderr, ...(error ? { error } : {}) }) }
    const abort = (error: string) => {
      try { if (!isWin && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* exited */ } }
      finish(null, error)
    }
    try { child = spawn(cmd, args, { env: opts.env, cwd: opts.cwd ?? neutralCwd(), windowsHide: true, shell: false, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch { finish(null, 'spawn_failed'); return }
    const feed = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > (opts.maxOutput ?? 2 * 1024 * 1024)) { abort('output_limit'); return }
      if (stream === 'stdout') stdout += chunk.toString(); else stderr += chunk.toString()
    }
    child.stdout?.on('data', feed('stdout')); child.stderr?.on('data', feed('stderr'))
    child.once('error', () => finish(null, 'spawn_failed'))
    child.once('close', (code, signal) => finish(signal ? null : code, signal ? 'terminated' : undefined))
    timer = setTimeout(() => abort('timeout'), opts.timeout ?? 15000)
  })
}
export interface ClaudeLocation { path: string; version: string; source: 'custom' | 'system' }
function isFile(path: string): boolean { try { return statSync(path).isFile() } catch { return false } }
function smallText(path: string, max: number): string {
  const st = lstatSync(path)
  if (!st.isFile() || st.isSymbolicLink() || st.size > max) throw new Error('Unsafe installation metadata')
  return readFileSync(path, 'utf8')
}
/** Exact modern npm cmd-shim template. Read as metadata, NEVER execute cmd.exe/.cmd/.bat. */
export function officialNpmShimTarget(source: string): string | null {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
  const template = /^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT \/b\n:start\nSETLOCAL\nCALL :find_dp0\n\nIF EXIST "%dp0%\\node\.exe" \(\n  SET "_prog=%dp0%\\node\.exe"\n\) ELSE \(\n  SET "_prog=node"\n  SET PATHEXT=%PATHEXT:;\.JS;=;%\n\)\n\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" {1,2}"%dp0%\\(node_modules\\@anthropic-ai\\claude-code\\[^"%\n]+\.(?:js|cjs|mjs))" %\*$/i
  const match = template.exec(text)
  return match && !/(?:^|\\)\.\.(?:\\|$)|[&|<>^!\u0000-\u001f]/.test(match[1]) ? match[1] : null
}
function npmEntry(shim: string): string | null {
  if (!isWin || !/\.cmd$/i.test(shim)) return null
  const target = officialNpmShimTarget(smallText(shim, 16 * 1024))
  if (!target) return null
  const root = join(dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code')
  const entry = realpathSync(join(dirname(shim), ...target.split('\\')))
  const manifest = JSON.parse(smallText(join(root, 'package.json'), 256 * 1024))
  const declared = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.claude
  if (manifest.name !== '@anthropic-ai/claude-code' || typeof declared !== 'string' || !inside(entry, realpathSync(root)) || realpathSync(join(root, declared)) !== entry) return null
  return entry
}
function officialNodeEntry(file: string): boolean {
  let directory = dirname(file)
  for (let depth = 0; depth < 8; depth++) {
    if (basename(directory) === 'claude-code' && basename(dirname(directory)) === '@anthropic-ai') {
      try {
        const manifest = JSON.parse(smallText(join(directory, 'package.json'), 256 * 1024))
        const declared = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.claude
        return manifest.name === '@anthropic-ai/claude-code' && typeof declared === 'string' && !isAbsolute(declared) && !declared.split(/[\\/]/).includes('..') && realpathSync(join(directory, declared)) === file
      } catch { return false }
    }
    const parent = dirname(directory); if (parent === directory) break; directory = parent
  }
  return false
}
/** Resolve only a real executable or Node CLI entry; no aliases, functions, shell wrappers or SDK bundles. */
export function resolveClaudeCandidate(candidate: string, explicit = false, taskCwd?: string): string | null {
  if (!isAbsolute(candidate) || CONTROL.test(candidate) || /\.(?:bat|ps1|sh)$/i.test(candidate)) return null
  try {
    let file = realpathSync(candidate)
    if (/\.cmd$/i.test(file)) { const entry = npmEntry(file); if (!entry) return null; file = entry }
    if (!isFile(file) || RUNTIMES.test(basename(file)) || /(?:^|[/\\])claude-agent-sdk(?:-|[/\\])/.test(file)) return null
    if (!explicit && projectLocal(file, canonical(process.cwd()))) return null
    if (!explicit && taskCwd && projectLocal(file, canonical(taskCwd))) return null
    accessSync(file, isWin || /\.(?:js|cjs|mjs)$/i.test(file) ? constants.R_OK : constants.X_OK)
    const fd = openSync(file, 'r')
    let first = ''; let magic = ''
    try { const head = Buffer.alloc(512); const length = readSync(fd, head, 0, head.length, 0); first = head.subarray(0, length).toString('utf8').split(/\r?\n/, 1)[0]; magic = head.subarray(0, 4).toString('hex') } finally { closeSync(fd) }
    if (/^#!.*\b(?:sh|bash|zsh|fish|dash|ash|ksh|pwsh)(?:\s|$)/i.test(first)) return null
    if (/^#!/.test(first) && !/\bnode(?:js)?(?:\s|$)/.test(first)) return null
    const nodeEntry = /\.(?:js|cjs|mjs)$/i.test(file) || /^#!.*\bnode(?:js)?(?:\s|$)/.test(first)
    const native = /^(?:7f454c46|cffaedfe|cefaedfe|feedfacf|feedface|cafebabe|bebafeca|cafebabf|bfbafeca)/.test(magic) || /^4d5a/.test(magic)
    if (!nodeEntry && !native) return null // execvp can otherwise fall back to /bin/sh even with shell:false.
    if (nodeEntry && !explicit && !officialNodeEntry(file)) return null
    return file
  } catch { return null }
}
export function isClaudeVersion(output: string): boolean { return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)? \(Claude Code\)(?:\r?\n)?$/.test(output) }
export async function probeVersion(path: string, env?: Record<string, string>, timeout = 6000): Promise<string | null> {
  const candidate = resolveClaudeCandidate(path, true)
  if (!candidate) return null
  const childEnv = { ...(env ?? await loadShellEnv()) }
  for (const key of Object.keys(childEnv)) if (BLOCKED_ENV.test(key)) delete childEnv[key]
  const pathKey = Object.keys(childEnv).find((k) => k.toLowerCase() === 'path') || 'PATH'
  const matching = nvmBins(homedir(), childEnv).find((bin) => inside(candidate, dirname(bin)))
  childEnv[pathKey] = safePath([...(matching ? [matching] : []), ...(childEnv[pathKey] || '').split(delimiter)]).join(delimiter)
  const isJs = /\.(?:js|mjs|cjs)$/i.test(candidate)
  const result = isJs
    ? await run(process.execPath, [candidate, '--version'], { env: { ...childEnv, ELECTRON_RUN_AS_NODE: '1' }, cwd: dirname(candidate), timeout, maxOutput: 4096 })
    : await run(candidate, ['--version'], { env: childEnv, cwd: dirname(candidate), timeout, maxOutput: 4096 })
  return result.code === 0 && !result.error && isClaudeVersion(result.stdout) ? result.stdout.match(/^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)![1] : null
}
let locCache: { loc: ClaudeLocation; until: number; custom: string } | undefined
let pending: Promise<ClaudeLocation | null> | undefined
let generation = 0
export function invalidateClaudeCache(): void { generation++; locCache = undefined; pending = undefined }
export async function findClaude(force = false, taskCwd?: string): Promise<ClaudeLocation | null> {
  if (force) invalidateClaudeCache()
  const custom = getSettings().claudePath || ''
  if (locCache && locCache.until > Date.now() && locCache.custom === custom && isFile(locCache.loc.path) && (custom || !taskCwd || !projectLocal(locCache.loc.path, canonical(taskCwd)))) return { ...locCache.loc }
  // Cwd-scoped discovery must never reuse an in-flight result for another project's scope.
  if (pending && !taskCwd) return pending
  const epoch = generation
  const work = (async () => {
    const env = await loadShellEnv()
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const candidates: { path: string; source: ClaudeLocation['source'] }[] = []
    // An explicit path is authoritative; invalid paths never silently fall back to another account/installation.
    if (custom) candidates.push({ path: custom, source: 'custom' })
    else for (const directory of safePath((env[key] || '').split(delimiter), taskCwd)) for (const name of isWin ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']) candidates.push({ path: join(directory, name), source: 'system' })
    const seen = new Set<string>(); const deadline = Date.now() + 16_000
    for (const candidate of candidates) {
      if (Date.now() >= deadline) break
      const path = resolveClaudeCandidate(candidate.path, candidate.source === 'custom', taskCwd)
      if (!path || seen.has(path)) continue
      seen.add(path)
      const version = await probeVersion(path, env, Math.max(1, Math.min(6000, deadline - Date.now())))
      if (version) {
        const loc: ClaudeLocation = { path, version, source: candidate.source }
        if (epoch === generation) locCache = { loc, until: Date.now() + 30_000, custom }
        return { ...loc }
      }
    }
    return null // No negative cache: installing a real CLI then retrying works immediately.
  })()
  if (!taskCwd) pending = work
  void work.then(() => { if (pending === work) pending = undefined }, () => { if (pending === work) pending = undefined })
  return work
}
export interface AuthStatus { loggedIn: boolean; method: string; detail: string; verified?: boolean; raw?: any }
/** Informational only: the installed CLI owns official OAuth AND CC Switch/provider configuration. */
export async function getAuthStatus(_claudePath: string): Promise<AuthStatus> {
  const env = await buildSpawnEnv()
  const base = env.ANTHROPIC_BASE_URL
  let customProvider = false
  if (base) { try { customProvider = new URL(base).hostname !== 'api.anthropic.com' } catch { customProvider = true } }
  if (customProvider || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY) return { loggedIn: false, verified: false, method: 'third_party', detail: '检测到显式网关 / 云供应商配置（可能由 CC Switch 管理）；账号状态未知，未验证凭据，不要求本应用额外登录。' }
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return { loggedIn: false, verified: false, method: env.ANTHROPIC_AUTH_TOKEN ? 'auth_token' : 'api_key', detail: '已向本机 CLI 传递显式环境凭据；账号状态未知，不读取官方账号文件，不验证凭据或额外登录。' }
  return { loggedIn: false, verified: false, method: 'cli_managed', detail: '账号状态未知，未执行登录检查。账号与供应商由本机 Claude Code 自行处理（包括 CC Switch 用户级配置）；本应用不读取凭据，也不预先要求登录。' }
}
/** Trust is local to this app. Never read ~/.claude.json or borrow trust from a terminal session. */
export function trustedByClaudeCode(_dir: string): boolean { return false }
