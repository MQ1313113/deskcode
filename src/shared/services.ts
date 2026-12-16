// 服务面板：主进程 / 渲染进程共用的类型与纯函数

/** 怎么判断服务“启动成功” */
export type ServiceReady =
  | { kind: 'port'; port: number } // 端口能连上
  | { kind: 'log'; pattern: string } // 输出里出现某段文字（/…/ 形式按正则）
  | { kind: 'delay'; seconds: number } // 启动若干秒后没有退出
  | { kind: 'none' } // 不检查，启动即视为运行中

export type ServiceOrigin = 'claude' | 'user' | 'detected'

/** idle 未启动 · starting 启动中 · running 运行中 · stopping 停止中 · exited 已退出 · crashed 异常退出 */
export type ServiceStatus = 'idle' | 'starting' | 'running' | 'stopping' | 'exited' | 'crashed'

export interface ServiceDef {
  id: string
  project: string // 规范化后的项目目录（= 任务的工作目录），同项目的所有会话共用
  name: string
  command: string
  cwd: string // 运行目录（绝对路径）
  env?: Record<string, string>
  ready: ServiceReady
  origin: ServiceOrigin
  createdAt: number
  updatedAt?: number
  taskId?: string // 由哪个会话添加
}

export interface ServiceRun {
  taskId?: string // 本次启动服务的任务，可能不同于添加服务的任务
  status: ServiceStatus
  runId?: string
  pid?: number
  startedAt?: number
  readyAt?: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  stoppedByUser?: boolean
  adopted?: boolean // 上次退出 DeskCode 时保持运行、这次启动后重新接管的进程
  readyWarn?: string // 就绪检查超时等提示
  ports: number[]
  urls: string[]
  cpu?: number // 占一个核心的百分比
  memMB?: number
  lastError?: string // 启动失败的原因 / 最后一条错误输出
  canInput: boolean // 能否向进程输入
}

export interface ServiceView extends ServiceDef {
  run: ServiceRun
  runs: { runId: string; startedAt: number; endedAt?: number; exitCode?: number | null }[] // 最近几次运行（新的在前）
}

/** Claude 用后台方式运行的命令（Bash run_in_background）：只能看输出和停止 */
export interface BgTaskView {
  id: string // Claude Code 的后台任务 id
  taskId: string // 所属会话
  project: string
  command: string
  description: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  endedAt?: number
  outputFile?: string
  canStop: boolean
}

export interface ServiceLogLine {
  n: number // 递增序号
  t: number
  s: 'out' | 'err' | 'in' | 'sys'
  lv?: 'error' | 'warn'
  text: string
}

export interface DetectedService {
  key: string
  name: string
  command: string
  cwd: string
  ready: ServiceReady
  source: string // 例如 package.json · dev
  exists: boolean // 已经添加过
}

export interface ServiceInput {
  name: string
  command: string
  cwd: string
  env?: Record<string, string>
  ready: ServiceReady
}

/** 项目目录的规范化：去掉末尾分隔符；Windows 路径不区分大小写 */
export function projectKey(p: string): string {
  let s = (p || '').trim()
  if (/^[A-Za-z]:/.test(s) || s.includes('\\')) s = s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  else s = s.replace(/\/+$/, '')
  return s || p
}

export function readyLabel(r: ServiceReady | undefined): string {
  if (!r) return '不检查'
  switch (r.kind) {
    case 'port':
      return `端口 ${r.port} 可以连接`
    case 'log':
      return `输出中出现“${r.pattern}”`
    case 'delay':
      return `启动 ${r.seconds} 秒后仍在运行`
    default:
      return '不检查，启动即视为运行中'
  }
}

export const STATUS_LABEL: Record<ServiceStatus, string> = {
  idle: '未启动',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  exited: '已退出',
  crashed: '异常退出'
}

export const ORIGIN_LABEL: Record<ServiceOrigin, string> = { claude: '由 Claude 添加', user: '手动添加', detected: '从项目识别' }

export const isLive = (s: ServiceStatus) => s === 'starting' || s === 'running' || s === 'stopping'

