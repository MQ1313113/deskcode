import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'
import { spawn } from '@lydell/node-pty'

export interface TerminalPty {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

function dimension(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new RangeError(`终端${name === 'cols' ? '列数' : '行数'}必须为 1 到 1000 之间的整数`)
  }
  return value
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function interactiveShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    // Never resolve a shell via PATH, ComSpec, an application setting, or a command string.
    const inheritedRoot = process.env.SystemRoot || process.env.SYSTEMROOT
    const root = inheritedRoot && win32.isAbsolute(inheritedRoot) ? inheritedRoot : 'C:\\Windows'
    const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (executable(powershell)) return { file: powershell, args: ['-NoLogo', '-NoExit'] }
    const cmd = win32.join(root, 'System32', 'cmd.exe')
    if (executable(cmd)) return { file: cmd, args: ['/D'] }
    throw new Error('Windows 系统目录中没有可用的交互式终端')
  }
  // SHELL is inherited, not parsed as a command. Login startup files are the user's own.
  const inheritedShell = process.env.SHELL
  const candidates = [inheritedShell, process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '/bin/sh']
  const file = candidates.find((candidate): candidate is string =>
    !!candidate && isAbsolute(candidate) && !candidate.includes('\0') && executable(candidate))
  if (!file) throw new Error('本机没有可用的交互式 shell')
  return { file, args: ['-l', '-i'] }
}

/** The main process supplies cwd; this driver never detects tools or injects commands. */
export function openPty(
  id: string,
  cwd: string,
  cols: number,
  rows: number,
  onData: (s: string) => void,
  onExit: (code: number) => void
): TerminalPty {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('缺少终端会话标识')
  let directoryExists = false
  try {
    directoryExists = typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') && statSync(cwd).isDirectory()
  } catch { /* The main process may pass a directory that was removed meanwhile. */ }
  if (!directoryExists) {
    throw new TypeError('终端工作目录必须是已存在目录的绝对路径')
  }
  dimension(cols, 'cols')
  dimension(rows, 'rows')
  const shell = interactiveShell()
  // Preserve PATH, proxies, locale, SSH-agent and all other inherited terminal variables.
  // TERM is a capability declaration; do not run a shell to reconstruct the environment.
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  env.TERM ||= 'xterm-256color'
  let terminal: ReturnType<typeof spawn>
  try {
    terminal = spawn(shell.file, shell.args, { name: env.TERM, cwd, cols, rows, env, encoding: 'utf8' })
  } catch (cause) {
    throw new Error('无法打开本机交互式终端，请确认工作目录和系统 shell 可用', { cause })
  }
  let exited = false
  let closing = false
  const dataSubscription = terminal.onData((data) => { if (!exited) onData(data) })
  const exitSubscription = terminal.onExit(({ exitCode }) => {
    if (exited) return
    exited = true
    dataSubscription.dispose()
    exitSubscription.dispose()
    onExit(exitCode)
  })
  return {
    write(data) {
      if (!exited && !closing) terminal.write(data)
    },
    resize(nextCols, nextRows) {
      if (!exited && !closing) terminal.resize(dimension(nextCols, 'cols'), dimension(nextRows, 'rows'))
    },
    kill() {
      if (exited || closing) return
      closing = true
      terminal.kill()
    }
  }
}
