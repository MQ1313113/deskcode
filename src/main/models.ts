// 读取 supportedModels()，不发送用户消息。探测不加载用户 hooks/MCP，也不持久化会话。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { FALLBACK_MODELS, toEntries, type RawModel } from '@shared/models'
import type { ModelList } from '@shared/types'
import { buildSpawnEnv, findClaude, type ClaudeLocation } from './claude'
import { loadSdk } from './engine'
import { oplog } from './oplog'
import { dataDir } from './store'

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined
export function initModels(fn: Emit) { emit = fn }

// 0.3.10 的缓存不含能力字段，不能继续命中；未知能力仍可由旧 CLI 实报并缓存。
const CACHE_SCHEMA = 2
interface CacheRec { schema: number; fp: string; list: ModelList }
const mem = new Map<string, CacheRec>()
const inflight = new Map<string, Promise<ModelList>>()
let diskLoaded = false
const STALE_MS = 60 * 60 * 1000
const cacheFile = () => join(dataDir(), 'models.json')
function loadDisk() {
  if (diskLoaded) return
  diskLoaded = true
  try {
    const records = JSON.parse(readFileSync(cacheFile(), 'utf8'))
    if (Array.isArray(records)) for (const r of records) {
      if (r?.schema === CACHE_SCHEMA && typeof r.fp === 'string' && r.list?.source === 'cli' && typeof r.list.cwd === 'string' && Array.isArray(r.list.models)) mem.set(r.fp, r)
    }
  } catch { /* 没有缓存 */ }
}
function saveDisk() {
  try {
    const records = [...mem.values()].filter((r) => r.list.source === 'cli').sort((a, b) => b.list.updatedAt - a.list.updatedAt).slice(0, 8)
    writeFileSync(cacheFile(), JSON.stringify(records))
  } catch { /* 缓存失败不影响会话 */ }
}
const configDir = (env: Record<string, string>) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
const mtime = (path: string) => {
  try { return statSync(path).mtimeMs } catch { return 0 }
}
function settingsFiles(env: Record<string, string>, cwd: string): string[] {
  const files = [join(configDir(env), 'settings.json'), join(configDir(env), 'settings.local.json')]
  const ancestors: string[] = []
  if (existsSync(cwd)) for (let dir = cwd; ; dir = dirname(dir)) {
    ancestors.unshift(dir)
    if (dirname(dir) === dir) break
  }
  // 任务专属文件夹也继承父项目的配置；和真实会话一样由父到子覆盖。
  for (const dir of ancestors) files.push(join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json'))
  return [...new Set(files)]
}
function probeEnv(base: Record<string, string>, cwd: string) {
  const env = { ...base }
  const files = settingsFiles(env, cwd)
  let settingsModel = ''
  for (const file of files) {
    const settings = readJson(file)
    if (!settings || typeof settings !== 'object') continue
    if (settings.env && typeof settings.env === 'object') for (const [key, value] of Object.entries(settings.env)) {
      if (typeof value === 'string' || typeof value === 'number') env[key] = String(value)
    }
    if (typeof settings.model === 'string' && settings.model.trim()) settingsModel = settings.model.trim()
  }
  return { env, settingsModel, files }
}
function fingerprint(env: Record<string, string>, files: string[], claude: Pick<ClaudeLocation, 'path' | 'version'>, settingsModel: string, cwd: string): string {
  const hash = createHash('sha256')
  // 值只参与不可逆指纹；不写缓存或日志，避免泄露凭据。
  for (const key of Object.keys(env).sort()) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|AWS_REGION$|AWS_PROFILE$|CLOUD_ML_REGION$|ANTHROPIC_VERTEX|DISABLE_)/.test(key)) hash.update(`${key}=${env[key]}\n`)
  for (const file of files) hash.update(`${file}:${mtime(file)}\n`)
  hash.update(`cred:${mtime(join(configDir(env), '.credentials.json'))}\n`)
  hash.update(`claude:${claude.path}@${claude.version}\nmodel:${settingsModel}\ncwd:${cwd}\n`)
  return hash.digest('hex').slice(0, 24)
}
/** 运行时创建时捕获，不用全局 lastFp；旧进程迟到的模型事件不能污染其他目录/新凭据。 */
export interface ModelContext { fp: string; cwd: string; settingsModel: string }
export function captureModelContext(cwd: string, baseEnv: Record<string, string>, claude: Pick<ClaudeLocation, 'path' | 'version'>): ModelContext {
  cwd = resolve(cwd)
  const { env, files, settingsModel } = probeEnv(baseEnv, cwd)
  return { fp: fingerprint(env, files, claude, settingsModel, cwd), cwd, settingsModel }
}
async function isCurrentContext(context: ModelContext): Promise<boolean> {
  const claude = await findClaude()
  return !!claude && captureModelContext(context.cwd, await buildSpawnEnv(), claude).fp === context.fp
}
async function* never(): AsyncGenerator<never> { await new Promise(() => undefined) }
async function probe(context: ModelContext, env: Record<string, string>, claudePath: string): Promise<ModelList> {
  const sdk = await loadSdk()
  const abort = new AbortController()
  const start = Date.now()
  const q = sdk.query({ prompt: never(), options: {
    cwd: existsSync(context.cwd) ? context.cwd : homedir(),
    env: { ...env, DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    pathToClaudeCodeExecutable: claudePath, settingSources: [], persistSession: false, strictMcpConfig: true,
    settings: { disableAllHooks: true, ...(context.settingsModel ? { model: context.settingsModel } : {}) },
    abortController: abort
  } })
  let timer: NodeJS.Timeout | undefined
  try {
    const raw = await Promise.race([q.supportedModels(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('读取模型列表超时')), 30000) })])
    const list: ModelList = { models: toEntries(raw, context), source: 'cli', updatedAt: Date.now(), cwd: context.cwd }
    oplog('system', 'models.list', { detail: `${list.models.length} 个模型 · ${Date.now() - start}ms · ${list.models.map((m) => m.value || 'default').join(', ')}` })
    mem.set(context.fp, { schema: CACHE_SCHEMA, fp: context.fp, list })
    saveDisk()
    return list
  } finally {
    clearTimeout(timer)
    abort.abort()
    try { q.close() } catch { /* 已退出 */ }
  }
}
export async function listModels(options: { cwd?: string; force?: boolean } = {}): Promise<ModelList> {
  loadDisk()
  const cwd = resolve(options.cwd || homedir())
  const fallback = (error: string): ModelList => ({ models: FALLBACK_MODELS, source: 'fallback', updatedAt: Date.now(), cwd, error })
  const claude = await findClaude()
  if (!claude) return fallback('未找到 Claude Code')
  const base = await buildSpawnEnv()
  const { env, files, settingsModel } = probeEnv(base, cwd)
  const context = { fp: fingerprint(env, files, claude, settingsModel, cwd), cwd, settingsModel }
  const hit = mem.get(context.fp)
  const run = () => {
    let pending = inflight.get(context.fp)
    if (!pending) {
      pending = probe(context, env, claude.path).then(async (list) => {
        if (await isCurrentContext(context)) emit('models:update', list)
        return list
      }).finally(() => inflight.delete(context.fp))
      inflight.set(context.fp, pending)
    }
    return pending
  }
  if (hit && !options.force) {
    if (Date.now() - hit.list.updatedAt > STALE_MS) void run().catch(() => undefined)
    return hit.list
  }
  try { return await run() } catch (error: any) {
    const message = String(error?.message ?? error)
    oplog('system', 'models.list.fail', { detail: message })
    // 绝不拿另一凭据/目录下 lastGood 的能力冒充当前上下文。
    return fallback(message)
  }
}
export async function updateFromSession(raw: RawModel[], context: ModelContext) {
  if (!Array.isArray(raw) || !raw.length) return
  // 同目录换 Key/网关后旧进程仍可能回包；不能用旧能力盖过新配置。
  if (!(await isCurrentContext(context))) return
  loadDisk()
  const models = toEntries(raw, context)
  const previous = mem.get(context.fp)?.list
  if (previous && JSON.stringify(previous.models) === JSON.stringify(models)) return
  const list: ModelList = { models, source: 'cli', updatedAt: Date.now(), cwd: context.cwd }
  mem.set(context.fp, { schema: CACHE_SCHEMA, fp: context.fp, list })
  saveDisk()
  emit('models:update', list)
}