const ERR_RE = /(^|[^\w])(error|err!|exception|traceback|fatal|panic|failed|failure|uncaught|unhandled|refused|cannot|can't|eaddrinuse|enoent|eacces)([^\w]|$)|\w+(error|exception)\b|错误|失败|异常/i
const WARN_RE = /(^|[^\w])(warn|warning|deprecated)([^\w]|$)|警告/i

/** 按内容给输出行分级（很多工具把普通日志也写进 stderr，所以不能只看来源） */
export function levelOf(text: string, prev?: ServiceLogLine): ServiceLogLine['lv'] {
  if (/^\s*(info|debug|trace)\b/i.test(text) && !/\b(error|exception)\b/i.test(text)) return undefined
  if (ERR_RE.test(text)) return 'error'
  if (WARN_RE.test(text)) return 'warn'
  // 错误后面的调用栈（缩进行 / at … / File "…"）跟着算错误
  if (prev?.lv === 'error' && /^(\s+\S|\s*at\s|\s*File\s")/.test(text)) return 'error'
  return undefined
}

/** 从输出里识别本地地址，例如 http://localhost:5173/ */
export function urlsIn(text: string): { url: string; port: number }[] {
  const out: { url: string; port: number }[] = []
  const re = /\bhttps?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w-]+\.local)(?::(\d{2,5}))?(\/[^\s'"<>)\]]*)?/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (!m[2]) continue
    const port = Number(m[2])
    if (!port || port > 65535) continue
    const host = /^(0\.0\.0\.0|\[::\]?)$/.test(m[1]) || m[1] === '[::]' ? 'localhost' : m[1]
    const path = (m[3] || '/').replace(/[.,;:]+$/, '')
    out.push({ url: `${m[0].startsWith('https') ? 'https' : 'http'}://${host}:${port}${path}`, port })
  }
  return out
}

export function fmtUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时 ${m % 60} 分`
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`
}

/** 环境变量文本（每行 KEY=VALUE）↔ 对象 */
export function parseEnvText(t: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of (t || '').split('\n')) {
    if (line.trim().startsWith('#')) continue
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) env[m[1]] = m[2].replace(/^"(.*)"$/, '$1')
  }
  return env
}
export const envToText = (e?: Record<string, string>) => Object.entries(e ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')

/** 从命令里猜端口：--port 3000 / -p 3000 / PORT=3000 / :3000 */
export function guessPort(command: string): number | undefined {
  const res = [
    /(?:--port[= ]|--http-port[= ]|(?:^|\s)-p\s*|\bPORT=|server\.port=)(\d{2,5})\b/i, // --port 5173 / -p 8080 / PORT=3000 / -Dserver.port=8080
    /(?:--(?:listen|bind|addr|address|host)[= ]|(?:^|\s)-[lb]\s+)(?:[\w.-]*|\[[\da-f:]*\]):(\d{2,5})\b/i, // --bind 0.0.0.0:8000 / --addr :8080 / -l tcp:3000
    /(?:^|\s)-l\s+(\d{2,5})\b/, // serve -l 3000
    /\b(?:http\.server|SimpleHTTPServer|runserver|php\s+-S\s+[\w.-]+:)\s*(?:[\w.-]+:)?(\d{2,5})\b/i, // python -m http.server 8000 / manage.py runserver 0.0.0.0:8000
    /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b/
  ]
  for (const re of res) {
    const m = re.exec(command)
    const n = m ? Number(m[1]) : NaN
    if (n > 0 && n < 65536) return n
  }
  return undefined
}

/** Claude 调用 service_add 时的参数 → 就绪判断（port / ready_pattern / ready_delay，都不给就按命令猜端口，再不行等 3 秒） */
export function readyFromToolInput(i: { port?: unknown; ready_pattern?: unknown; ready_delay?: unknown; command?: unknown }): ServiceReady {
  const port = Number(i.port)
  if (port > 0 && port < 65536) return { kind: 'port', port: Math.floor(port) }
  if (typeof i.ready_pattern === 'string' && i.ready_pattern.trim()) return { kind: 'log', pattern: i.ready_pattern.trim() }
  const d = Number(i.ready_delay)
  if (d >= 0 && i.ready_delay !== undefined && i.ready_delay !== null && i.ready_delay !== '') return d === 0 ? { kind: 'none' } : { kind: 'delay', seconds: Math.min(600, d) }
  const g = typeof i.command === 'string' ? guessPort(i.command) : undefined
  return g ? { kind: 'port', port: g } : { kind: 'delay', seconds: 3 }
}
