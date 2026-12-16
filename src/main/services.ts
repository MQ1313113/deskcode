// 服务面板：由 DeskCode 直接托管的长期运行进程（dev server、API、watch、docker compose up …）
// - 服务按项目保存（data/services.json），同项目的所有会话共用
// - 输出直接写到日志文件（data/service-logs/<id>/<runId>.out|.err），DeskCode 定时读取；
//   因此退出 DeskCode 时可以选择“保持运行”，下次启动再接管
// - 停止时连同子进程一起结束（POSIX：进程组 + 进程树；Windows：taskkill /T）
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import net from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { loadShellEnv, run } from './claude'
import { allTaskMeta, dataDir } from './store'
import { notify, resolveRef } from './notify'
import { oplog } from './oplog'
import { onFolderMoved, replacePrefix } from './folders'
import {
  fmtUptime,
  isLive,
  levelOf,
  projectKey,
  urlsIn,
  type BgTaskView,
  type ServiceDef,
  type ServiceInput,
  type ServiceLogLine,
  type ServiceOrigin,
  type ServiceRun,
  type ServiceStatus,
  type ServiceView
} from '@shared/services'

const isWin = process.platform === 'win32'
const isMac = process.platform === 'darwin'
const MAX_LINES = 3000
const MAX_RUNS = 5
const READY_TIMEOUT = 120_000
const RAW_ROTATE = 50 * 1024 * 1024
const LOG_CAP = 20 * 1024 * 1024
/** bash -c CLOSE_FDS <shell> <command>：关闭 0/1/2 以外的全部文件描述符后，exec <shell> -c <command> */
const CLOSE_FDS = 'for f in /dev/fd/*; do n=${f##*/}; case $n in 0|1|2|*[!0-9]*|"") ;; *) eval "exec $n>&-" ;; esac; done; exec "$0" -c "$1"'

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined

// ---------- 持久化 ----------
interface PersistRun {
  taskId?: string
  runId: string
  pid?: number
  startedAt: number
  readyAt?: number
  endedAt?: number
  exitCode?: number | null
  signal?: string | null
  status: ServiceStatus
  stoppedByUser?: boolean
  outOff?: number
  errOff?: number
  fifo?: string
  lastError?: string
  urls?: string[]
}
interface Persist {
  defs: ServiceDef[]
  runs: Record<string, PersistRun[]> // 每个服务最近几次运行（新的在前）
}
let db: Persist = { defs: [], runs: {} }
let saveTimer: NodeJS.Timeout | null = null
const dbPath = () => join(dataDir(), 'services.json')
function saveDb(immediate = false) {
  if (saveTimer) clearTimeout(saveTimer)
  const write = () => {
    saveTimer = null
    for (const l of lives.values()) persistRun(l)
    try {
      const tmp = dbPath() + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp, dbPath())
    } catch (e) {
      console.error('[services] 保存失败', e)
    }
  }
  if (immediate) write()
  else saveTimer = setTimeout(write, 400)
}
const logDir = (id: string) => {
  const d = join(dataDir(), 'service-logs', id)
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
  return d
}

// ---------- 运行时 ----------
interface Tail {
  path: string
  off: number
  carry: Buffer
  carryTicks: number
}
interface Live {
  def: ServiceDef
  run: ServiceRun
  child?: ChildProcess
  stdinFd?: number
  fifo?: string
  out?: Tail
  err?: Tail
  logPath?: string
  logBytes: number
  logBuf: string
  lines: ServiceLogLine[]
  loadedRunId?: string // lines 对应的运行
  seq: number
  emitBuf: ServiceLogLine[]
  timers: NodeJS.Timeout[]
  waiters: (() => void)[]
  interruptedAt?: number
  restarting?: boolean
  portBusyAtStart?: boolean
  actor: 'user' | 'agent' | 'system'
}
const lives = new Map<string, Live>()
const watched = new Set<string>()

const emptyRun = (): ServiceRun => ({ status: 'idle', ports: [], urls: [], canInput: false })

function liveOf(def: ServiceDef): Live {
  let l = lives.get(def.id)
  if (!l) {
    const last = db.runs[def.id]?.[0]
    const run: ServiceRun = emptyRun()
    if (last) Object.assign(run, { runId: last.runId, taskId: last.taskId, startedAt: last.startedAt, readyAt: last.readyAt, endedAt: last.endedAt, exitCode: last.exitCode, signal: last.signal, stoppedByUser: last.stoppedByUser, lastError: last.lastError, status: isLive(last.status) ? 'exited' : last.status, urls: last.urls ?? [] })
    l = { def, run, lines: [], seq: 0, emitBuf: [], timers: [], waiters: [], logBytes: 0, logBuf: '', actor: 'system' }
    lives.set(def.id, l)
  }
  l.def = def
  return l
}

function viewOf(l: Live): ServiceView {
  const runs = (db.runs[l.def.id] ?? []).map((r) => ({ runId: r.runId, startedAt: r.startedAt, endedAt: r.endedAt, exitCode: r.exitCode }))
  return { ...l.def, run: { ...l.run, ports: [...l.run.ports], urls: [...l.run.urls] }, runs }
}

let changeTimer: NodeJS.Timeout | null = null
function changed() {
  if (changeTimer) return
  changeTimer = setTimeout(() => {
    changeTimer = null
    emit('services:changed', { services: listServices(), bg: listBgTasks() })
  }, 120)
}

export function listServices(): ServiceView[] {
  return db.defs.map((d) => viewOf(liveOf(d)))
}

/** also：整理前任务共用的旧文件夹，那里已有的服务整理后仍然看得到 */
export function findService(project: string, ref: string, also?: string): ServiceDef | undefined {
  const p = projectKey(project)
  const a = also ? projectKey(also) : ''
  const r = (ref || '').trim().toLowerCase()
  const inProj = db.defs.filter((d) => d.project === p || (!!a && d.project === a))
  return inProj.find((d) => d.id === ref) ?? inProj.find((d) => d.name.toLowerCase() === r) ?? inProj.find((d) => d.name.toLowerCase().includes(r))
}
export const getService = (id: string) => db.defs.find((d) => d.id === id)
export const isServiceLive = (id: string) => {
  const d = getService(id)
  return !!d && isLive(liveOf(d).run.status)
}

/** 该项目最近使用的会话（服务通知点进去时打开它） */
function taskForProject(project: string, prefer?: string): string | undefined {
  const metas = allTaskMeta()
  if (prefer && metas[prefer]) return prefer
  return Object.values(metas)
    .filter((m) => m.cwd && projectKey(m.cwd) === project)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id
}

