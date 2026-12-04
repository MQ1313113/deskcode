import { spawn } from 'node:child_process'
import { accessSync, constants, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, win32 } from 'node:path'
import { chatEnvironment, resolveChatProgram } from './chatProgram'

export interface ClaudeProgram { executable: string; args: string[] }

const CACHE_MS = 30_000
const OUTPUT_LIMIT = 4096
const TOTAL_TIMEOUT_MS = 16_000
const PROBE_TIMEOUT_MS = 6000
let cached: { program: ClaudeProgram; until: number } | undefined
let pending: Promise<ClaudeProgram> | undefined
let generation = 0
const copy = (program: ClaudeProgram): ClaudeProgram => ({ executable: program.executable, args: [...program.args] })

/** Keep native routing/credentials inherited; exclude cwd even for an env-node shebang. */
export function claudeEnvironment(program?: string, cwd?: string): Record<string, string> {
  const env = chatEnvironment(program)
  // An installed Node-backed command can otherwise load unrelated code even
  // for --version. These interpreter controls are not provider credentials.
  for (const name of Object.keys(env)) {
    if (/^(?:NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|ZDOTDIR|LD_PRELOAD|LD_AUDIT|DYLD_INSERT_LIBRARIES|ELECTRON_RUN_AS_NODE)$/i.test(name)) delete env[name]
  }
  const p = process.platform === 'win32' ? win32 : { isAbsolute, delimiter: ':' }
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'PATH'
  const canonical = (directory: string) => { try { return realpathSync(directory) } catch { return directory } }
  const excluded = new Set([canonical(process.cwd()), ...(cwd ? [canonical(cwd)] : [])])
  env[key] = (env[key] || '').split(p.delimiter).filter((directory) => directory && p.isAbsolute(directory) && !excluded.has(canonical(directory))).join(p.delimiter)
  return env
}

/** Explicit user retry/install/update may bypass even the short successful cache. */
export function invalidateClaudeDiscovery(): void {
  generation++
  cached = undefined
  pending = undefined
}

/** An exact, single-line vendor marker; arbitrary tools saying just “claude” are not accepted. */
export function isClaudeVersion(output: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)? \(Claude Code\)(?:\r?\n)?$/.test(output)
}

function probeVersion(program: ClaudeProgram, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    let done = false
    let size = 0
    const chunks: Buffer[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (valid: boolean) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve(valid)
    }
    try {
      child = spawn(program.executable, [...program.args, '--version'], {
        cwd: dirname(program.executable), env: claudeEnvironment(program.executable),
        shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch { finish(false); return }
    const abort = () => {
      try {
        if (process.platform !== 'win32' && child.pid && child.pid > 0) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch { try { child.kill('SIGKILL') } catch { /* already exited */ } }
      finish(false)
    }
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (done) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > OUTPUT_LIMIT) { abort(); return }
      chunks.push(bytes)
    })
    // Metadata must be stdout only. Do not expose arbitrary stderr (possibly secrets).
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (done) return
      size += Buffer.byteLength(chunk)
      if (size > OUTPUT_LIMIT) abort()
    })
    child.once('error', () => finish(false))
    child.once('close', (code, signal) => finish(code === 0 && !signal && isClaudeVersion(Buffer.concat(chunks).toString('utf8'))))
    timer = setTimeout(abort, timeout)
  })
}

function candidatePaths(): string[] {
  const p = process.platform === 'win32' ? win32 : { isAbsolute, join, delimiter: ':' }
  const env = claudeEnvironment()
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'PATH'
  const home = homedir()
  const directories = [
    ...(env[key] || '').split(p.delimiter),
    p.join(home, '.local', 'bin'), p.join(home, '.volta', 'bin'), p.join(home, '.npm-global', 'bin'),
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])
  ]
  let cwd: string
  try { cwd = realpathSync(process.cwd()) } catch { cwd = process.cwd() }
  const seen = new Set<string>()
  const result: string[] = []
  for (const directory of directories) {
    if (!directory || !p.isAbsolute(directory) || /[\u0000-\u001f\u007f-\u009f]/.test(directory)) continue
    let canonical: string
    try { canonical = realpathSync(directory) } catch { continue }
    // Never search '.', a relative PATH component, or an absolute alias of cwd.
    if (canonical === cwd || seen.has(canonical)) continue
    seen.add(canonical)
    const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']
    result.push(...names.map((name) => p.join(directory, name)))
    if (seen.size >= 64) break
  }
  return result
}

async function discoverUncached(): Promise<ClaudeProgram> {
  const deadline = Date.now() + TOTAL_TIMEOUT_MS
  const seen = new Set<string>()
  const directoryOf = process.platform === 'win32' ? win32.dirname : dirname
  let cwd = process.cwd()
  try { cwd = realpathSync(cwd) } catch { /* cwd may have been removed */ }
  for (const candidate of candidatePaths()) {
    if (Date.now() >= deadline) break
    let program: ClaudeProgram
    try { program = resolveChatProgram({ executable: candidate, args: [] }) } catch { continue }
    // A plausible installation symlink must not secretly target a cwd-local binary
    // (or the cwd-local JS entry of a translated npm shim).
    if ([program.executable, ...program.args.slice(0, 1)].some((file) => directoryOf(file) === cwd)) continue
    const key = JSON.stringify([program.executable, program.args])
    if (seen.has(key)) continue
    seen.add(key)
    if (await probeVersion(program, Math.max(1, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now())))) return program
  }
  throw new Error('未找到已验证的本机 Claude Code。请先安装 Claude Code，再点击重试；DeskCode 不运行登录 shell，也不搜索当前项目目录。')
}

/** No prompt, model request, shell, profile, credential read, or negative cache. */
export async function discoverClaude(): Promise<ClaudeProgram> {
  if (cached && cached.until > Date.now()) {
    try {
      accessSync(cached.program.executable, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
      return copy(cached.program)
    } catch { cached = undefined }
  }
  if (!pending) {
    const epoch = generation
    const work = discoverUncached().then((program) => {
      if (generation === epoch) cached = { program: copy(program), until: Date.now() + CACHE_MS }
      return program
    })
    pending = work
    // Only clear this flight, not a newer explicit retry. Both outcomes are handled.
    void work.then(() => { if (pending === work) pending = undefined }, () => { if (pending === work) pending = undefined })
  }
  return copy(await pending)
}

export async function detectClaude(): Promise<{ available: boolean; message: string }> {
  try {
    await discoverClaude()
    return { available: true, message: '已找到本机 Claude Code，将使用它现有的账号或供应商配置。' }
  } catch {
    return { available: false, message: '没有检测到可直接运行的 Claude Code。若已经安装，点击「重新检测」；若仅设置了终端别名，需要先安装实际程序。' }
  }
}
