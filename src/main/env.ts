import { shell } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { getSettings } from './store'
import { oplog } from './oplog'
import { buildSpawnEnv, findClaude, findGitBash, invalidateClaudeCache, invalidateShellEnv, loadShellEnv, resolveClaudeConnection, run } from './claude'
import type { EnvCheckItem, EnvLogLine, EnvReport } from '@shared/types'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'

type LogFn = (l: EnvLogLine) => void

// ---------- 检测 ----------
export async function detectGit(): Promise<{ ok: boolean; version?: string; detail: string }> {
  const env = await loadShellEnv()
  if (isMac) {
    // macOS 自带的 /usr/bin/git 只是一个触发安装 Xcode 命令行工具的垫片
    const xc = await run('xcode-select', ['-p'], { env, timeout: 8000 })
    const brewGit = ['/opt/homebrew/bin/git', '/usr/local/bin/git'].find((p) => existsSync(p))
    if (xc.code !== 0 && !brewGit) return { ok: false, detail: '未安装 Git（需要 Xcode 命令行工具）' }
  }
  const r = await run('git', ['--version'], { env, timeout: 10000 })
  const m = /git version ([\d.]+)/.exec(r.stdout)
  if (r.code === 0 && m) {
    let detail = `Git ${m[1]}`
    if (isWin) detail += findGitBash() ? ' · 已找到 Git Bash' : ' · 未找到 Git Bash'
    return { ok: true, version: m[1], detail }
  }
  return { ok: false, detail: '未检测到 Git' }
}

/** 仅检查本地安装与配置；绝不请求网关、运行 helper 或验证凭据。 */
export async function checkEnv(cwd?: string): Promise<EnvReport> {
  invalidateShellEnv()
  invalidateClaudeCache()
  const connection = await resolveClaudeConnection(cwd)
  const items: EnvCheckItem[] = []
  const supportedPlatform = (isMac && process.arch === 'arm64') || isWin
  const sysDetail = isMac
    ? process.arch === 'arm64'
      ? 'macOS · Apple Silicon（M 系列）'
      : `macOS · ${process.arch}（本客户端仅针对 M 系列优化，Intel 可能无法正常运行）`
    : isWin
      ? `Windows · ${process.arch}`
      : `${process.platform} · ${process.arch}（仅供开发调试）`
  items.push({ id: 'system', title: '操作系统', status: supportedPlatform ? 'ok' : 'warn', detail: sysDetail, fixable: false, required: false })

  const loc = await findClaude(true)
  items.push({
    id: 'claude',
    title: 'Claude Code 引擎',
    status: loc ? 'ok' : 'missing',
    detail: loc ? `v${loc.version} · ${loc.source === 'custom' ? '自定义路径' : loc.source === 'bundled' ? '内置' : '本机已安装'} · ${loc.path}` : '未找到 claude 命令',
    fixable: !loc,
    fixLabel: '一键安装',
    required: true
  })

  const configured = connection.credential === 'configured' || connection.oauthConfigured || !!connection.apiKeyHelper || !!connection.cloud
  const conflict = connection.credential === 'conflict'
  const issues = connection.issues.join('；')
  const methodLabels: Record<string, string> = {
    api_key: '已配置 API Key', auth_token: '已配置 Auth Token', oauth_token: '已配置 OAuth Token',
    oauth: '已发现本地 OAuth 登录配置', helper: '已配置 apiKeyHelper（未执行）', third_party: '已配置云厂商认证'
  }
  const authDetail = conflict
    ? '发现相互冲突的凭据配置，请检查 API Key / Auth Token；未验证凭据有效性'
    : configured
      ? `${methodLabels[connection.authMethod] || '已配置本地认证来源'}；仅确认本地配置存在，未验证凭据有效性`
      : isMac
        ? '未在本地配置中确认凭据；macOS 钥匙串登录状态无法由本地文件确认，不代表未登录，无需重复登录'
        : '未发现本地认证配置；如已在终端登录，请先尝试发送消息，不必重复登录'
  items.push({
    id: 'auth',
    title: '认证配置（未验证）',
    status: conflict || issues ? 'warn' : configured || isMac ? 'neutral' : 'missing',
    detail: `${authDetail}${issues ? `；配置提醒：${issues}` : ''}`,
    fixable: !configured && !conflict && !!loc,
    fixLabel: '自行登录 / 配置',
    required: false
  })

  const git = await detectGit()
  items.push({
    id: 'git',
    title: 'Git',
    status: git.ok ? 'ok' : 'warn',
    detail: git.ok ? git.detail : `${git.detail}（可选，但强烈建议安装；Windows 上 Claude Code 依赖 Git Bash 来执行命令）`,
    fixable: !git.ok,
    fixLabel: '一键安装',
    required: false
  })

  const customWithoutGateway = getSettings().connectionMode === 'custom' && !connection.env.ANTHROPIC_BASE_URL?.trim()
  const gateway = customWithoutGateway ? '' : connection.gateway
  const gatewaySource = customWithoutGateway ? 'DeskCode 自定义（未配置有效网关）' : connection.gatewaySource
  items.push({
    id: 'network', // 保留旧 IPC 标识；本项不再检测网络连通性
    title: '网关配置（仅本地）',
    status: issues || (!gateway && !connection.cloud) ? 'warn' : 'neutral',
    detail: `${gateway || (connection.cloud ? '云厂商模式（网关由原生配置管理）' : '未解析到有效网关（不会回退官方地址）')} · 来源：${gatewaySource || '未知'}；未发起网络请求；服务可用性尚未验证${issues ? `；配置提醒：${issues}` : ''}`,
    fixable: false,
    required: false
  })

  // 认证未验证不能成为强制重复登录的门禁；实际请求错误由会话正常报告。
  const ready = items.filter((i) => i.required).every((i) => i.status === 'ok')
  return { platform: process.platform, arch: process.arch, supported: supportedPlatform, claudePath: loc?.path ?? null, claudeVersion: loc?.version ?? null, claudeSource: loc?.source ?? null, items, ready, ts: Date.now() }
}