// ---------- 增删改 ----------
function normalizeCwd(project: string, cwd: string): string {
  const c = (cwd || '').trim()
  if (!c || c === '.') return project
  if (c.startsWith('~')) return join(homedir(), c.slice(1))
  return isAbsolute(c) ? c : resolve(project, c)
}

export function addService(p: ServiceInput & { project: string; origin: ServiceOrigin; taskId?: string }, actor: 'user' | 'agent' = 'user'): ServiceView {
  const project = projectKey(resolve(p.project))
  const def: ServiceDef = {
    id: 'svc_' + randomUUID().slice(0, 8),
    project,
    name: p.name.trim() || '未命名服务',
    command: p.command.trim(),
    cwd: normalizeCwd(p.project, p.cwd),
    env: p.env && Object.keys(p.env).length ? p.env : undefined,
    ready: p.ready ?? { kind: 'delay', seconds: 3 },
    origin: p.origin,
    createdAt: Date.now(),
    taskId: p.taskId
  }
  if (!def.command) throw new Error('命令不能为空')
  db.defs.push(def)
  saveDb()
  oplog(actor, 'service.add', { taskId: p.taskId, cwd: def.cwd, detail: `${def.name} · ${def.command}` })
  changed()
  return viewOf(liveOf(def))
}

export function updateService(id: string, p: Partial<ServiceInput>, actor: 'user' | 'agent' = 'user'): ServiceView {
  const def = getService(id)
  if (!def) throw new Error('服务不存在')
  if (p.name !== undefined) def.name = p.name.trim() || def.name
  if (p.command !== undefined && p.command.trim()) def.command = p.command.trim()
  if (p.cwd !== undefined) def.cwd = normalizeCwd(def.project, p.cwd)
  if (p.env !== undefined) def.env = Object.keys(p.env).length ? p.env : undefined
  if (p.ready !== undefined) def.ready = p.ready
  def.updatedAt = Date.now()
  saveDb()
  oplog(actor, 'service.update', { cwd: def.cwd, detail: `${def.name} · ${def.command}` })
  changed()
  return viewOf(liveOf(def))
}

