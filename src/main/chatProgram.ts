import { accessSync, closeSync, constants, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from 'node:path'
import { homedir } from 'node:os'
import type { ChatSettings } from '../shared/chat'

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'fish', 'ksh', 'mksh', 'csh', 'tcsh', 'cmd', 'powershell', 'pwsh', 'nu', 'nushell', 'xonsh', 'wsl', 'busybox', 'env', 'command', 'exec', 'sudo', 'su', 'doas', 'ssh', 'npm', 'npx', 'pnpm', 'yarn', 'corepack', 'script', 'expect', 'tmux', 'screen', 'login', 'osascript', 'cscript', 'wscript'])
const stem = (file: string) => win32.basename(basename(file)).toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/i, '')
const credential = /(?:^|[-_])(?:api[-_]?key|access[-_]?token|auth[-_]?token|token|password|passwd|secret|credential|private[-_]?key)(?:$|[=:])/i
const pathApi = () => process.platform === 'win32' ? win32 : { basename, dirname, isAbsolute, join, relative, sep, delimiter: ':' }

export function validateChatSettings(executable: unknown, args: unknown): ChatSettings {
  if (typeof executable !== 'string' || !executable.trim() || executable.length > 4096 || CONTROL.test(executable)) throw new Error('请填写一个可执行文件路径或名称，不要填写整段命令。')
  if (!Array.isArray(args) || args.length > 128 || args.some((arg) => typeof arg !== 'string' || arg.length > 8192 || CONTROL.test(arg)) || Buffer.byteLength(JSON.stringify(args)) > 32 * 1024) throw new Error('参数必须是最多 128 项的普通字符串数组，不能含控制字符。')
  const file = executable.trim()
  // .cmd is metadata only, accepted ONLY by the strict npm-shim resolver below.
  if (/\.bat$/i.test(file)) throw new Error('不执行 .bat 批处理。请选择工具的原生程序，或 Node + 真实 JS 入口。')
  if (SHELLS.has(stem(file))) throw new Error('对话程序不能是 shell、命令解释器或命令启动器。请选择工具本身的可执行文件，或 Node + 工具脚本入口。')
  if (args.some((arg) => credential.test(arg.replace(/^--?/, '')) || /:\/\/[^\s/]+:[^\s/@]+@/.test(arg))) throw new Error('不要在持久化参数中填写密钥、令牌或密码。请使用该工具自己的原生登录界面；DeskCode 不读取其凭据。')
  return { executable: file, args: [...args] as string[] }
}

