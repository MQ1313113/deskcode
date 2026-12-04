import { shell } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { oplog } from './oplog'
import { buildSpawnEnv, findClaude, findGitBash, getAuthStatus, invalidateClaudeCache, loadShellEnv, run } from './claude'
import { redactDeskHistoryText } from './classicHistoryStore'
import type { EnvCheckItem, EnvLogLine, EnvReport } from '@shared/types'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'
type LogFn = (l: EnvLogLine) => void

export async function detectGit(): Promise<{ ok: boolean; version?: string; detail: string }> {
  const env = await loadShellEnv()
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH'
  const candidates = (env[pathKey] || '').split(delimiter).filter(isAbsolute).map((directory) => join(directory, isWin ? 'git.exe' : 'git'))
  if (isMac) {
    // /usr/bin/git can trigger installation. Never invoke that shim without Xcode CLI tools.
    const xcode = await run('/usr/bin/xcode-select', ['-p'], { env, timeout: 4000, maxOutput: 4096 })
    if (xcode.code !== 0) { const index = candidates.indexOf('/usr/bin/git'); if (index >= 0) candidates.splice(index, 1) }
  }
  for (const candidate of [...new Set(candidates)].filter(existsSync).slice(0, 8)) {
    const result = await run(candidate, ['--version'], { env, timeout: 4000, maxOutput: 4096 })
    const version = /^git version ([\d.]+)/.exec(result.stdout)
    if (result.code === 0 && version) return { ok: true, version: version[1], detail: `Git ${version[1]}${isWin ? findGitBash() ? ' · 已找到 Git Bash' : ' · 未找到 Git Bash' : ''}` }
  }
  return { ok: false, detail: '未检测到可直接运行的 Git（不会自动安装）' }
}
/** Local checks only: no provider requests, account files or auth/status commands. */
export async function checkEnv(): Promise<EnvReport> {
  invalidateClaudeCache()
  const items: EnvCheckItem[] = []
  const supported = isMac || isWin || process.platform === 'linux'
  items.push({ id: 'system', title: '操作系统', status: supported ? 'ok' : 'warn', detail: `${process.platform} · ${process.arch} · 经典预览版`, fixable: false, required: false })
  const loc = await findClaude()
  items.push({ id: 'claude', title: 'Claude Code 引擎', status: loc ? 'ok' : 'missing', detail: loc ? `v${loc.version} · ${loc.source === 'custom' ? '明确指定路径' : '本机已安装'} · ${loc.path}` : '未找到已验证的本机 Claude Code。可在设置中指定真实程序绝对路径；不支持终端别名、项目脚本或 SDK 内置回退。', fixable: !loc, fixLabel: '安装指南', required: true })
  if (loc) {
    const auth = await getAuthStatus(loc.path)
    items.push({ id: 'auth', title: '账号 / 供应商（未验证）', status: 'warn', detail: auth.detail, fixable: false, required: false })
  } else items.push({ id: 'auth', title: '账号 / 供应商', status: 'warn', detail: '安装后由本机 CLI 自行处理账号与供应商；不要求在本应用重复登录。', fixable: false, required: false })
  const git = await detectGit()
  items.push({ id: 'git', title: 'Git', status: git.ok ? 'ok' : 'warn', detail: git.detail, fixable: !git.ok, fixLabel: '安装指南', required: false })
  items.push({ id: 'network', title: '网络连通', status: 'warn', detail: '未主动访问账号或供应商网络；真实任务发送时由 CLI 按现有配置连接。', fixable: false, required: false })
  return { platform: process.platform, arch: process.arch, supported, claudePath: loc?.path ?? null, claudeVersion: loc?.version ?? null, claudeSource: loc?.source ?? null, items, ready: !!loc, ts: Date.now() }
}
/** Legacy API, explicit user action only. Does not execute downloaded code or package managers. */
export async function installClaude(log: LogFn): Promise<boolean> {
  log({ stepId: 'claude', stream: 'info', text: '经典预览版不执行远程安装脚本。请按官方指南手动安装本机 Claude Code，然后点击重新检测。' })
  await shell.openExternal('https://code.claude.com/docs/en/setup')
  return false
}
export async function installGit(log: LogFn): Promise<boolean> {
  log({ stepId: 'git', stream: 'info', text: '请按 Git 官方指南自行安装；本应用不执行安装脚本、项目命令或系统安装器。' })
  await shell.openExternal('https://git-scm.com/downloads')
  return false
}
let loginProc: ReturnType<typeof spawn> | null = null
/** Explicit user request only; no background login or credential inspection. */
export async function startLogin(log: LogFn): Promise<void> {
  const loc = await findClaude()
  if (!loc) { log({ stepId: 'auth', stream: 'stderr', text: '未找到已验证的本机 claude，请先安装或指定绝对路径。' }); return }
  cancelLogin()
  const env = await buildSpawnEnv(undefined, loc.path)
  const isJs = /\.(?:js|mjs|cjs)$/i.test(loc.path)
  oplog('user', 'env.login.start')
  log({ stepId: 'auth', stream: 'info', text: '按你的明确请求运行本机 Claude Code 官方登录；CC Switch / 网关配置通常不需要此步骤。' })
  const child = spawn(isJs ? process.execPath : loc.path, [...(isJs ? [loc.path] : []), 'auth', 'login'], { env: isJs ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env, cwd: homedir(), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  loginProc = child
  let bytes = 0
  const feed = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
    bytes += chunk.length
    if (bytes > 512 * 1024) { child.kill(); return }
    for (const line of chunk.toString().split(/\r?\n/)) {
      if (!line.trim()) continue
      const text = redactDeskHistoryText(line)
      log({ stepId: 'auth', stream, text })
      const url = /(https:\/\/\S+)/.exec(text)
      if (url) log({ stepId: 'auth', stream: 'info', text: `__URL__${url[1]}` })
    }
  }
  child.stdout?.on('data', feed('stdout')); child.stderr?.on('data', feed('stderr'))
  child.once('error', () => { if (loginProc === child) loginProc = null; log({ stepId: 'auth', stream: 'stderr', text: '本机 CLI 登录进程无法启动。' }); log({ stepId: 'auth', stream: 'info', text: '__DONE__' }) })
  child.once('close', (code) => {
    if (loginProc === child) loginProc = null
    log({ stepId: 'auth', stream: 'info', text: code === 0 ? '本机 CLI 登录流程结束；账号状态仍由 CLI 自行管理。' : `登录进程已退出（${code}）。可继续使用本机网关配置。` })
    log({ stepId: 'auth', stream: 'info', text: '__DONE__' })
  })
}
export function cancelLogin(): void { try { loginProc?.kill() } catch { /* already exited */ } loginProc = null }
/** Never launch arbitrary terminal commands or shells that implicitly read startup profiles. */
export async function openInTerminal(_command: string): Promise<void> { await shell.openExternal('https://code.claude.com/docs/en/setup') }