export async function removeService(id: string) {
  const def = getService(id)
  if (!def) return
  const l = liveOf(def)
  if (isLive(l.run.status)) await stopService(id, 'user', true)
  db.defs = db.defs.filter((d) => d.id !== id)
  delete db.runs[id]
  lives.delete(id)
  watched.delete(id)
  saveDb()
  try {
    fs.rmSync(join(dataDir(), 'service-logs', id), { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  resolveRef(`service:${id}`)
  oplog('user', 'service.remove', { cwd: def.cwd, detail: def.name })
  changed()
}

// ---------- 输出 ----------
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const utf8 = new TextDecoder('utf-8', { fatal: true })
const utf8Loose = new TextDecoder('utf-8')
let gbk: TextDecoder | null = null
try {
  gbk = isWin ? new TextDecoder('gbk') : null
} catch {
  gbk = null
}
function decode(b: Buffer): string {
  try {
    return utf8.decode(b)
  } catch {
    return gbk ? gbk.decode(b) : utf8Loose.decode(b)
  }
}
function cleanLine(raw: string): string {
  let t = raw.endsWith('\r') ? raw.slice(0, -1) : raw
  if (t.includes('\r')) {
    const segs = t.split('\r').filter((s) => s.length)
    t = segs[segs.length - 1] ?? ''
  }
  t = t.replace(ANSI, '')
  return t.length > 4000 ? t.slice(0, 4000) + ' …' : t
}

function pushLine(l: Live, s: ServiceLogLine['s'], text: string) {
  const prev = l.lines[l.lines.length - 1]
  const lv = s === 'out' || s === 'err' ? levelOf(text, prev) : undefined
  const line: ServiceLogLine = { n: ++l.seq, t: Date.now(), s, lv, text }
  l.lines.push(line)
  if (l.lines.length > MAX_LINES + 200) l.lines.splice(0, l.lines.length - MAX_LINES)
  if (watched.has(l.def.id)) l.emitBuf.push(line)
  // 写入合并日志（用于回看与保存）
  if (l.logPath && l.logBytes < LOG_CAP) {
    const rec = `${line.t}\t${s}\t${lv ?? ''}\t${text}\n`
    l.logBuf += rec
    l.logBytes += Buffer.byteLength(rec)
    if (l.logBytes >= LOG_CAP) l.logBuf += `${Date.now()}\tsys\t\t（日志超过 20 MB，后续内容只保留在内存中）\n`
  }
  if (s === 'out' || s === 'err') {
    // 调用栈续行（at …、File "…"、缩进行）不覆盖前面真正的错误信息
    const prev = l.lines[l.lines.length - 2]
    const stackCont = prev?.lv === 'error' && /^(\s+\S|\s*at\s|\s*File\s")/.test(text)
    if (lv === 'error' && (!stackCont || !l.run.lastError)) l.run.lastError = text.trim().slice(0, 300)
    for (const u of urlsIn(text)) {
      if (!l.run.urls.includes(u.url) && l.run.urls.length < 6) {
        l.run.urls.push(u.url)
        changed()
      }
    }
    const r = l.def.ready
    if (l.run.status === 'starting' && r.kind === 'log' && matchPattern(r.pattern, text)) markReady(l)
  }
}

function matchPattern(p: string, text: string): boolean {
  const m = /^\/(.+)\/([a-z]*)$/.exec(p)
  if (m) {
    try {
      return new RegExp(m[1], m[2]).test(text)
    } catch {
      /* 按普通文字匹配 */
    }
  }
  return text.toLowerCase().includes(p.toLowerCase())
}

function readTail(l: Live, t: Tail | undefined, s: 'out' | 'err', final = false): boolean {
  if (!t) return false
  let size = 0
  try {
    size = fs.statSync(t.path).size
  } catch {
    return false
  }
  if (size < t.off) t.off = 0 // 文件被截断
  let budget = 4 * 1024 * 1024
  while (size > t.off && budget > 0) {
    const len = Math.min(size - t.off, 1024 * 1024)
    const buf = Buffer.alloc(len)
    let fd: number | null = null
    try {
      fd = fs.openSync(t.path, 'r')
      fs.readSync(fd, buf, 0, len, t.off)
    } catch {
      return false
    } finally {
      if (fd !== null) fs.closeSync(fd)
    }
    t.off += len
    budget -= len
    let data = t.carry.length ? Buffer.concat([t.carry, buf]) : buf
    let i: number
    while ((i = data.indexOf(0x0a)) >= 0) {
      pushLine(l, s, cleanLine(decode(data.subarray(0, i))))
      data = data.subarray(i + 1)
    }
    t.carry = Buffer.from(data)
    t.carryTicks = 0
  }
  // 没有换行的半行（比如“请输入：”这种提示），等两轮还没下文就先显示出来
  if (t.carry.length && (final || ++t.carryTicks >= 3)) {
    pushLine(l, s, cleanLine(decode(t.carry)))
    t.carry = Buffer.alloc(0)
    t.carryTicks = 0
  }
  const pending = t.off < size
  // 原始输出文件太大：读完后截断（子进程以追加方式写入，截断后从头继续写）
  if (t.off > RAW_ROTATE && t.off >= size) {
    try {
      fs.truncateSync(t.path, 0)
      t.off = 0
    } catch {
      /* ignore */
    }
  }
  return pending
}

function flushLog(l: Live) {
  if (l.logBuf && l.logPath) {
    try {
      fs.appendFileSync(l.logPath, l.logBuf, 'utf8')
    } catch {
      /* ignore */
    }
  }
  l.logBuf = ''
  if (l.emitBuf.length) {
    emit('services:log', { id: l.def.id, runId: l.run.runId, lines: l.emitBuf })
    l.emitBuf = []
  }
}

/** 读取某次运行保存下来的合并日志（最后 MAX_LINES 行） */
function readRunLog(id: string, runId: string): ServiceLogLine[] {
  const p = join(dataDir(), 'service-logs', id, `${runId}.log`)
  if (!fs.existsSync(p)) return []
  let text = ''
  try {
    const st = fs.statSync(p)
    const len = Math.min(st.size, 3 * 1024 * 1024)
    const buf = Buffer.alloc(len)
    const fd = fs.openSync(p, 'r')
    fs.readSync(fd, buf, 0, len, st.size - len)
    fs.closeSync(fd)
    text = buf.toString('utf8')
    if (len < st.size) text = text.slice(text.indexOf('\n') + 1)
  } catch {
    return []
  }
  const out: ServiceLogLine[] = []
  let n = 0
  for (const row of text.split('\n')) {
    if (!row) continue
    const a = row.split('\t')
    if (a.length < 4) continue
    out.push({ n: ++n, t: Number(a[0]) || 0, s: (a[1] as any) || 'out', lv: (a[2] as any) || undefined, text: a.slice(3).join('\t') })
  }
  return out.slice(-MAX_LINES)
}

export function getLogs(id: string, runId?: string): { runId?: string; lines: ServiceLogLine[] } {
  if (id.startsWith('bg:')) return bgLogs(id.slice(3))
  const def = getService(id)
  if (!def) return { lines: [] }
  const l = liveOf(def)
  if (runId && runId !== l.run.runId) return { runId, lines: readRunLog(id, runId) }
  if (l.run.runId && l.loadedRunId !== l.run.runId && !l.lines.length) {
    l.lines = readRunLog(id, l.run.runId)
    l.seq = l.lines.length
    l.loadedRunId = l.run.runId
  }
  return { runId: l.run.runId, lines: l.lines.slice(-MAX_LINES) }
}

export function setWatched(ids: string[]) {
  watched.clear()
  for (const i of ids) watched.add(i)
  ensureLoops()
}

export function logText(id: string, runId?: string, errorsOnly = false): string {
  const { lines } = getLogs(id, runId)
  return lines
    .filter((x) => !errorsOnly || x.lv === 'error' || x.lv === 'warn')
    .map((x) => (x.s === 'in' ? '> ' : x.s === 'sys' ? '# ' : '') + x.text)
    .join('\n')
}

// ---------- 进程工具 ----------
function alive(pid?: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    return e?.code === 'EPERM'
  }
}

interface PsRow {
  pid: number
  ppid: number
  pgid: number
  cpu: number
  rssKB: number
}
let lastWinCpu = new Map<number, { t: number; at: number }>()

async function psTable(): Promise<PsRow[]> {
  if (!isWin) {
    const r = await run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,pcpu=,rss='], { timeout: 5000 })
    const rows: PsRow[] = []
    for (const line of r.stdout.split('\n')) {
      const a = line.trim().split(/\s+/)
      if (a.length < 5) continue
      rows.push({ pid: Number(a[0]), ppid: Number(a[1]), pgid: Number(a[2]), cpu: Number(a[3]) || 0, rssKB: Number(a[4]) || 0 })
    }
    return rows
  }
  const ps = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.KernelModeTime + $_.UserModeTime)" }'
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 12000 })
  const now = Date.now()
  const rows: PsRow[] = []
  const next = new Map<number, { t: number; at: number }>()
  for (const line of r.stdout.split(/\r?\n/)) {
    const a = line.trim().split(',')
    if (a.length < 4) continue
    const pid = Number(a[0])
    const t = Number(a[3]) || 0 // 100ns
    const prev = lastWinCpu.get(pid)
    const cpu = prev && now > prev.at ? Math.max(0, ((t - prev.t) / 10_000 / (now - prev.at)) * 100) : 0
    next.set(pid, { t, at: now })
    rows.push({ pid, ppid: Number(a[1]), pgid: 0, cpu, rssKB: (Number(a[2]) || 0) / 1024 })
  }
  lastWinCpu = next
  return rows
}

/** 某个进程及其所有后代（含同一进程组的成员） */
function treeOf(rows: PsRow[], root: number): Set<number> {
  const kids = new Map<number, number[]>()
  for (const r of rows) {
    if (!kids.has(r.ppid)) kids.set(r.ppid, [])
    kids.get(r.ppid)!.push(r.pid)
  }
  const set = new Set<number>([root])
  const q = [root]
  while (q.length) {
    const p = q.shift()!
    for (const k of kids.get(p) ?? []) if (!set.has(k)) (set.add(k), q.push(k))
  }
  if (!isWin) for (const r of rows) if (r.pgid === root && !set.has(r.pid)) set.add(r.pid)
  for (const r of rows) if (set.has(r.ppid) && !set.has(r.pid)) set.add(r.pid)
  return set
}

