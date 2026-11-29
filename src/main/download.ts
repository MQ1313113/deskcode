/**
 * 安装包下载器：多连接分段并行 + 断点续传 + 网络波动自动重连 + 慢速时自动测试加速线路。
 *
 * 为什么要这样做：
 * - 旧实现是一条连接从头下到尾，Wi-Fi / VPN / 代理一重连（Chromium 报 ERR_NETWORK_CHANGED）整包作废；
 * - 国内直连 GitHub 单连接往往只有几百 KB/s，130 MB 的安装包要下很久，越久越容易碰上网络波动。
 *
 * 做法：
 * - 文件切成 4 MB 的块，开 4 条连接并行下载，每块按位置写入 .part 文件；
 *   每条连接用独立的内存会话（session partition），保证真的是 4 条 TCP 连接（HTTP/2 下同一会话会复用成一条）。
 * - 任何网络错误都只重试出错的那一块，并且从这一块已经收到的位置接着下（Range 请求）；
 *   连续 20 秒没收到数据就当作连接卡死，断开重连；整体超过 2 分钟没有任何进展才算失败。
 * - 已完成的块记在 .part.json 里：失败后重试、甚至重启应用后再下载，都会从断点继续。
 * - 直连较慢（< 1 MB/s）或连不上时，自动测试几条公共加速线路，哪条快用哪条，块级别随时切换；
 *   不管经过哪条线路，最终文件都必须和 GitHub 官方的 SHA-256 一致（由调用方校验）。
 */
import { net, powerMonitor, session, type Session } from 'electron'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'

export interface DlSource {
  id: string
  label: string // 显示给用户：GitHub 直连 / ghfast.top 加速
  url: string
  headers: Record<string, string> // 只用于第一跳（私有仓库的 Token 只发给 GitHub 接口）
  resolve: boolean // 先解析一次跳转，拿到签名下载地址后直接请求它（省掉每块一次跳转）
  mirror: boolean
  base?: number // 还没测出速度时的优先级分数
}
export interface DlProgress {
  received: number
  total: number
  speed: number
  via: string
  conns: number
  note?: string
}
export interface DlOptions {
  dest: string
  key: string // 断点续传的身份：文件名 + 大小 + 校验值，变了就从头下载
  size?: number
  sources: DlSource[]
  candidates?: DlSource[] // 直连慢时才去测试的加速线路
  proxy: string
  ua: string
  signal: AbortSignal
  onProgress: (p: DlProgress) => void
  log: (msg: string) => void
  conns?: number
}
export interface DlResult {
  path: string
  size: number
  viaMirror: boolean
  used: string[]
  retries: number
  resumedFrom: number
}

const CHUNK = 4 * 1024 * 1024
const DEFAULT_CONNS = 4
const HEAD_TIMEOUT = 25_000 // 发出请求到收到响应头
const READ_STALL = 20_000 // 两次收到数据之间的最长间隔
const FAIL_NO_PROGRESS = 120_000 // 整体这么久没有任何新数据才算失败
const SLOW = 1024 * 1024 // 低于 1 MB/s 认为直连较慢
const RESOLVE_TTL = 10 * 60_000 // GitHub 签名下载地址约 1 小时过期，这里 10 分钟就重新解析一次
const env = (k: string, d: number) => Number(process.env[k]) || d

export class HttpError extends Error {
  constructor(
    public status: number,
    msg?: string
  ) {
    super(msg || `HTTP ${status}`)
  }
}