/** Bounded installation PATH only, never execute a login shell or read its profiles. */
export function chatEnvironment(program?: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  const p = pathApi()
  const key = process.platform === 'win32' ? Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'Path' : 'PATH'
  let paths = (env[key] || '').split(p.delimiter).filter((dir) => dir && p.isAbsolute(dir))
  if (process.platform === 'darwin') {
    const home = homedir()
    const nvm = join(home, '.nvm', 'versions', 'node')
    let versions: string[] = []
    try { versions = readdirSync(nvm).filter((name) => /^v\d+\.\d+\.\d+$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).slice(0, 16).map((name) => join(nvm, name, 'bin')) } catch { /* not installed */ }
    paths = [...paths, ...versions, join(home, '.volta', 'bin'), join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    if (program) {
      // A CLI's /usr/bin/env node shebang must use the matching NVM Node group.
      const group = versions.find((bin) => program.startsWith(dirname(bin) + sep))
      if (group) paths.unshift(group)
    }
  }
  if (program && /^(?:node|nodejs)$/.test(stem(program))) paths.unshift(p.dirname(program))
  env[key] = [...new Set(paths)].join(p.delimiter)
  env.TERM ||= 'xterm-256color'
  return env
}

function regularText(file: string, max: number): string {
  const st = lstatSync(file)
  if (!st.isFile() || st.isSymbolicLink() || st.size > max) throw new Error('安装启动器/清单不是普通小文件。')
  return readFileSync(file, 'utf8')
}

function rejectShellScript(file: string): void {
  const fd = openSync(file, 'r')
  try {
    const head = Buffer.alloc(512)
    const length = readSync(fd, head, 0, head.length, 0)
    const first = head.subarray(0, length).toString('utf8').split(/\r?\n/, 1)[0]
    if (/^#!\s*(?:\S*\/)?(?:sh|bash|zsh|dash|ash|fish|ksh|mksh|csh|tcsh|pwsh)(?:\s|$)/i.test(first) || /^#!\s*\S*\/env\s+(?:-S\s+)?(?:sh|bash|zsh|dash|ash|fish|ksh|mksh|csh|tcsh|pwsh)(?:\s|$)/i.test(first)) throw new Error('对话程序不能是 shell 脚本包装器。请选择真正的工具可执行文件，或 Node + 工具 JS 入口。')
  } finally { closeSync(fd) }
}

/** Only the complete modern standard npm cmd-shim template is recognized. It is NEVER run. */
export function npmShimTarget(source: string): string {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
  const template = /^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT \/b\n:start\nSETLOCAL\nCALL :find_dp0\n\nIF EXIST "%dp0%\\node\.exe" \(\n  SET "_prog=%dp0%\\node\.exe"\n\) ELSE \(\n  SET "_prog=node"\n  SET PATHEXT=%PATHEXT:;\.JS;=;%\n\)\n\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" {1,2}"%dp0%\\(node_modules\\(?:@[a-z0-9_.-]+\\)?[a-z0-9_.-]+\\[^"%\n]+\.(?:js|cjs|mjs))" %\*$/i
  const match = template.exec(text)
  if (!match || /(?:^|\\)\.\.(?:\\|$)|[&|<>^!\u0000-\u001f]/.test(match[1])) throw new Error('这不是受支持的标准 npm .cmd 启动器，未执行。请改选 node.exe，并将安装包 bin 的真实 JS 入口作为第一个参数。')
  return match[1]
}

function resolveNpmShim(shim: string, args: string[], paths: string[]): ChatSettings {
  const p = pathApi()
  const target = npmShimTarget(regularText(shim, 16 * 1024))
  const parts = target.split('\\')
  const packageParts = parts[1].startsWith('@') ? parts.slice(1, 3) : parts.slice(1, 2)
  const packageRoot = p.join(p.dirname(shim), 'node_modules', ...packageParts)
  const entry = p.join(p.dirname(shim), ...parts)
  const canonicalRoot = realpathSync(packageRoot)
  const canonicalEntry = realpathSync(entry)
  const rel = p.relative(canonicalRoot, canonicalEntry)
  if (!rel || p.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + p.sep) || !statSync(canonicalEntry).isFile()) throw new Error('npm 启动入口不在该安装包内，拒绝运行。')
  const manifest: unknown = JSON.parse(regularText(p.join(packageRoot, 'package.json'), 256 * 1024))
  if (!manifest || typeof manifest !== 'object') throw new Error('npm 安装清单无效。')
  const { name, bin } = manifest as { name?: unknown; bin?: unknown }
  const launcher = stem(shim)
  const declared = typeof bin === 'string' && typeof name === 'string' && name.split('/').at(-1) === launcher ? bin
    : bin && typeof bin === 'object' && !Array.isArray(bin) ? (bin as Record<string, unknown>)[launcher] : undefined
  if (typeof declared !== 'string' || CONTROL.test(declared) || p.isAbsolute(declared) || declared.split(/[\\/]/).includes('..') || realpathSync(p.join(packageRoot, declared)) !== canonicalEntry) throw new Error('npm 启动器与 package.json 的 bin 名称/入口不匹配，拒绝运行。')
  const nodeCandidates = [p.join(p.dirname(shim), 'node.exe'), ...paths.map((dir) => p.join(dir, 'node.exe'))]
  const node = nodeCandidates.find((candidate) => { try { return statSync(candidate).isFile() } catch { return false } })
  if (!node) throw new Error('找到 npm 工具但没有可直接运行的 node.exe。请安装 Node，或配置 Node 的绝对路径和工具的真实 JS 入口。')
  return { executable: realpathSync(node), args: [canonicalEntry, ...args] }
}

export function resolveChatProgram(settings: ChatSettings): ChatSettings {
  const checked = validateChatSettings(settings.executable, settings.args)
  const p = pathApi()
  const env = chatEnvironment()
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH'
  const paths = (env[pathKey] || '').split(p.delimiter).filter((dir) => dir && p.isAbsolute(dir))
  const file = checked.executable
  if (!p.isAbsolute(file) && /[\\/]/.test(file)) throw new Error('工具路径必须是绝对路径，或者是不含目录分隔符的 PATH 名称。')
  const candidates = p.isAbsolute(file) ? [file] : paths.flatMap((dir) => process.platform === 'win32' && !/\.[a-z0-9]+$/i.test(file) ? [p.join(dir, file + '.exe'), p.join(dir, file + '.cmd'), p.join(dir, file)] : [p.join(dir, file)])
  let resolved: ChatSettings | undefined
  for (const candidate of candidates) {
    let available = false
    try { available = statSync(candidate).isFile(); if (available) accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK) } catch { continue }
    if (!available) continue
    const canonical = realpathSync(candidate)
    if (/\.cmd$/i.test(canonical)) { if (process.platform !== 'win32') throw new Error('只支持 Windows 标准 npm 启动器的安全转译。'); resolved = resolveNpmShim(canonical, checked.args, paths) }
    else { validateChatSettings(canonical, checked.args); rejectShellScript(canonical); resolved = { executable: canonical, args: checked.args } }
    break
  }
  if (!resolved) throw new Error('找不到可直接运行的工具。请填写可执行文件的绝对路径。Mac GUI 不读取 shell 的 PATH/启动文件，已补充 Homebrew/NVM/Volta 常见路径；不在这些目录的安装请填完整路径。Windows 标准 npm .cmd 会转为 Node + JS，非标准启动器不能运行。')
  const name = stem(resolved.executable)
  if (/^(?:node|nodejs|python(?:\d+(?:\.\d+)?)?|ruby|perl|deno|bun)$/.test(name)) {
    const entry = resolved.args[0]
    if (!entry || !p.isAbsolute(entry) || CONTROL.test(entry) || !statSync(entry).isFile()) throw new Error('运行时需要参数第一项为已安装工具脚本的绝对路径；禁止 REPL、-e/-c/--eval 或 shell 包装。')
    if (/^(?:node|nodejs)$/.test(name) && !/\.(?:js|cjs|mjs)$/i.test(entry)) throw new Error('Node 工具入口应为 .js/.cjs/.mjs 文件的绝对路径。')
  }
  return resolved
}

export function validateChatText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text, 'utf8') > 32 * 1024) throw new Error('消息必须为非空文本，最多 32 KiB。')
  if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text) || /[\u2028\u2029]/.test(text)) throw new Error('消息含终端控制字符；请使用原生终端手动交互，不要从聊天发送转义、回车或控制键。')
  if (text.includes('\n') && text.split('\n').length > 256) throw new Error('单次消息最多 256 行。')
  return text
}