async function listeningPorts(): Promise<Map<number, number[]>> {
  const map = new Map<number, number[]>()
  const add = (pid: number, port: number) => {
    if (!pid || !port) return
    const a = map.get(pid) ?? []
    if (!a.includes(port)) a.push(port)
    map.set(pid, a)
  }
  try {
    if (isMac) {
      const r = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], { timeout: 6000 })
      let pid = 0
      for (const line of r.stdout.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        else if (line.startsWith('n')) add(pid, Number(/:(\d+)$/.exec(line)?.[1]))
      }
    } else if (isWin) {
      const r = await run('netstat', ['-ano', '-p', 'TCP'], { timeout: 8000 })
      const r6 = await run('netstat', ['-ano', '-p', 'TCPv6'], { timeout: 8000 })
      for (const line of (r.stdout + '\n' + r6.stdout).split(/\r?\n/)) {
        const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line)
        if (m) add(Number(m[3]), Number(m[2]))
      }
    } else {
      const r = await run('ss', ['-ltnpH'], { timeout: 5000 })
      for (const line of r.stdout.split('\n')) {
        const m = /\s(\S+):(\d+)\s+\S+\s+users:\((.*)\)/.exec(line)
        if (!m) continue
        for (const pm of m[3].matchAll(/pid=(\d+)/g)) add(Number(pm[1]), Number(m[2]))
      }
    }
  } catch {
    /* ignore */
  }
  return map
}