// ---------- 安装 / 修复 ----------
function streamCommand(stepId: string, cmd: string, args: string[], env: Record<string, string>, log: LogFn, timeoutMs = 10 * 60_000): Promise<number | null> {
  return new Promise((resolve) => {
    log({ stepId, stream: 'info', text: `$ ${cmd} ${args.join(' ').slice(0, 300)}` })
    let child
    try {
      child = spawn(cmd, args, { env, windowsHide: true })
    } catch (e: any) {
      log({ stepId, stream: 'stderr', text: String(e?.message ?? e) })
      return resolve(null)
    }
    const timer = setTimeout(() => {
      log({ stepId, stream: 'stderr', text: '执行超时，已终止' })
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }, timeoutMs)
    const feed = (stream: 'stdout' | 'stderr') => (d: Buffer) => {
      for (const line of d.toString().split(/\r?\n/)) if (line.trim()) log({ stepId, stream, text: line })
    }
    child.stdout?.on('data', feed('stdout'))
    child.stderr?.on('data', feed('stderr'))
    child.on('error', (e) => {
      clearTimeout(timer)
      log({ stepId, stream: 'stderr', text: e.message })
      resolve(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      log({ stepId, stream: 'info', text: `命令结束，退出码 ${code}` })
      resolve(code)
    })
  })
}

async function commandExists(name: string, env: Record<string, string>): Promise<boolean> {
  const r = await run(isWin ? 'where' : 'which', [name], { env, timeout: 6000 })
  return r.code === 0
}

export async function installClaude(log: LogFn): Promise<boolean> {
  const stepId = 'claude'
  invalidateShellEnv()
  const env = await buildSpawnEnv()
  oplog('system', 'env.install.claude.start')
  const attempts: { name: string; run: () => Promise<number | null> }[] = []

  if (isWin) {
    attempts.push({
      name: '官方安装脚本（PowerShell）',
      run: () => streamCommand(stepId, 'powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex'], env, log)
    })
    if (await commandExists('winget', env))
      attempts.push({ name: 'WinGet', run: () => streamCommand(stepId, 'winget', ['install', '-e', '--id', 'Anthropic.ClaudeCode', '--accept-source-agreements', '--accept-package-agreements'], env, log) })
  } else {
    attempts.push({ name: '官方安装脚本（curl）', run: () => streamCommand(stepId, '/bin/bash', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'], env, log) })
    if (isMac && (await commandExists('brew', env))) attempts.push({ name: 'Homebrew', run: () => streamCommand(stepId, 'brew', ['install', '--cask', 'claude-code'], env, log) })
  }
  if (await commandExists('npm', env)) {
    attempts.push({ name: 'npm', run: () => streamCommand(stepId, isWin ? 'npm.cmd' : 'npm', ['install', '-g', '@anthropic-ai/claude-code'], env, log) })
    attempts.push({
      name: 'npm（国内镜像）',
      run: () => streamCommand(stepId, isWin ? 'npm.cmd' : 'npm', ['install', '-g', '@anthropic-ai/claude-code', '--registry=https://registry.npmmirror.com'], env, log)
    })
  }

  for (const a of attempts) {
    log({ stepId, stream: 'info', text: `—— 尝试：${a.name} ——` })
    await a.run()
    invalidateClaudeCache()
    invalidateShellEnv()
    const loc = await findClaude(true)
    if (loc) {
      log({ stepId, stream: 'info', text: `✓ 安装成功：Claude Code v${loc.version}（${loc.path}）` })
      oplog('system', 'env.install.claude.ok', { detail: `${a.name} v${loc.version}` })
      return true
    }
    log({ stepId, stream: 'info', text: `未检测到 claude，${a === attempts[attempts.length - 1] ? '已无更多方式' : '换下一种方式'}` })
  }
  log({ stepId, stream: 'stderr', text: '自动安装失败。请检查网络 / 代理设置后重试，或参考 https://code.claude.com/docs/en/setup 手动安装。' })
  oplog('system', 'env.install.claude.fail')
  return false
}

export async function installGit(log: LogFn): Promise<boolean> {
  const stepId = 'git'
  const env = await buildSpawnEnv()
  oplog('system', 'env.install.git.start')
  if (isWin) {
    if (await commandExists('winget', env)) {
      const code = await streamCommand(stepId, 'winget', ['install', '-e', '--id', 'Git.Git', '--source', 'winget', '--accept-source-agreements', '--accept-package-agreements', '--silent'], env, log)
      invalidateShellEnv()
      const g = await detectGit()
      if (g.ok || code === 0) {
        log({ stepId, stream: 'info', text: '✓ Git 安装完成（如检测仍未通过，请重启本应用）' })
        return true
      }
    }
    log({ stepId, stream: 'info', text: '无法自动安装，已为你打开 Git for Windows 下载页，安装完成后点击「重新检测」。' })
    shell.openExternal('https://git-scm.com/download/win')
    return false
  }
  if (isMac) {
    if (await commandExists('brew', env)) {
      const code = await streamCommand(stepId, 'brew', ['install', 'git'], env, log)
      if (code === 0) return true
    }
    log({ stepId, stream: 'info', text: '正在触发 macOS 的「命令行开发者工具」安装窗口，请在弹窗中点击「安装」，完成后点「重新检测」。' })
    await streamCommand(stepId, 'xcode-select', ['--install'], env, log, 30_000)
    return false
  }
  log({ stepId, stream: 'info', text: '请使用系统包管理器安装 git。' })
  return false
}

let loginProc: ReturnType<typeof spawn> | null = null

/** 启动 `claude auth login`：由 claude 自己拉起浏览器并完成回调 */
export async function startLogin(log: LogFn): Promise<void> {
  const loc = await findClaude()
  if (!loc) {
    log({ stepId: 'auth', stream: 'stderr', text: '未找到 claude，请先安装。' })
    return
  }
  if (loginProc) {
    try {
      loginProc.kill()
    } catch {
      /* ignore */
    }
  }
  const env = await buildSpawnEnv()
  oplog('user', 'env.login.start')
  log({ stepId: 'auth', stream: 'info', text: '$ claude auth login' })
  const isJs = /\.(js|mjs|cjs)$/i.test(loc.path)
  const child = isJs ? spawn(process.execPath, [loc.path, 'auth', 'login'], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true }) : spawn(loc.path, ['auth', 'login'], { env, windowsHide: true })
  loginProc = child
  const feed = (stream: 'stdout' | 'stderr') => (d: Buffer) => {
    for (const line of d.toString().split(/\r?\n/)) {
      if (!line.trim()) continue
      log({ stepId: 'auth', stream, text: line })
      const m = /(https?:\/\/\S+)/.exec(line)
      if (m) log({ stepId: 'auth', stream: 'info', text: `__URL__${m[1]}` })
    }
  }
  child.stdout?.on('data', feed('stdout'))
  child.stderr?.on('data', feed('stderr'))
  child.on('close', (code) => {
    loginProc = null
    log({ stepId: 'auth', stream: 'info', text: code === 0 ? '登录流程结束，正在重新检测…' : `登录进程退出（${code}）` })
    log({ stepId: 'auth', stream: 'info', text: '__DONE__' })
  })
  child.on('error', (e) => log({ stepId: 'auth', stream: 'stderr', text: e.message }))
}

export function cancelLogin() {
  try {
    loginProc?.kill()
  } catch {
    /* ignore */
  }
  loginProc = null
}

/** 在系统终端里运行 claude（用于需要交互的登录 / 初始化） */
export async function openInTerminal(command: string) {
  if (isMac) {
    const script = `tell application "Terminal"\nactivate\ndo script ${JSON.stringify(command)}\nend tell`
    spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' }).unref()
  } else if (isWin) {
    spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k', command], { detached: true, stdio: 'ignore', windowsHide: false }).unref()
  }
}