/** 各种网络错误的中文说明（下载 / 检查更新共用） */
export function netErrorText(e: unknown): string {
  const m = String((e as any)?.message || e)
  if (/ERR_NETWORK_CHANGED/i.test(m)) return '网络发生了切换（Wi-Fi、VPN 或代理重新连接），连接被中断'
  if (/ERR_NETWORK_IO_SUSPENDED/i.test(m)) return '电脑休眠导致连接中断'
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_ADDRESS_UNREACHABLE/i.test(m)) return '网络不可用'
  if (/ERR_PROXY|ERR_TUNNEL/i.test(m)) return '代理连接失败'
  if (/stall|ERR_TIMED_OUT|ETIMEDOUT|timeout/i.test(m)) return '连接长时间没有数据'
  if (/ERR_CONNECTION_|ECONNRESET|ECONNREFUSED|ERR_EMPTY_RESPONSE|ERR_HTTP2|ERR_QUIC|ERR_SPDY|ERR_CONTENT_LENGTH_MISMATCH|ERR_INCOMPLETE_CHUNKED|short read|socket|fetch failed/i.test(m)) return '连接中途断开'
  if (/ERR_SSL|ERR_CERT/i.test(m)) return '安全连接失败（可能被网络拦截）'
  if (e instanceof HttpError) return `服务器返回 ${e.status}`
  return m
}
/** 进度条下方的简短提示 */
function shortNet(e: unknown): string {
  const m = String((e as any)?.message || e)
  if (/ERR_NETWORK_CHANGED/i.test(m)) return '网络切换'
  if (/ERR_NETWORK_IO_SUSPENDED/i.test(m)) return '电脑休眠后恢复'
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE/i.test(m)) return '网络暂时不可用'
  if (/ERR_PROXY|ERR_TUNNEL/i.test(m)) return '代理连接失败'
  if (e instanceof HttpError) return `服务器返回 ${e.status}`
  return '网络波动'
}
/** 值得自动重试的错误（网络类）；HTTP 4xx、校验失败、取消等不算 */
export function isTransient(e: unknown): boolean {
  if (e instanceof HttpError) return e.status >= 500 || e.status === 429 || e.status === 408
  const m = String((e as any)?.message || e)
  return /ERR_|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|timeout|stall|short read|socket|fetch failed|network/i.test(m)
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })

async function dlSession(name: string, proxy: string): Promise<Session> {
  const s = session.fromPartition(name, { cache: false })
  try {
    await s.setProxy(proxy ? { proxyRules: proxy } : { mode: 'system' })
  } catch {
    /* 代理设置失败就用默认 */
  }
  return s
}

/** 只看跳转去向，不下载内容 */
function peek(ses: Session, url: string, headers: Record<string, string>, signal: AbortSignal): Promise<{ status: number; location: string }> {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, method: 'GET', redirect: 'manual', session: ses })
    for (const [k, v] of Object.entries(headers)) req.setHeader(k, v)
    let done = false
    const timer = setTimeout(() => fail(new Error('timeout')), HEAD_TIMEOUT)
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      fn()
    }
    const fail = (e: Error) =>
      finish(() => {
        try {
          req.abort()
        } catch {
          /* 忽略 */
        }
        reject(e)
      })
    const onAbort = () => fail(new Error(String((signal.reason as any)?.message || 'aborted')))
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort)
    req.on('redirect', (status, _m, location) =>
      finish(() => {
        resolve({ status, location })
        req.abort()
      })
    )
    req.on('response', (res) =>
      finish(() => {
        resolve({ status: res.statusCode, location: '' })
        res.on('data', () => undefined)
        res.on('error', () => undefined)
        req.abort()
      })
    )
    req.on('error', (e) => finish(() => reject(e)))
    req.end()
  })
}

interface Chunk {
  i: number
  start: number
  end: number // 含
  got: number
  done: boolean
  busy: boolean
}
interface SrcState extends DlSource {
  speed: number // 单连接速度（字节/秒，指数平均）
  fails: number // 连续失败次数
  coolUntil: number
  dead: boolean
  resolved?: { url: string; at: number }
  resolving?: Promise<string>
  reresolves: number
  bytes: number
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host
  } catch {
    return u
  }
}