function canConnect(port: number, host: string, timeout = 800): Promise<boolean> {
  return new Promise((res) => {
    const s = net.connect({ port, host })
    const done = (ok: boolean) => {
      s.removeAllListeners()
      s.destroy()
      res(ok)
    }
    s.setTimeout(timeout, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}
const portOpen = async (port: number) => (await canConnect(port, '127.0.0.1')) || (await canConnect(port, '::1'))

async function procStartTime(pid: number): Promise<number | null> {
  try {
    if (isWin) {
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString('o')`], { timeout: 8000 })
      const t = Date.parse(r.stdout.trim())
      return Number.isFinite(t) ? t : null
    }
    const r = await run('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 4000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } as any })
    const t = Date.parse(r.stdout.trim().replace(/\s+/g, ' '))
    return Number.isFinite(t) ? t : null
  } catch {
    return null
  }
}

function signalTree(pids: Iterable<number>, root: number, sig: NodeJS.Signals) {
  if (!isWin) {
    try {
      process.kill(-root, sig)
    } catch {
      /* 进程组可能已不存在 */
    }
  }
  for (const p of pids) {
    try {
      process.kill(p, sig)
    } catch {
      /* ignore */
    }
  }
}

// ---------- 启动 ----------
function settle(l: Live) {
  const w = l.waiters
  l.waiters = []
  w.forEach((f) => f())
}

/** 等服务进入稳定状态（运行中 / 已退出），最多等 timeout 毫秒 */
export function waitSettled(id: string, timeout = 60_000): Promise<ServiceView | null> {
  const def = getService(id)
  if (!def) return Promise.resolve(null)
  const l = liveOf(def)
  if (l.run.status !== 'starting' && l.run.status !== 'stopping') return Promise.resolve(viewOf(l))
  return new Promise((res) => {
    const t = setTimeout(() => res(viewOf(l)), timeout)
    l.waiters.push(() => {
      clearTimeout(t)
      res(viewOf(l))
    })
  })
}

function clearTimers(l: Live) {
  l.timers.forEach((t) => clearTimeout(t))
  l.timers = []
}

function markReady(l: Live, warn?: string) {
  if (l.run.status !== 'starting') return
  l.run.status = 'running'
  l.run.readyAt = Date.now()
  l.run.readyWarn = warn
  clearTimers(l)
  const took = ((l.run.readyAt - (l.run.startedAt ?? l.run.readyAt)) / 1000).toFixed(1)
  pushLine(l, 'sys', warn ? `⚠ ${warn}，进程仍在运行` : `✓ 已就绪（用时 ${took}s）`)
  const url = l.run.urls[0] ?? (l.def.ready.kind === 'port' ? `http://localhost:${l.def.ready.port}` : '')
  const verb = l.restarting ? '服务已重启' : '服务已启动'
  l.restarting = false
  notify({ kind: 'service', level: 'normal', taskId: taskForProject(l.def.project, l.run.taskId ?? l.def.taskId), ref: `service:${l.def.id}`, title: warn ? `服务已运行，但未就绪：${l.def.name}` : `${verb}：${l.def.name}`, body: warn ? warn : `${url ? url + ' · ' : ''}用时 ${took}s` })
  oplog('system', 'service.ready', { cwd: l.def.cwd, detail: `${l.def.name}${url ? ' · ' + url : ''} · ${took}s${warn ? ' · ' + warn : ''}` })
  persistRun(l)
  saveDb()
  changed()
  settle(l)
  schedulePorts(800)
}

function startReadyCheck(l: Live) {
  const r = l.def.ready
  const started = l.run.startedAt ?? Date.now()
  const timeoutWarn = (what: string) => l.timers.push(setTimeout(() => markReady(l, `${READY_TIMEOUT / 1000} 秒内${what}`), READY_TIMEOUT))
  if (r.kind === 'port' && !l.portBusyAtStart) {
    const tick = async () => {
      if (l.run.status !== 'starting') return
      if (await portOpen(r.port)) return markReady(l)
      if (Date.now() - started < READY_TIMEOUT) l.timers.push(setTimeout(() => void tick(), 400))
    }
    l.timers.push(setTimeout(() => void tick(), 250))
    timeoutWarn(`端口 ${r.port} 没有连上`)
  } else if (r.kind === 'log') {
    timeoutWarn(`输出里没有出现“${r.pattern}”`)
  } else {
    const secs = r.kind === 'delay' ? r.seconds : r.kind === 'port' ? 3 : 0.3
    l.timers.push(setTimeout(() => markReady(l), secs * 1000))
  }
}

export async function startService(id: string, actor: 'user' | 'agent' | 'system' = 'user', taskId?: string): Promise<ServiceView> {
  const def = getService(id)
  if (!def) throw new Error('服务不存在')
  const l = liveOf(def)
  if (isLive(l.run.status)) return viewOf(l)
  if (!fs.existsSync(def.cwd)) throw new Error(`运行目录不存在：${def.cwd}`)

  const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + randomUUID().slice(0, 4)
  const dir = logDir(id)
  const outPath = join(dir, `${runId}.out`)
  const errPath = join(dir, `${runId}.err`)
  l.lines = []
  l.seq = 0
  l.loadedRunId = runId
  l.logPath = join(dir, `${runId}.log`)
  l.logBytes = 0
  l.logBuf = ''
  l.interruptedAt = undefined
  l.actor = actor
  l.run = { status: 'starting', runId, taskId, startedAt: Date.now(), ports: [], urls: [], canInput: false }
  l.out = { path: outPath, off: 0, carry: Buffer.alloc(0), carryTicks: 0 }
  l.err = { path: errPath, off: 0, carry: Buffer.alloc(0), carryTicks: 0 }
  clearTimers(l)

  const shellEnv = await loadShellEnv()
  const env: Record<string, string> = { ...shellEnv, PYTHONUNBUFFERED: '1', ...(def.env ?? {}) }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.CLAUDECODE
  pushLine(l, 'sys', `$ ${def.command}`)
  if (def.ready.kind === 'port' && (await portOpen(def.ready.port))) {
    l.portBusyAtStart = true
    pushLine(l, 'sys', `⚠ 端口 ${def.ready.port} 在启动前就已被占用（可能是别的进程），改为“启动 3 秒后仍在运行”来判断`)
  } else l.portBusyAtStart = false

  const outFd = fs.openSync(outPath, 'a')
  const errFd = fs.openSync(errPath, 'a')
  let stdinSpec: any = 'pipe'
  if (!isWin) {
    // 用命名管道当标准输入：DeskCode 退出后进程不会因为输入被关闭而结束，下次启动还能接着输入
    const fifo = join(dir, `${runId}.in`)
    try {
      execFileSync('mkfifo', [fifo])
      const fd = fs.openSync(fifo, 'r+')
      stdinSpec = fd
      l.stdinFd = fd
      l.fifo = fifo
    } catch {
      l.fifo = undefined
      l.stdinFd = undefined
    }
  }
  let child: ChildProcess
  try {
    if (isWin) {
      child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${def.command}"`], { cwd: def.cwd, env, detached: true, windowsHide: true, windowsVerbatimArguments: true, stdio: [stdinSpec, outFd, errFd] })
    } else {
      const sh = env.SHELL && fs.existsSync(env.SHELL) ? env.SHELL : isMac ? '/bin/zsh' : '/bin/bash'
      // 先关掉从 DeskCode 继承来的其它文件描述符（Chromium 的部分 socket 没有 CLOEXEC），再 exec 到用户的 shell 执行命令：
      // 否则服务会一直占着 DeskCode 的句柄，DeskCode 退出后（选“保持运行”时）可能影响下次启动。PID 不变。
      const wrapper = fs.existsSync('/bin/bash') ? '/bin/bash' : undefined
      child = wrapper
        ? spawn(wrapper, ['-c', CLOSE_FDS, sh, def.command], { cwd: def.cwd, env, detached: true, stdio: [stdinSpec, outFd, errFd] })
        : spawn(sh, ['-c', def.command], { cwd: def.cwd, env, detached: true, stdio: [stdinSpec, outFd, errFd] })
    }
  } catch (e: any) {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
    closeStdin(l)
    l.run = { ...l.run, status: 'crashed', endedAt: Date.now(), lastError: String(e?.message ?? e) }
    pushLine(l, 'sys', `✕ 启动失败：${l.run.lastError}`)
    flushLog(l)
    persistRun(l)
    saveDb()
    changed()
    throw e
  }
  fs.closeSync(outFd)
  fs.closeSync(errFd)
  l.child = child
  l.run.pid = child.pid
  l.run.canInput = !!(l.stdinFd !== undefined || child.stdin)
  child.stdin?.on('error', () => undefined)
  child.on('error', (e) => {
    if (!l.run.pid || !alive(l.run.pid)) {
      l.run.lastError = String(e?.message ?? e)
      onExit(l, null, null, '在 DeskCode 关闭期间已经结束')
    }
  })
  child.on('exit', (code, signal) => onExit(l, code, signal))
  child.unref()

  const list = (db.runs[id] ??= [])
  list.unshift({ runId, taskId, pid: child.pid, startedAt: l.run.startedAt!, status: 'starting', fifo: l.fifo })
  pruneRuns(id)
  resolveRef(`service:${id}`)
  oplog(actor, 'service.start', { taskId, cwd: def.cwd, detail: `${def.name} · PID ${child.pid ?? '?'} · ${def.command}` })
  startReadyCheck(l)
  ensureLoops()
  saveDb()
  changed()
  return viewOf(l)
}

function pruneRuns(id: string) {
  const list = db.runs[id] ?? []
  const drop = list.splice(MAX_RUNS)
  for (const r of drop) {
    for (const ext of ['out', 'err', 'log', 'in']) {
      try {
        fs.rmSync(join(dataDir(), 'service-logs', id, `${r.runId}.${ext}`), { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

function persistRun(l: Live) {
  const r = db.runs[l.def.id]?.find((x) => x.runId === l.run.runId)
  if (!r) return
  Object.assign(r, {
    pid: l.run.pid,
    status: l.run.status,
    readyAt: l.run.readyAt,
    endedAt: l.run.endedAt,
    exitCode: l.run.exitCode,
    signal: l.run.signal,
    stoppedByUser: l.run.stoppedByUser,
    lastError: l.run.lastError,
    urls: l.run.urls,
    outOff: l.out?.off,
    errOff: l.err?.off,
    fifo: l.fifo
  })
}

function closeStdin(l: Live) {
  if (l.stdinFd !== undefined) {
    try {
      fs.closeSync(l.stdinFd)
    } catch {
      /* ignore */
    }
  }
  l.stdinFd = undefined
  if (l.fifo) {
    try {
      fs.rmSync(l.fifo, { force: true })
    } catch {
      /* ignore */
    }
  }
  l.fifo = undefined
}

function onExit(l: Live, code: number | null, signal: NodeJS.Signals | string | null, note?: string) {
  if (!isLive(l.run.status)) return
  clearTimers(l)
  readTail(l, l.out, 'out', true)
  readTail(l, l.err, 'err', true)
  closeStdin(l)
  l.child = undefined
  const viaStop = !!l.run.stoppedByUser
  const viaCtrlC = !viaStop && !!l.interruptedAt && Date.now() - l.interruptedAt < 15_000
  const byUser = viaStop || viaCtrlC
  const known = !l.run.adopted
  const crashed = !byUser && known && (code !== 0 || !!signal)
  const wasStarting = l.run.status === 'starting'
  l.run.status = crashed ? 'crashed' : 'exited'
  l.run.stoppedByUser = byUser
  l.run.exitCode = known ? code : null
  l.run.signal = signal ?? null
  l.run.endedAt = Date.now()
  l.run.canInput = false
  l.run.cpu = undefined
  l.run.memMB = undefined
  l.run.ports = []
  const codeText = !known ? '退出码未知' : signal ? `信号 ${signal}` : `退出码 ${code}`
  pushLine(l, 'sys', byUser ? `■ 已停止（${codeText}）` : `${crashed ? '✕' : '■'} 进程已退出（${codeText}）`)
  // 主进程退出后，同一进程组里残留的子进程（还占着端口的那种）一并结束
  if (!isWin && l.run.pid) {
    const root = l.run.pid
    setTimeout(() => signalTree([], root, 'SIGTERM'), 50)
    setTimeout(() => signalTree([], root, 'SIGKILL'), 3000)
  }
  flushLog(l)
  const name = l.def.name
  const taskId = taskForProject(l.def.project, l.run.taskId ?? l.def.taskId)
  if (l.restarting && byUser) {
    /* 重启的“停止”阶段：等新进程就绪后再提醒 */
  } else if (byUser) {
    const ran = l.run.startedAt ? `运行了 ${fmtUptime(l.run.endedAt - l.run.startedAt)}` : ''
    const how = viaCtrlC ? '按 Ctrl+C 结束' : '已手动停止'
    notify({ kind: 'service', level: 'normal', taskId, ref: `service:${l.def.id}`, title: `服务已停止：${name}`, body: [ran, how].filter(Boolean).join(' · ') })
    oplog('system', 'service.stopped', { cwd: l.def.cwd, detail: `${name} · ${codeText}` })
  } else if (crashed) {
    l.restarting = false
    notify({ kind: 'service', level: 'strong', taskId, ref: `service:${l.def.id}`, title: `服务异常退出：${name}`, body: `${wasStarting ? '启动过程中退出 · ' : ''}${codeText}${l.run.lastError ? ' · ' + l.run.lastError.slice(0, 120) : ''}` })
    oplog('system', 'service.crash', { cwd: l.def.cwd, detail: `${name} · ${codeText}${l.run.lastError ? ' · ' + l.run.lastError.slice(0, 160) : ''}` })
  } else {
    l.restarting = false
    notify({ kind: 'service', level: 'normal', taskId, ref: `service:${l.def.id}`, title: `服务已退出：${name}`, body: note ?? codeText })
    oplog('system', 'service.exit', { cwd: l.def.cwd, detail: `${name} · ${codeText}` })
  }
  persistRun(l)
  saveDb()
  changed()
  settle(l)
  ensureLoops()
}

// ---------- 停止 / 重启 / 输入 ----------
export async function stopService(id: string, actor: 'user' | 'agent' | 'system' = 'user', silent = false, taskId?: string): Promise<ServiceView | null> {
  const def = getService(id)
  if (!def) return null
  const l = liveOf(def)
  if (!isLive(l.run.status) || !l.run.pid) return viewOf(l)
  const pid = l.run.pid
  l.run.stoppedByUser = true
  l.run.status = 'stopping'
  clearTimers(l)
  pushLine(l, 'sys', '■ 正在停止…')
  if (!silent) oplog(actor, 'service.stop', { taskId, cwd: def.cwd, detail: `${def.name} · PID ${pid}` })
  changed()
  const done = new Promise<void>((res) => l.waiters.push(res))
  if (isWin) {
    await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10000 })
  } else {
    const rows = await psTable().catch(() => [] as PsRow[])
    const tree = treeOf(rows, pid)
    signalTree(tree, pid, 'SIGTERM')
    const t0 = Date.now()
    while (Date.now() - t0 < 5000 && [...tree].some(alive)) await new Promise((r) => setTimeout(r, 150))
    if ([...tree].some(alive)) {
      pushLine(l, 'sys', '5 秒内没有退出，强制结束')
      const rows2 = await psTable().catch(() => [] as PsRow[])
      signalTree(new Set([...tree, ...treeOf(rows2, pid)]), pid, 'SIGKILL')
    }
  }
  // 接管来的进程没有 exit 事件：轮询直到消失
  if (l.run.adopted || !l.child) {
    const t0 = Date.now()
    while (Date.now() - t0 < 6000 && alive(pid)) await new Promise((r) => setTimeout(r, 150))
    if (isLive(l.run.status)) onExit(l, null, null)
  }
  await Promise.race([done, new Promise((r) => setTimeout(r, 8000))])
  if (isLive(l.run.status)) onExit(l, null, 'SIGKILL')
  return viewOf(l)
}

export async function restartService(id: string, actor: 'user' | 'agent' = 'user', taskId?: string): Promise<ServiceView> {
  const def = getService(id)
  if (!def) throw new Error('服务不存在')
  const l = liveOf(def)
  oplog(actor, 'service.restart', { taskId, cwd: def.cwd, detail: def.name })
  const wasLive = isLive(l.run.status)
  l.restarting = wasLive
  if (wasLive) await stopService(id, actor, true)
  l.restarting = wasLive
  return startService(id, actor, taskId)
}

export function sendInput(id: string, text: string): boolean {
  const def = getService(id)
  if (!def) return false
  const l = liveOf(def)
  if (!isLive(l.run.status)) return false
  const data = text + (isWin ? '\r\n' : '\n')
  if (l.stdinFd !== undefined) fs.write(l.stdinFd, data, () => undefined)
  else if (l.child?.stdin && !l.child.stdin.destroyed) l.child.stdin.write(data)
  else return false
  pushLine(l, 'in', text)
  oplog('user', 'service.input', { cwd: def.cwd, detail: `${def.name} · 输入 ${text.length} 个字符` })
  return true
}

/** Ctrl+C：POSIX 给整个进程组发 SIGINT；Windows 上没有可靠的办法，等同于停止 */
export async function interruptService(id: string): Promise<'sent' | 'stopped' | 'none'> {
  const def = getService(id)
  if (!def) return 'none'
  const l = liveOf(def)
  if (!isLive(l.run.status) || !l.run.pid) return 'none'
  if (isWin) {
    await stopService(id, 'user')
    return 'stopped'
  }
  l.interruptedAt = Date.now()
  pushLine(l, 'sys', '^C')
  try {
    process.kill(-l.run.pid, 'SIGINT')
  } catch {
    try {
      process.kill(l.run.pid, 'SIGINT')
    } catch {
      /* ignore */
    }
  }
  oplog('user', 'service.interrupt', { cwd: def.cwd, detail: def.name })
  return 'sent'
}

// ---------- 定时：读输出 / 统计 / 端口 ----------
let tailTimer: NodeJS.Timeout | null = null
let statTimer: NodeJS.Timeout | null = null
let portTimer: NodeJS.Timeout | null = null
let portBusy = false
let statBusy = false

function ensureLoops() {
  const live = [...lives.values()].some((l) => isLive(l.run.status))
  // 后台命令的状态由会话事件更新；只有正在查看它的运行日志时才需要轮询。
  const tail = live || [...bg.values()].some((b) => (b.status === 'running' || b.tailPending) && b.tail && watched.has('bg:' + b.id))
  if (tail) {
    if (!tailTimer) tailTimer = setInterval(tailTick, 250)
  } else {
    if (tailTimer) clearInterval(tailTimer)
    tailTimer = null
  }
  if (live) {
    if (!statTimer) statTimer = setInterval(() => void statTick(), isWin ? 5000 : 3000)
    if (!portTimer && !portBusy) schedulePorts(1200)
  } else {
    if (statTimer) clearInterval(statTimer)
    if (portTimer) clearTimeout(portTimer)
    statTimer = portTimer = null
  }
}

function tailTick() {
  for (const l of lives.values()) {
    if (isLive(l.run.status)) {
      readTail(l, l.out, 'out')
      readTail(l, l.err, 'err')
    }
    flushLog(l)
  }
  for (const b of bg.values()) if ((b.status === 'running' || b.tailPending) && b.tail && watched.has('bg:' + b.id)) bgReadTail(b, b.status !== 'running')
  ensureLoops()
}

async function statTick() {
  if (statBusy) return
  const live = [...lives.values()].filter((l) => isLive(l.run.status) && l.run.pid).map((l) => ({ l, run: l.run }))
  if (!live.length) return
  statBusy = true
  try {
    const rows = await psTable()
    const present = new Set(rows.map((r) => r.pid))
    let updated = false
    for (const { l, run } of live) {
      // 查询期间服务可能已停止或重启，不把旧进程的采样写入新的一次运行。
      if (l.run !== run || !isLive(run.status)) continue
      const pid = run.pid!
      if ((run.adopted || !l.child) && rows.length && !present.has(pid) && !alive(pid)) {
        onExit(l, null, null, '在 DeskCode 关闭期间已经结束')
        continue
      }
      const tree = treeOf(rows, pid)
      let cpu = 0
      let kb = 0
      for (const r of rows) if (tree.has(r.pid)) (cpu += r.cpu, (kb += r.rssKB))
      const nextCpu = Math.round(cpu * 10) / 10
      const nextMem = Math.round(kb / 1024)
      if (run.cpu !== nextCpu || run.memMB !== nextMem) {
        run.cpu = nextCpu
        run.memMB = nextMem
        updated = true
      }
    }
    if (updated) changed()
  } catch {
    /* 本轮采样失败，保留上次结果 */
  } finally {
    statBusy = false
  }
}

function schedulePorts(ms: number) {
  if (portTimer) clearTimeout(portTimer)
  portTimer = null
  if (![...lives.values()].some((l) => isLive(l.run.status) && l.run.pid)) return
  portTimer = setTimeout(() => void portTick(), ms)
}

async function portTick() {
  portTimer = null
  const live = [...lives.values()].filter((l) => isLive(l.run.status) && l.run.pid).map((l) => ({ l, run: l.run }))
  if (!live.length || portBusy) return
  portBusy = true
  try {
    const [rows, ports] = await Promise.all([psTable(), listeningPorts()])
    // 子进程可能继承 DeskCode 自己的监听 socket（例如调试端口），这些端口不属于服务
    const own = new Set(ports.get(process.pid) ?? [])
    for (const { l, run } of live) {
      if (l.run !== run || !isLive(run.status)) continue
      const tree = treeOf(rows, run.pid!)
      const set = new Set<number>()
      for (const p of tree) for (const port of ports.get(p) ?? []) if (!own.has(port)) set.add(port)
      const next = [...set].sort((a, b) => a - b).slice(0, 8)
      if (next.join(',') !== l.run.ports.join(',')) {
        l.run.ports = next
        changed()
      }
      // 端口在启动前被占用时：等端口出现在自己的进程树里再算就绪
      if (l.run.status === 'starting' && l.def.ready.kind === 'port' && l.portBusyAtStart && set.has(l.def.ready.port)) markReady(l)
    }
  } catch {
    /* 本轮查询失败，保留下轮重试 */
  } finally {
    portBusy = false
    schedulePorts(6000)
  }
}

// ---------- 退出 / 接管 ----------
export const liveServices = () => [...lives.values()].filter((l) => isLive(l.run.status)).map((l) => viewOf(l))

export async function stopAll() {
  await Promise.all([...lives.values()].filter((l) => isLive(l.run.status)).map((l) => stopService(l.def.id, 'user').catch(() => null)))
}

/** 退出时保持运行：把读取进度记下来，下次启动接着读 */
export function detachAll() {
  for (const l of lives.values()) {
    if (!isLive(l.run.status)) continue
    readTail(l, l.out, 'out')
    readTail(l, l.err, 'err')
    if (l.out) l.out.carry = Buffer.alloc(0)
    if (l.err) l.err.carry = Buffer.alloc(0)
    flushLog(l)
    pushLine(l, 'sys', '… DeskCode 已退出，服务保持运行')
    flushLog(l)
    persistRun(l)
    if (l.stdinFd !== undefined) {
      try {
        fs.closeSync(l.stdinFd)
      } catch {
        /* ignore */
      }
      l.stdinFd = undefined
    }
    oplog('user', 'service.keep', { cwd: l.def.cwd, detail: `${l.def.name} · PID ${l.run.pid}` })
  }
  saveDb(true)
}

export function flushServices() {
  for (const l of lives.values()) flushLog(l)
  saveDb(true)
}

async function adopt() {
  for (const def of db.defs) {
    const last = db.runs[def.id]?.[0]
    if (!last || !isLive(last.status)) continue
    const l = liveOf(def)
    const dir = logDir(def.id)
    const outPath = join(dir, `${last.runId}.out`)
    const errPath = join(dir, `${last.runId}.err`)
    l.logPath = join(dir, `${last.runId}.log`)
    try {
      l.logBytes = fs.statSync(l.logPath).size
    } catch {
      l.logBytes = 0
    }
    l.lines = readRunLog(def.id, last.runId)
    l.seq = l.lines.length
    l.loadedRunId = last.runId
    l.out = { path: outPath, off: last.outOff ?? 0, carry: Buffer.alloc(0), carryTicks: 0 }
    l.err = { path: errPath, off: last.errOff ?? 0, carry: Buffer.alloc(0), carryTicks: 0 }
    let ok = alive(last.pid)
    if (ok && last.pid) {
      const st = await procStartTime(last.pid)
      if (st !== null && Math.abs(st - last.startedAt) > 15_000) ok = false // 进程号被别的程序复用了
    }
    l.run = { status: ok ? (last.status === 'stopping' ? 'running' : last.status) : 'running', runId: last.runId, taskId: last.taskId, pid: last.pid, startedAt: last.startedAt, readyAt: last.readyAt, ports: [], urls: last.urls ?? [], canInput: false, adopted: true, lastError: last.lastError }
    if (ok) {
      if (last.fifo && fs.existsSync(last.fifo)) {
        try {
          l.stdinFd = fs.openSync(last.fifo, 'r+')
          l.fifo = last.fifo
          l.run.canInput = true
        } catch {
          /* ignore */
        }
      }
      readTail(l, l.out, 'out')
      readTail(l, l.err, 'err')
      pushLine(l, 'sys', `↺ DeskCode 已重新启动，接管了仍在运行的进程（PID ${last.pid}）`)
      if (l.run.status === 'starting') startReadyCheck(l)
      oplog('system', 'service.adopt', { cwd: def.cwd, detail: `${def.name} · PID ${last.pid}` })
    } else {
      readTail(l, l.out, 'out', true)
      readTail(l, l.err, 'err', true)
      l.run.status = 'starting' // 让 onExit 正常收尾
      onExit(l, null, null, '在 DeskCode 关闭期间已经结束')
      pushLine(l, 'sys', '（这个服务在 DeskCode 关闭期间已经结束）')
    }
    flushLog(l)
    persistRun(l)
  }
  saveDb()
  if ([...lives.values()].some((l) => isLive(l.run.status))) ensureLoops()
  changed()
}

export function initServices(emitter: Emit) {
  emit = emitter
  try {
    if (fs.existsSync(dbPath())) {
      const raw = JSON.parse(fs.readFileSync(dbPath(), 'utf8'))
      db = { defs: Array.isArray(raw.defs) ? raw.defs : [], runs: raw.runs && typeof raw.runs === 'object' ? raw.runs : {} }
    }
  } catch (e) {
    console.error('[services] 读取失败', e)
  }
  void adopt()
  // 项目文件夹被手动改名：服务跟着项目走，运行目录换到新位置（已在运行的进程不受影响）
  onFolderMoved((m) => {
    let n = 0
    for (const d of db.defs) {
      const p = replacePrefix(d.project, m.from, m.to)
      const c = replacePrefix(d.cwd, m.from, m.to)
      if (p !== null) d.project = projectKey(p)
      if (c !== null) d.cwd = c
      if (p !== null || c !== null) n++
    }
    for (const b of bg.values()) {
      const p = replacePrefix(b.project, m.from, m.to)
      if (p !== null) b.project = projectKey(p)
    }
    if (n) saveDb(true)
    changed()
  })
}

export function logDirOf(id: string) {
  return logDir(id)
}

// ---------- Claude 的后台命令（只读：看输出、停止） ----------
interface Bg extends BgTaskView {
  tail?: Tail
  tailPending?: boolean // 已结束，但本轮 4 MB 读取预算内尚未读完
  lines: ServiceLogLine[]
  seq: number
}
const bg = new Map<string, Bg>()
let bgStopper: (taskId: string, bgId: string) => Promise<boolean> = async () => false
export function setBgStopper(fn: typeof bgStopper) {
  bgStopper = fn
}

export function listBgTasks(): BgTaskView[] {
  return [...bg.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 40)
    .map(({ tail: _t, tailPending: _p, lines: _l, seq: _s, ...v }) => ({ ...v }))
}

export function bgUpsert(p: Partial<BgTaskView> & { id: string; taskId: string }) {
  let b = bg.get(p.id)
  if (!b) {
    if (!p.command && !p.description) return
    b = { id: p.id, taskId: p.taskId, project: projectKey(p.project ?? ''), command: '', description: '', status: 'running', startedAt: Date.now(), canStop: true, lines: [], seq: 0 }
    bg.set(p.id, b)
    oplog('agent', 'service.bg.start', { taskId: p.taskId, detail: p.command || p.description })
  }
  const prevStatus = b.status
  Object.assign(b, Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)))
  if (p.project) b.project = projectKey(p.project)
  if (b.outputFile && (!b.tail || b.tail.path !== b.outputFile)) b.tail = { path: b.outputFile, off: 0, carry: Buffer.alloc(0), carryTicks: 0 }
  if (b.status !== 'running') {
    b.canStop = false
    b.endedAt ??= Date.now()
    if (prevStatus === 'running') {
      if (b.tail) bgReadTail(b, true)
      oplog('system', 'service.bg.end', { taskId: b.taskId, detail: `${b.command || b.description} · ${b.status}` })
    }
  }
  ensureLoops()
  changed()
}

/** 会话进程结束：它的后台命令也随之结束 */
export function bgEndForTask(taskId: string) {
  for (const b of bg.values()) if (b.taskId === taskId && b.status === 'running') bgUpsert({ id: b.id, taskId, status: 'stopped' })
}
export const bgRunningFor = (taskId: string) => [...bg.values()].some((b) => b.taskId === taskId && b.status === 'running')

function bgReadTail(b: Bg, final = false) {
  const l: Live = { def: { id: 'bg:' + b.id, ready: { kind: 'none' } } as any, run: emptyRun(), lines: b.lines, seq: b.seq, emitBuf: [], timers: [], waiters: [], logBytes: 0, logBuf: '', actor: 'agent' }
  b.tailPending = readTail(l, b.tail, 'out', final)
  b.lines = l.lines
  b.seq = l.seq
  if (l.emitBuf.length) emit('services:log', { id: 'bg:' + b.id, lines: l.emitBuf })
}

function bgLogs(id: string): { lines: ServiceLogLine[] } {
  const b = bg.get(id)
  if (!b) return { lines: [] }
  if (b.tail) bgReadTail(b, b.status !== 'running')
  return { lines: b.lines.slice(-MAX_LINES) }
}

export async function stopBgTask(id: string): Promise<boolean> {
  const b = bg.get(id)
  if (!b || b.status !== 'running') return false
  oplog('user', 'service.bg.stop', { taskId: b.taskId, detail: b.command || b.description })
  const ok = await bgStopper(b.taskId, id)
  if (!ok) bgUpsert({ id, taskId: b.taskId, status: 'stopped' })
  return ok
}
