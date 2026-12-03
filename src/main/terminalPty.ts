import { accessSync, constants, statSync } from 'node:fs'
import { basename, isAbsolute, win32 } from 'node:path'
import { spawn } from '@lydell/node-pty'

export interface TerminalPty {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

function dimension(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 1000) throw new RangeError(`终端${name === 'cols' ? '列数' : '行数'}必须为 1 到 1000 之间的整数`)
  return value
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch { return false }
}

function interactiveShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    // Legacy core only. Chat never enters this function.
    const inheritedRoot = process.env.SystemRoot || process.env.SYSTEMROOT
    const root = inheritedRoot && win32.isAbsolute(inheritedRoot) ? inheritedRoot : 'C:\\Windows'
    const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (executable(powershell)) return { file: powershell, args: ['-NoLogo', '-NoExit'] }
    const cmd = win32.join(root, 'System32', 'cmd.exe')
    if (executable(cmd)) return { file: cmd, args: ['/D'] }
    throw new Error('Windows 系统目录中没有可用的交互式终端')
  }
  const inheritedShell = process.env.SHELL
  const candidates = [inheritedShell, process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash', '/bin/sh']
  const file = candidates.find((candidate): candidate is string => !!candidate && isAbsolute(candidate) && !candidate.includes('\0') && executable(candidate))
  if (!file) throw new Error('本机没有可用的交互式 shell')
  return { file, args: ['-l', '-i'] }
}

function inheritedEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  env.TERM ||= 'xterm-256color'
  return env
}

function spawnPty(id: string, cwd: string, cols: number, rows: number, file: string, args: string[], env: Record<string, string>, onData: (s: string) => void, onExit: (code: number) => void): TerminalPty {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('缺少终端会话标识')
  let directoryExists = false
  try { directoryExists = typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') && statSync(cwd).isDirectory() } catch { /* removed directory */ }
  if (!directoryExists) throw new TypeError('终端工作目录必须是已存在目录的绝对路径')
  dimension(cols, 'cols'); dimension(rows, 'rows')
  let terminal: ReturnType<typeof spawn>
  try { terminal = spawn(file, args, { name: env.TERM || 'xterm-256color', cwd, cols, rows, env, encoding: 'utf8' }) } catch (cause) {
    throw new Error('无法打开本机终端，请确认工作目录和可执行文件可用', { cause })
  }
  let exited = false
  let closing = false
  const dataSubscription = terminal.onData((data) => { if (!exited) onData(data) })
  const exitSubscription = terminal.onExit(({ exitCode }) => {
    if (exited) return
    exited = true
    dataSubscription.dispose(); exitSubscription.dispose()
    onExit(exitCode)
  })
  return {
    write(data) {
      // A stale live-state must never silently discard or queue a chat message.
      if (exited || closing) throw new Error('直属终端程序已退出或正在停止，未发送输入。')
      terminal.write(data)
    },
    resize(nextCols, nextRows) { if (!exited && !closing) terminal.resize(dimension(nextCols, 'cols'), dimension(nextRows, 'rows')) },
    kill() { if (exited || closing) return; closing = true; try { terminal.kill() } catch (error) { closing = false; throw error } }
  }
}

/** Retained for the old core contract only; never inject a command. */
export function openPty(id: string, cwd: string, cols: number, rows: number, onData: (s: string) => void, onExit: (code: number) => void): TerminalPty {
  const shell = interactiveShell()
  const pty = spawnPty(id, cwd, cols, rows, shell.file, shell.args, inheritedEnvironment(), onData, onExit)
  // Legacy clients historically used no-op writes after kill/exit.
  return { ...pty, write(data) { try { pty.write(data) } catch (error) { if (!(error instanceof Error) || !error.message.includes('已退出或正在停止')) throw error } } }
}

/** Direct argv spawn ONLY. No shell option, command string, npm launcher or fallback. */
export function openProgramPty(id: string, cwd: string, cols: number, rows: number, file: string, args: string[], env: Record<string, string>, onData: (s: string) => void, onExit: (code: number) => void): TerminalPty {
  const name = win32.basename(basename(file)).toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/, '')
  if (!isAbsolute(file) || /[\u0000-\u001f\u007f-\u009f]/.test(file) || /\.(cmd|bat)$/i.test(file) || /^(?:sh|bash|zsh|dash|ash|fish|ksh|mksh|csh|tcsh|cmd|powershell|pwsh|nu|nushell|xonsh|wsl|busybox|env|sudo|su|doas|ssh|npm|npx|pnpm|yarn|corepack)$/.test(name)) throw new Error('拒绝把 shell 或脚本启动器作为直属对话程序。')
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(arg))) throw new Error('工具参数无效。')
  return spawnPty(id, cwd, cols, rows, file, [...args], { ...env }, onData, onExit)
}
