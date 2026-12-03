// 用户手动托管服务；绝不调用旧模型、读取旧服务配置或自动启动。
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { ExtraService, ExtraServiceInput } from '@shared/extras'
import { extrasDataDir, oplog } from './oplog'

const LOG_CAP = 2 * 1024 * 1024
const MEMORY_CAP = 256 * 1024
const MAX_SERVICES = 50
const services = new Map<string, ExtraService>()
const children = new Map<string, ChildProcess>()
const logs = new Map<string, string>()
const bytes = new Map<string, number>()
let initialized = false
let shuttingDown = false
const live = (s: ExtraService) => ['starting', 'running', 'stopping'].includes(s.status)
const dbFile = () => join(extrasDataDir(), 'manual-services.json')
const logFile = (id: string) => join(extrasDataDir(), `service-${id}.log`)

export function canonicalDirectory(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || !isAbsolute(value)) throw new Error('需要有效的绝对目录')
  const path = realpathSync(value)
  if (!statSync(path).isDirectory()) throw new Error('运行目录不是文件夹')
  return path
}
function validateText(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`${label}无效或过长`)
  return value.trim()
}
export function initServices() {
  if (initialized) return
  initialized = true
  try {
    const file = dbFile()
    if (!existsSync(file) || statSync(file).size > 512 * 1024) return
    const defs: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(defs)) return
    for (const item of defs.slice(0, MAX_SERVICES)) {
      try {
        if (!item || typeof item !== 'object' || !/^[0-9a-f-]{36}$/.test(item.id)) continue
        const cwd = canonicalDirectory(item.cwd)
        services.set(item.id, { id: item.id, name: validateText(item.name, 100, '名称'), command: validateText(item.command, 8000, '命令'), cwd, projectPath: typeof item.projectPath === 'string' ? canonicalDirectory(item.projectPath) : null, status: 'idle' })
      } catch { /* 缺失目录或损坏定义不会被启动 */ }
    }
  } catch { /* 仅加载新格式；旧配置完全不读 */ }
}
function save() {
  const file = dbFile()
  const defs = [...services.values()].map(({ id, name, command, cwd, projectPath }) => ({ id, name, command, cwd, projectPath }))
  writeFileSync(file + '.tmp', JSON.stringify(defs, null, 2), { mode: 0o600 })
  renameSync(file + '.tmp', file)
}
export function listServices(): ExtraService[] { initServices(); return [...services.values()].map((s) => ({ ...s })) }
export function getService(id: unknown): ExtraService {
  initServices()
  if (typeof id !== 'string') throw new Error('服务标识无效')
  const service = services.get(id)
  if (!service) throw new Error('服务不存在')
  return service
}
export function addService(input: ExtraServiceInput): ExtraService {
  initServices()
  if (shuttingDown) throw new Error('正在退出，不能添加服务')
  if (services.size >= MAX_SERVICES) throw new Error('最多保存 50 个手动服务')
  const service: ExtraService = { id: randomUUID(), name: validateText(input?.name, 100, '名称'), command: validateText(input?.command, 8000, '命令'), cwd: canonicalDirectory(input?.cwd), projectPath: input.projectPath ? canonicalDirectory(input.projectPath) : null, status: 'idle' }
  services.set(service.id, service)
  try { save() } catch (error) { services.delete(service.id); throw error }
  oplog('user', 'service.add', { detail: service.id })
  return { ...service }
}
const CLEAN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
function append(id: string, raw: string) {
  const value = raw.replace(CLEAN, '').slice(0, 64 * 1024)
  logs.set(id, ((logs.get(id) || '') + value).slice(-MEMORY_CAP))
  const count = bytes.get(id) || 0
  if (count < LOG_CAP) {
    const limited = value.slice(0, LOG_CAP - count)
    try { appendFileSync(logFile(id), limited, { encoding: 'utf8', mode: 0o600 }); bytes.set(id, count + Buffer.byteLength(limited)) } catch { /* 日志失败不阻塞服务 */ }
  }
}
/** 不从旧 settings / .env / 登录 shell 注入凭证；只传运行必需的系统环境。 */
export function serviceEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LC_ALL', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'HOMEDRIVE', 'HOMEPATH']) if (process.env[key]) env[key] = process.env[key]
  env.PYTHONUNBUFFERED = '1'
  return env
}
export function startService(id: string): ExtraService {
  const service = getService(id)
  if (shuttingDown) throw new Error('正在退出，不能启动服务')
  if (live(service)) return { ...service }
  service.cwd = canonicalDirectory(service.cwd)
  logs.set(id, ''); bytes.set(id, 0)
  writeFileSync(logFile(id), '', { mode: 0o600 })
  Object.assign(service, { status: 'starting', startedAt: Date.now(), endedAt: undefined, exitCode: undefined, error: undefined, pid: undefined })
  const isWin = process.platform === 'win32'
  const shell = isWin ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : '/bin/bash'
  const args = isWin ? ['/d', '/s', '/c', service.command] : ['--noprofile', '--norc', '-c', service.command]
  let child: ChildProcess
  try {
    child = spawn(shell, args, { cwd: service.cwd, env: serviceEnvironment(), detached: !isWin, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) { service.status = 'failed'; service.error = String(error); throw error }
  children.set(id, child)
  service.pid = child.pid
  // stream 解码保持多字节字符边界；不把输出转为 HTML。
  child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (data: string) => append(id, data))
  child.stderr?.on('data', (data: string) => append(id, data))
  child.once('spawn', () => { if (service.status === 'starting') service.status = 'running' })
  child.once('error', (error) => { service.error = error.message; service.status = 'failed'; service.endedAt = Date.now(); children.delete(id); append(id, `\n[启动失败] ${error.message}\n`) })
  child.once('exit', (code, signal) => {
    const stopping = service.status === 'stopping'
    const finalStatus = stopping || code === 0 ? 'exited' : 'failed'
    service.status = 'stopping'
    service.exitCode = code; service.endedAt = Date.now()
    append(id, `\n[进程结束] ${signal || `退出码 ${code}`}\n`)
    // 根 shell 可能先退出而其子进程忽略 SIGTERM；清理期间仍标记 stopping，退出确认不能抢跑。
    void (async () => {
      if (!isWin && child.pid) {
        try {
          process.kill(-child.pid, 'SIGTERM')
          await new Promise((resolve) => setTimeout(resolve, 700))
          try { process.kill(-child.pid, 'SIGKILL') } catch { /* 已无剩余进程 */ }
        } catch { /* 无剩余进程 */ }
      }
      service.status = finalStatus
      children.delete(id)
    })()
  })
  oplog('user', 'service.start', { detail: id })
  return { ...service }
}
export async function stopService(id: string): Promise<void> {
  const service = getService(id)
  const child = children.get(id)
  if (!child || !live(service) || !child.pid) return
  service.status = 'stopping'
  const pid = child.pid
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => execFile(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { timeout: 10000, windowsHide: true }, (error) => children.has(id) && error ? reject(error) : resolve()))
  } else {
    try { process.kill(-pid, 'SIGTERM') } catch (error) { if (children.has(id)) { try { child.kill('SIGTERM') } catch { throw error } } }
  }
  const until = Date.now() + 4000
  while (children.has(id) && Date.now() < until) await new Promise((r) => setTimeout(r, 80))
  if (process.platform !== 'win32') { try { process.kill(-pid, 'SIGKILL') } catch { /* 进程组已结束 */ } }
  const forceUntil = Date.now() + 2000
  while (children.has(id) && Date.now() < forceUntil) await new Promise((r) => setTimeout(r, 80))
  if (children.has(id)) throw new Error('服务仍在运行，请先手动停止后退出')
  oplog('user', 'service.stop', { detail: id })
}
export async function removeService(id: string) {
  const service = getService(id)
  if (live(service)) throw new Error('请先停止服务再删除')
  services.delete(id)
  try { save() } catch (error) { services.set(id, service); throw error }
  logs.delete(id); bytes.delete(id)
  oplog('user', 'service.remove', { detail: id })
}
export function serviceLogs(id: string): string {
  getService(id)
  if (logs.has(id)) return logs.get(id) || ''
  try {
    const file = logFile(id)
    if (!existsSync(file) || statSync(file).size > LOG_CAP + 64 * 1024) return ''
    return readFileSync(file, 'utf8').slice(-MEMORY_CAP)
  } catch { return '' }
}
export function liveServices() { return listServices().filter(live) }
export async function stopAll() { await Promise.all(liveServices().map((s) => stopService(s.id))) }
export function lockServiceStarts(lock: boolean) { shuttingDown = lock }
