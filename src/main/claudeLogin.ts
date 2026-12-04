import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, win32 } from 'node:path'
import { resolveChatProgram } from './chatProgram'
import { claudeEnvironment, type ClaudeProgram } from './claudeDiscovery'

const LOGIN_TIMEOUT_MS = 180_000
const STATUS_TIMEOUT_MS = 3000
const OUTPUT_LIMIT = 64 * 1024
const STATUS_LIMIT = 8192
const LOGIN_LIMIT = '登录未完成。请确认默认浏览器能打开，再从聊天重试。若使用第三方网关，其 401 或凭据问题请在供应商配置中处理，不需要登录 DeskCode。'
type LoginDone = (success: boolean, message: string) => void
let activeLogin: { handle: { stop(): void }; callbacks: Set<LoginDone> } | undefined

/** A fixed informational destination only; never relay an OAuth URL/code from CLI output. */
export const CLAUDE_LOGIN_PAGE = 'https://claude.ai/login'

/** For a host-supplied browser opener: exact official HTTPS origin + documented path only. */
export function isOfficialClaudeLoginUrl(value: string): boolean {
  // Do not accept browser-normalized backslashes, encoded hosts, credentials or control bytes.
  if (value !== CLAUDE_LOGIN_PAGE) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'claude.ai' && !url.port && !url.username && !url.password && url.pathname === '/login' && !url.search && !url.hash
  } catch { return false }
}

function checkedProgram(program: ClaudeProgram, cwd: string): ClaudeProgram {
  const absolute = process.platform === 'win32' ? win32.isAbsolute : isAbsolute
  if (!program || !absolute(program.executable) || !absolute(cwd) || /[\u0000-\u001f\u007f-\u009f]/.test(cwd) || !statSync(cwd).isDirectory()) throw new Error('登录需要已发现的本机程序和绝对工作目录。')
  const resolved = resolveChatProgram(program)
  const directoryOf = process.platform === 'win32' ? win32.dirname : dirname
  const excluded = new Set([realpathSync(cwd), realpathSync(process.cwd())])
  if ([resolved.executable, ...resolved.args.slice(0, 1)].some((file) => excluded.has(directoryOf(file)))) throw new Error('不执行当前项目目录内的登录程序或脚本。')
  const name = win32.basename(basename(resolved.executable)).toLowerCase().replace(/\.exe$/, '')
  // The sole allowed prefix is a Node-backed npm JS entry. Never carry chat flags,
  // prompts, --print, --resume, --settings, --mcp-config, or billing modes into auth.
  if (resolved.args.length && (!/^(?:node|nodejs)$/.test(name) || resolved.args.length !== 1 || !absolute(resolved.args[0]) || !/\.(?:js|cjs|mjs)$/i.test(resolved.args[0]))) throw new Error('登录仅接受 Claude 程序本身或 Node + 已安装 JS 入口，不接受对话参数。')
  return resolved
}

function terminate(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid && child.pid > 0) process.kill(-child.pid, signal)
    else child.kill(signal)
  } catch { try { child.kill(signal) } catch { /* already gone */ } }
}

/**
 * UI integration: call ONCE, only after an explicit login-button gesture and genuine
 * auth-needed evidence. This does NOT detect/login on startup, send a task, replay a
 * failed task, or persist any output. onDone must not silently resend the task either.
 *
 * Verified with native Claude Code 2.1.335: `auth login --help` offers the default
 * subscription flow. We use precisely `auth login`, not --console (API billing),
 * setup-token, an OAuth URL scraped from output, or an invented CLI flag. The installed
 * official CLI owns automatic browser opening and its credential storage; DeskCode
 * does not open URLs emitted by a process. A CLI needing manual code entry must be
 * completed in its own terminal. No raw stdout/stderr reaches UI, history or disk.
 */