export async function download(o: DlOptions): Promise<DlResult> {
  const conns = Math.max(1, Math.min(8, o.conns || env('DESKCODE_DL_CONNS', DEFAULT_CONNS)))
  const chunkSize = env('DESKCODE_DL_CHUNK', CHUNK)
  const stallMs = env('DESKCODE_DL_STALL_MS', READ_STALL)
  const failMs = env('DESKCODE_DL_FAIL_MS', FAIL_NO_PROGRESS)
  const slow = env('DESKCODE_DL_SLOW', SLOW)
  const part = `${o.dest}.part`
  const metaFile = `${o.dest}.part.json`
  const inner = new AbortController()
  const onOuter = () => inner.abort(o.signal.reason)
  if (o.signal.aborted) throw new Error(String(o.signal.reason?.message || 'cancel'))
  o.signal.addEventListener('abort', onOuter)
  const signal = inner.signal

  const mk = (s: DlSource): SrcState => ({ ...s, speed: 0, fails: 0, coolUntil: 0, dead: false, reresolves: 0, bytes: 0 })
  const sources: SrcState[] = o.sources.map(mk)
  const candidates = (o.candidates || []).map(mk)
  const sessions: Session[] = []
  for (let i = 0; i < conns; i++) sessions.push(await dlSession(`deskcode-dl-${i}`, o.proxy))
  const probeSes = await dlSession('deskcode-dl-probe', o.proxy)

  let fatal = null as Error | null
  let lastErr = null as unknown
  let lastErrAt = 0
  let retries = 0
  const startedAt = Date.now()
  let lastDataAt = Date.now()
  let probing = false
  let probed = false
  const active = new Map<number, SrcState>()
  const errKinds = new Set<string>()

  const die = (e: Error) => {
    if (!fatal) fatal = e
    inner.abort(e)
  }

  // ---------- 选线路 ----------
  const score = (s: SrcState) => (s.speed > 0 ? s.speed : (s.base ?? 1))
  const pickSource = (): SrcState | null => {
    const alive = sources.filter((s) => !s.dead)
    if (!alive.length) return null
    const now = Date.now()
    const ready = alive.filter((s) => s.coolUntil <= now)
    const pool = ready.length ? ready : [...alive].sort((a, b) => a.coolUntil - b.coolUntil).slice(0, 1)
    return pool.reduce((a, b) => (score(b) > score(a) ? b : a))
  }

  /** 拿到实际请求的地址：直连先解析出签名地址（多条连接共用一次解析） */
  const urlFor = async (s: SrcState, ses: Session): Promise<{ url: string; headers: Record<string, string> }> => {
    const plain = { 'User-Agent': o.ua }
    if (!s.resolve) return { url: s.url, headers: { ...s.headers, 'User-Agent': o.ua } }
    if (s.resolved && Date.now() - s.resolved.at < RESOLVE_TTL) return { url: s.resolved.url, headers: s.resolved.url === s.url ? { ...s.headers } : plain }
    if (!s.resolving) {
      s.resolving = (async () => {
        try {
          const r = await peek(ses, s.url, s.headers, signal)
          if (r.status >= 300 && r.status < 400 && r.location) {
            s.resolved = { url: r.location, at: Date.now() }
            return r.location
          }
          if (r.status === 404 || r.status === 410) throw new HttpError(r.status, 'not found')
          if (r.status === 401 || r.status === 403) throw new HttpError(r.status)
          if (r.status >= 400) throw new HttpError(r.status)
          s.resolved = { url: s.url, at: Date.now() } // 没有跳转：地址本身就能下载
          return s.url
        } finally {
          s.resolving = undefined
        }
      })()
    }
    const url = await s.resolving
    return { url, headers: url === s.url ? { ...s.headers } : plain }
  }

  // ---------- 发一个 Range 请求，边收边写 ----------
  async function fetchRange(ses: Session, url: string, headers: Record<string, string>, start: number, end: number, total: number, sink: (b: Uint8Array) => Promise<void>, expectStatus = 206, deadlineMs = 0) {
    const c = new AbortController()
    const kill = () => c.abort(signal.reason)
    if (signal.aborted) throw new Error('aborted')
    signal.addEventListener('abort', kill)
    const deadline = deadlineMs ? setTimeout(() => c.abort(new Error('timeout')), deadlineMs) : undefined
    let timer = setTimeout(() => c.abort(new Error('stall')), HEAD_TIMEOUT)
    const bump = () => {
      clearTimeout(timer)
      timer = setTimeout(() => c.abort(new Error('stall')), stallMs)
    }
    try {
      const h: Record<string, string> = { ...headers }
      if (expectStatus === 206) h.Range = `bytes=${start}-${end}`
      const res = await ses.fetch(url, { headers: h, signal: c.signal })
      if (res.status !== expectStatus) {
        void res.body?.cancel().catch(() => undefined)
        throw new HttpError(res.status, res.status === 200 && expectStatus === 206 ? 'no-range' : undefined)
      }
      if (expectStatus === 206) {
        const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(res.headers.get('content-range') || '')
        if (!m || Number(m[1]) !== start || (m[3] !== '*' && total && Number(m[3]) !== total)) {
          void res.body?.cancel().catch(() => undefined)
          throw new HttpError(416, `content-range 不符：${res.headers.get('content-range')}`)
        }
      }
      if (!res.body) throw new Error('short read')
      const reader = res.body.getReader()
      bump()
      let want = end - start + 1
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bump()
        if (!value?.length) continue
        const v = expectStatus === 206 && value.length > want ? value.subarray(0, want) : value
        await sink(v)
        want -= v.length
        if (expectStatus === 206 && want <= 0) {
          void reader.cancel().catch(() => undefined)
          break
        }
      }
    } catch (e: any) {
      // 被我们自己的计时器打断时，报“卡住”而不是笼统的 aborted
      if (c.signal.aborted && !signal.aborted && ['stall', 'timeout'].includes(String(c.signal.reason?.message))) throw new Error(String(c.signal.reason.message))
      throw e
    } finally {
      clearTimeout(timer)
      clearTimeout(deadline)
      signal.removeEventListener('abort', kill)
    }
  }

  // ---------- 文件大小 ----------
  let total = o.size || 0
  if (!total) {
    // 发布信息里没有大小：用第一条可用线路问一下（只要 1 个字节）
    for (let attempt = 0; !total && attempt < 6; attempt++) {
      const s = pickSource()
      if (!s) break
      try {
        const { url, headers } = await urlFor(s, sessions[0])
        const tc = new AbortController()
        const kill = () => tc.abort(signal.reason)
        signal.addEventListener('abort', kill)
        const tt = setTimeout(() => tc.abort(new Error('timeout')), HEAD_TIMEOUT)
        const res = await sessions[0].fetch(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal: tc.signal }).finally(() => (clearTimeout(tt), signal.removeEventListener('abort', kill)))
        const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')
        void res.body?.cancel().catch(() => undefined)
        if (res.status === 206 && m) total = Number(m[1])
        else if (res.status === 200) break // 不支持分段，下面走单连接
        else throw new HttpError(res.status)
      } catch (e) {
        if (signal.aborted) throw e
        if (!isTransient(e)) throw e
        lastErr = e
        await sleep(1000 * (attempt + 1), signal)
      }
    }
  }

  // ---------- 断点续传 ----------
  const chunks: Chunk[] = []
  let resumedFrom = 0
  if (total) {
    for (let i = 0, s = 0; s < total; i++, s += chunkSize) chunks.push({ i, start: s, end: Math.min(total, s + chunkSize) - 1, got: 0, done: false, busy: false })
    try {
      const m = JSON.parse(readFileSync(metaFile, 'utf8')) as { key: string; size: number; chunk: number; done: number[] }
      if (m.key === o.key && m.size === total && m.chunk === chunkSize && existsSync(part)) {
        for (const i of m.done) if (chunks[i]) (chunks[i].done = true), (resumedFrom += chunks[i].end - chunks[i].start + 1)
      }
    } catch {
      /* 没有或损坏：从头下载 */
    }
    if (!resumedFrom) {
      rmSync(part, { force: true })
      rmSync(metaFile, { force: true })
    } else o.log(`从断点继续：已有 ${(resumedFrom / 1048576).toFixed(1)} MB / ${(total / 1048576).toFixed(1)} MB`)
  } else {
    rmSync(part, { force: true })
    rmSync(metaFile, { force: true })
  }
  const saveMeta = () => {
    try {
      writeFileSync(metaFile, JSON.stringify({ key: o.key, size: total, chunk: chunkSize, done: chunks.filter((c) => c.done).map((c) => c.i) }))
    } catch {
      /* 写不了只是不能续传 */
    }
  }

  // ---------- 进度 / 速度 / 看门狗 ----------
  let received = resumedFrom
  const buckets: number[] = []
  let bucketBytes = 0
  let speed = 0
  const emit = () => {
    const now = Date.now()
    let note: string | undefined
    if (probing) note = '直连较慢，正在测试加速线路…'
    else if (now - lastErrAt < 8000 && now - lastDataAt > 1500) note = `${shortNet(lastErr)}，正在自动重连…`
    else if (now - lastDataAt > 8000) note = '网络较慢，正在等待数据…'
    const counts = new Map<string, number>()
    for (const s of active.values()) counts.set(s.label, (counts.get(s.label) || 0) + 1)
    const via = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || pickSource()?.label || ''
    o.onProgress({ received, total, speed, via, conns: active.size, note })
  }
  const onPower = () => (lastDataAt = Date.now())
  powerMonitor.on('resume', onPower)
  const tick = setInterval(() => {
    buckets.push(bucketBytes)
    bucketBytes = 0
    if (buckets.length > 8) buckets.shift()
    speed = buckets.length ? Math.round(buckets.reduce((a, b) => a + b, 0) / (buckets.length * 0.5)) : 0
    emit()
    const now = Date.now()
    if (now - lastDataAt > failMs) die(new Error(`下载 ${Math.round(failMs / 1000)} 秒没有任何进展（${netErrorText(lastErr || 'stall')}）`))
    // 直连较慢或一直连不上：测试加速线路
    if (!probed && candidates.length && total) {
      const remain = total - received
      const elapsed = now - startedAt
      const directFailing = sources.every((s) => !s.mirror) && retries >= 3 && received - resumedFrom < 256 * 1024
      if ((elapsed > 8000 && speed < slow && remain > 8 * 1024 * 1024) || directFailing) {
        probed = true
        void probe()
      }
    }
  }, 500)

  const account = (s: SrcState, n: number) => {
    received += n
    bucketBytes += n
    s.bytes += n
    lastDataAt = Date.now()
  }

  async function probe() {
    probing = true
    const perConn = Math.max(speed / Math.max(1, active.size), ...sources.map((s) => s.speed))
    o.log(`直连约 ${(speed / 1024).toFixed(0)} KB/s，开始测试 ${candidates.length} 条加速线路`)
    const len = 512 * 1024
    const at = Math.max(0, Math.min(total - len, Math.floor(total / 2)))
    const results = await Promise.all(
      candidates.map(async (c) => {
        const t0 = Date.now()
        let got = 0
        try {
          await fetchRange(probeSes, c.url, { ...c.headers, 'User-Agent': o.ua }, at, at + len - 1, total, async (b) => void (got += b.length), 206, 12_000)
          const sp = got / Math.max(0.05, (Date.now() - t0) / 1000)
          return { c, sp, ok: got >= len }
        } catch (e) {
          return { c, sp: got / Math.max(0.05, (Date.now() - t0) / 1000), ok: false, e }
        }
      })
    )
    probing = false
    if (signal.aborted) return
    const good = results.filter((r) => r.ok && r.sp > Math.max(perConn * 1.5, 64 * 1024)).sort((a, b) => b.sp - a.sp)
    o.log(`线路测试：${results.map((r) => `${hostOf(r.c.url)} ${r.ok ? `${(r.sp / 1024).toFixed(0)} KB/s` : `失败（${netErrorText((r as any).e)}）`}`).join('，')}`)
    for (const r of good.slice(0, 2)) {
      r.c.speed = r.sp
      sources.push(r.c)
    }
    if (good.length) o.log(`改用 ${good[0].c.label}（约 ${(good[0].sp / 1024).toFixed(0)} KB/s），直连作为备用`)
  }

  const fh: FileHandle = await open(part, existsSync(part) ? 'r+' : 'w+')
  try {
    if (!total || !chunks.length) {
      await single()
    } else {
      emit()
      await Promise.all(Array.from({ length: Math.min(conns, chunks.filter((c) => !c.done).length) }, (_, i) => worker(i)))
      if (fatal) throw fatal
      if (signal.aborted) throw new Error(String(signal.reason?.message || 'cancel'))
      if (chunks.some((c) => !c.done)) throw new Error('下载未完成')
    }
    await fh.sync().catch(() => undefined)
    await fh.close()
    const size = statSync(part).size
    if (total && size !== total) throw new Error(`下载的文件大小不对（${size} / ${total}）`)
    rmSync(o.dest, { force: true })
    renameSync(part, o.dest)
    rmSync(metaFile, { force: true })
    const used = [...sources, ...candidates].filter((s) => s.bytes > 0)
    return { path: o.dest, size, viaMirror: used.some((s) => s.mirror), used: used.map((s) => `${s.label} ${(s.bytes / 1048576).toFixed(1)} MB`), retries, resumedFrom }
  } catch (e) {
    await fh.close().catch(() => undefined)
    throw fatal || e
  } finally {
    clearInterval(tick)
    powerMonitor.removeListener('resume', onPower)
    o.signal.removeEventListener('abort', onOuter)
    for (const s of [...sessions, probeSes]) void s.closeAllConnections().catch(() => undefined)
  }

  // ---------- 并行下载的一条连接 ----------
  async function worker(w: number) {
    const ses = sessions[w]
    for (;;) {
      if (fatal || signal.aborted) return
      const c = chunks.find((x) => !x.done && !x.busy)
      if (!c) return
      c.busy = true
      try {
        await runChunk(w, ses, c)
      } finally {
        c.busy = false
        active.delete(w)
      }
    }
  }

  async function runChunk(w: number, ses: Session, c: Chunk) {
    let fails = 0
    while (!c.done) {
      if (fatal || signal.aborted) return
      const s = pickSource()
      if (!s) return die(new Error(`所有下载线路都失败了（${netErrorText(lastErr)}）`))
      active.set(w, s)
      const t0 = Date.now()
      let bytes = 0
      try {
        const { url, headers } = await urlFor(s, ses)
        await fetchRange(ses, url, headers, c.start + c.got, c.end, total, async (b) => {
          await fh.write(b, 0, b.length, c.start + c.got)
          c.got += b.length
          bytes += b.length
          account(s, b.length)
        })
        if (c.start + c.got <= c.end) throw new Error('short read')
        c.done = true
        saveMeta()
        s.fails = 0
        const sec = (Date.now() - t0) / 1000
        if (bytes > 256 * 1024 && sec > 0) s.speed = s.speed ? s.speed * 0.6 + (bytes / sec) * 0.4 : bytes / sec
      } catch (e: any) {
        if (signal.aborted) return
        if (['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EIO'].includes(e?.code)) return die(new Error(e.code === 'ENOSPC' ? '磁盘空间不足，无法保存安装包。' : `无法写入安装包（${e.code}）`))
        lastErr = e
        lastErrAt = Date.now()
        retries++
        const kind = `${s.label}:${e instanceof HttpError ? e.status : netErrorText(e)}`
        if (!errKinds.has(kind)) {
          errKinds.add(kind)
          o.log(`${s.label} 第 ${c.i + 1} 块出错（${String(e?.message || e).slice(0, 120)}），自动重试`)
        }
        if (bytes > 0) fails = 0
        fails++
        s.fails++
        if (bytes > 0) s.fails = 1
        if (e instanceof HttpError) {
          if (e.status === 200 || e.status === 416) {
            // 这条线路不支持分段下载（或返回的范围 / 文件大小不对，比如镜像缓存了旧文件）：不再用它
            s.dead = true
            if (!sources.some((x) => !x.dead)) return die(new Error(e.status === 200 ? '下载服务器不支持断点续传，请到发布页手动下载。' : '下载到的安装包与发布信息不一致，请重新检查更新。'))
            continue
          }
          if (!s.mirror && s.resolve && s.resolved && s.resolved.url !== s.url && [400, 401, 403, 404, 410].includes(e.status)) {
            // 签名下载地址过期：重新解析
            s.resolved = undefined
            if (++s.reresolves > 8) return die(new Error(`GitHub 下载地址反复失效（HTTP ${e.status}）`))
            continue
          }
          if (!s.mirror && [401, 403, 404, 410].includes(e.status)) return die(new Error(e.status === 404 || e.status === 410 ? '安装包不存在（发布可能被撤回），请重新检查更新。' : `GitHub 拒绝了下载请求（HTTP ${e.status}）`))
          if (s.mirror && e.status < 500 && e.status !== 429) s.dead = true
        }
        if (s.mirror && s.fails >= 3) s.coolUntil = Date.now() + 30_000
        if (!s.mirror && s.fails >= 4 && sources.some((x) => x !== s && !x.dead)) s.coolUntil = Date.now() + 15_000
        active.delete(w)
        // 网络切换后给系统一点时间把新网络准备好
        const base = /ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED|ERR_INTERNET_DISCONNECTED/i.test(String(e?.message)) ? 1500 : 600
        await sleep(Math.min(15_000, base * 2 ** Math.min(fails - 1, 5)) + Math.random() * 400, signal)
      }
    }
  }

  // ---------- 服务器不支持分段：单连接，失败后从头再来 ----------
  async function single() {
    for (let attempt = 1; ; attempt++) {
      const s = pickSource()
      if (!s) throw new Error('没有可用的下载线路')
      active.set(0, s)
      let got = 0
      try {
        await fh.truncate(0)
        received = 0
        const { url, headers } = await urlFor(s, sessions[0])
        await fetchRange(
          sessions[0],
          url,
          headers,
          0,
          Number.MAX_SAFE_INTEGER,
          0,
          async (b) => {
            await fh.write(b, 0, b.length, got)
            got += b.length
            account(s, b.length)
          },
          200
        )
        return
      } catch (e) {
        if (signal.aborted || fatal) throw fatal || e
        lastErr = e
        lastErrAt = Date.now()
        retries++
        if (!isTransient(e) || attempt >= 4) throw e
        o.log(`下载中断（${netErrorText(e)}），${attempt * 3} 秒后从头重试`)
        await sleep(attempt * 3000, signal)
      } finally {
        active.delete(0)
      }
    }
  }
}

/** 整个文件的 SHA-256 */
export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256')
  const rs = createReadStream(path, { highWaterMark: 1024 * 1024 })
  for await (const b of rs) h.update(b as Buffer)
  return h.digest('hex')
}

/** 内置的公共下载加速线路（只用于公开仓库；文件始终用 GitHub 官方 SHA-256 校验） */
export const BUILTIN_MIRRORS = ['https://ghfast.top/', 'https://gh-proxy.com/', 'https://gh-proxy.org/', 'https://ghproxy.net/']
export function mirrorLabel(prefix: string) {
  return `${hostOf(prefix)} 加速`
}