export function startClaudeLogin(program: ClaudeProgram, cwd: string, onDone: (success: boolean, message: string) => void): { stop(): void } {
  // Authentication is machine/account-scoped, not per chat. Double clicks or a second
  // chat join the same flow; neither can spawn another browser login in parallel.
  if (activeLogin) { activeLogin.callbacks.add(onDone); return activeLogin.handle }
  const callbacks = new Set<LoginDone>([onDone])
  let child: ReturnType<typeof spawn> | undefined
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined
  let size = 0
  const finish = (success: boolean, message: string) => {
    if (finished) return
    finished = true
    if (timer) clearTimeout(timer)
    if (activeLogin?.callbacks === callbacks) activeLogin = undefined
    // Never invoke callers inside a synchronous spawn/validation catch.
    for (const callback of callbacks) queueMicrotask(() => callback(success, message))
    callbacks.clear()
  }
  const abort = (message: string) => {
    if (finished) return
    if (child) {
      terminate(child, 'SIGTERM')
      const running = child
      killTimer = setTimeout(() => terminate(running, 'SIGKILL'), 1000)
      killTimer.unref()
    }
    finish(false, message)
  }
  const handle = { stop() { abort('已取消登录；没有重发对话任务。可再次点击登录重试。') } }
  activeLogin = { handle, callbacks }
  try {
    const resolved = checkedProgram(program, cwd)
    child = spawn(resolved.executable, [...resolved.args, 'auth', 'login'], {
      cwd, env: claudeEnvironment(resolved.executable, cwd), shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch { finish(false, LOGIN_LIMIT); return handle }
  const consume = (chunk: Buffer | string) => {
    if (finished) return
    size += Buffer.byteLength(chunk)
    // Count and discard; never accumulate, log or persist authorization URLs/codes.
    if (size > OUTPUT_LIMIT) abort(LOGIN_LIMIT)
  }
  child.stdout?.on('data', consume)
  child.stderr?.on('data', consume)
  child.once('error', () => abort(LOGIN_LIMIT))
  child.once('close', (code, signal) => {
    if (killTimer) clearTimeout(killTimer)
    if (finished) return
    if (code === 0 && !signal) finish(true, '本机 Claude 登录流程已完成。请自行再次发送消息；没有自动重发任务。若仍是网关 401，请检查本机供应商路由与凭据。')
    else finish(false, LOGIN_LIMIT)
  })
  timer = setTimeout(() => abort('登录等待超时，未重新发送消息。如果使用官方账号，请在聊天中重新开始，并在默认浏览器及时完成；如果使用第三方路由，请返回检查供应商配置。'), LOGIN_TIMEOUT_MS)
  return handle
}

export interface ClaudeAuthStatus {
  state: 'logged-in' | 'logged-out' | 'unknown'
  message: string
}

function inheritedProviderRoute(): boolean {
  // Only inspect routing/credential-presence metadata, never credential values or files.
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true
  if (['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some((key) => /^(?:1|true)$/i.test(process.env[key] || ''))) return true
  const base = process.env.ANTHROPIC_BASE_URL
  if (!base) return false
  try { return new URL(base).origin !== 'https://api.anthropic.com' } catch { return true }
}

/** Optional, on-demand evidence only. Never infer logout from a supplier HTTP 401. */
export async function getClaudeAuthStatus(program: ClaudeProgram, cwd: string): Promise<ClaudeAuthStatus> {
  const unknown: ClaudeAuthStatus = { state: 'unknown', message: '无法确认本机登录状态。供应商或网关的 401 不等于 Claude 未登录，请检查本机路由；DeskCode 不读取私有凭据。' }
  let resolved: ClaudeProgram
  try { resolved = checkedProgram(program, cwd) } catch { return unknown }
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let size = 0
    const stdout: Buffer[] = []
    const finish = (value: ClaudeAuthStatus) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      stdout.length = 0
      resolve(value)
    }
    try {
      child = spawn(resolved.executable, [...resolved.args, 'auth', 'status', '--json'], {
        cwd, env: claudeEnvironment(resolved.executable, cwd), shell: false, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch { finish(unknown); return }
    const abort = () => { terminate(child, 'SIGKILL'); finish(unknown) }
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (finished) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > STATUS_LIMIT) { abort(); return }
      stdout.push(bytes)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (finished) return
      size += Buffer.byteLength(chunk)
      if (size > STATUS_LIMIT) abort()
    })
    child.once('error', () => finish(unknown))
    child.once('close', (code, signal) => {
      if (finished) return
      // 2.1.335 returns exit 1 + loggedIn:false when not authenticated.
      if (signal || (code !== 0 && code !== 1)) { finish(unknown); return }
      try {
        const value: unknown = JSON.parse(Buffer.concat(stdout).toString('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) { finish(unknown); return }
        const { loggedIn, authMethod, apiProvider } = value as Record<string, unknown>
        if (loggedIn === true && code === 0) finish({ state: 'logged-in', message: '本机 Claude 报告已有凭据，不代表远端已接受。若返回 401，请检查供应商或网关配置。' })
        else if (loggedIn === false && authMethod === 'none' && apiProvider === 'firstParty' && !inheritedProviderRoute()) finish({ state: 'logged-out', message: '本机 Claude 未找到可用凭据。官方账号可在聊天中登录；如使用 CC Switch 等第三方路由，请检查其供应商配置。' })
        else finish(unknown)
      } catch { finish(unknown) }
    })
    timer = setTimeout(abort, STATUS_TIMEOUT_MS)
  })
}
