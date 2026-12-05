// 动态模型列表：和终端里 /model 看到的一致。
// 换了 Key / 网关 / 环境变量（例如 ANTHROPIC_MODEL、ANTHROPIC_DEFAULT_OPUS_MODEL）后会自动重新读取。
// 读取方式：启动一个不发消息的 Claude Code 会话，调用 supportedModels()——不产生任何 API 请求，也不写会话记录。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { FALLBACK_MODELS, toEntries, type RawModel } from '@shared/models'
import type { ModelList } from '@shared/types'
import { buildSpawnEnv, findClaude } from './claude'
import { loadSdk } from './engine'
import { oplog } from './oplog'
import { dataDir } from './store'

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined
export function initModels(fn: Emit) {
  emit = fn
}

interface CacheRec {
  fp: string
  list: ModelList
}
const mem = new Map<string, CacheRec>() // 指纹 → 列表
const inflight = new Map<string, Promise<ModelList>>()
let lastGood: ModelList | null = null
const STALE_MS = 60 * 60 * 1000
const cacheFile = () => join(dataDir(), 'models.json')

function loadDisk() {
  if (mem.size) return
  try {
    const j = JSON.parse(readFileSync(cacheFile(), 'utf8')) as CacheRec[]
    for (const r of j) if (r?.fp && Array.isArray(r.list?.models)) mem.set(r.fp, r)
  } catch {
    /* 没有缓存 */
  }
}
function saveDisk() {
  try {
    const recs = [...mem.values()].filter((r) => r.list.source === 'cli').sort((a, b) => b.list.updatedAt - a.list.updatedAt).slice(0, 8)
    writeFileSync(cacheFile(), JSON.stringify(recs))
  } catch {
    /* 忽略 */
  }
}

const configDir = (env: Record<string, string>) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
function readJson(p: string): any {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}
const mtime = (p: string) => {
  try {
    return statSync(p).mtimeMs
  } catch {
    return 0
  }
}
function settingsFiles(env: Record<string, string>, cwd?: string): string[] {
  const out = [join(configDir(env), 'settings.json'), join(configDir(env), 'settings.local.json')]
  if (cwd && existsSync(cwd)) out.push(join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json'))
  return out
}

/** 与真实会话一致的环境：DeskCode 的启动环境 + Claude Code 设置文件里的 env（用户 → 项目 → 本地，后者覆盖前者） */
async function probeEnv(cwd?: string): Promise<{ env: Record<string, string>; settingsModel: string; files: string[] }> {
  const env = { ...(await buildSpawnEnv()) }
  const files = settingsFiles(env, cwd)
  let settingsModel = ''
  for (const f of files) {
    const j = readJson(f)
    if (!j || typeof j !== 'object') continue
    if (j.env && typeof j.env === 'object') for (const [k, v] of Object.entries(j.env)) if (typeof v === 'string' || typeof v === 'number') env[k] = String(v)
    if (typeof j.model === 'string' && j.model.trim()) settingsModel = j.model.trim()
  }
  return { env, settingsModel, files }
}

function fingerprint(env: Record<string, string>, files: string[], claude: { path: string; version: string }, settingsModel: string): string {
  const h = createHash('sha256')
  for (const k of Object.keys(env).sort()) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|AWS_REGION$|AWS_PROFILE$|CLOUD_ML_REGION$|ANTHROPIC_VERTEX|DISABLE_)/.test(k)) h.update(`${k}=${env[k]}\n`)
  for (const f of files) h.update(`${f}:${mtime(f)}\n`)
  h.update(`cred:${mtime(join(configDir(env), '.credentials.json'))}\n`)
  h.update(`claude:${claude.path}@${claude.version}\nmodel:${settingsModel}\n`)
  return h.digest('hex').slice(0, 24)
}

async function* never(): AsyncGenerator<any> {
  await new Promise(() => undefined)
}

async function probe(cwd: string | undefined, fp: string, env: Record<string, string>, settingsModel: string, claudePath: string): Promise<ModelList> {
  const sdk = await loadSdk()
  const ac = new AbortController()
  const t0 = Date.now()
  // 不加载设置源（避免触发用户配置的 SessionStart 钩子、MCP 服务器等）；设置里的 env 已在 probeEnv 里合并
  const q = sdk.query({
    prompt: never(),
    options: { cwd: cwd && existsSync(cwd) ? cwd : homedir(), env, pathToClaudeCodeExecutable: claudePath, settingSources: [], persistSession: false, strictMcpConfig: true, abortController: ac } as any
  })
  let timer: NodeJS.Timeout | null = null
  try {
    const raw = (await Promise.race([q.supportedModels(), new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('读取模型列表超时')), 30000)))])) as RawModel[]
    const list: ModelList = { models: toEntries(raw, { settingsModel }), source: 'cli', updatedAt: Date.now() }
    oplog('system', 'models.list', { detail: `${list.models.length} 个模型 · ${Date.now() - t0}ms · ${list.models.map((m) => m.value || 'default').join(', ')}` })
    mem.set(fp, { fp, list })
    lastGood = list
    saveDisk()
    return list
  } finally {
    if (timer) clearTimeout(timer)
    try {
      ac.abort()
      q.close()
    } catch {
      /* ignore */
    }
  }
}

let lastFp = ''
export async function listModels(o: { cwd?: string; force?: boolean } = {}): Promise<ModelList> {
  loadDisk()
  const loc = await findClaude()
  if (!loc) return { models: FALLBACK_MODELS, source: 'fallback', updatedAt: Date.now(), error: '未找到 Claude Code' }
  const { env, settingsModel, files } = await probeEnv(o.cwd)
  const fp = fingerprint(env, files, loc, settingsModel)
  const changed = lastFp && lastFp !== fp
  lastFp = fp
  const hit = mem.get(fp)
  const run = () => {
    let p = inflight.get(fp)
    if (!p) {
      p = probe(o.cwd, fp, env, settingsModel, loc.path)
        .then((l) => {
          emit('models:update', l)
          return l
        })
        .finally(() => inflight.delete(fp))
      inflight.set(fp, p)
    }
    return p
  }
  if (hit && !o.force) {
    if (Date.now() - hit.list.updatedAt > STALE_MS) run().catch(() => undefined) // 先用缓存，后台刷新
    return hit.list
  }
  try {
    return await run()
  } catch (e: any) {
    const error = String(e?.message ?? e)
    oplog('system', 'models.list.fail', { detail: error })
    const base = !changed && lastGood ? lastGood.models : FALLBACK_MODELS
    return { models: base, source: 'fallback', updatedAt: Date.now(), error }
  }
}

/** 会话里拿到的模型列表（真实会话加载了全部设置，最准确）：如果和缓存不同就更新界面 */
export function updateFromSession(raw: RawModel[], cwd?: string) {
  if (!Array.isArray(raw) || !raw.length) return
  let settingsModel = ''
  for (const f of settingsFiles(process.env as Record<string, string>, cwd)) {
    const j = readJson(f)
    if (typeof j?.model === 'string' && j.model.trim()) settingsModel = j.model.trim()
  }
  const models = toEntries(raw, { settingsModel })
  const prev = lastFp ? mem.get(lastFp)?.list : null
  if (prev && JSON.stringify(prev.models) === JSON.stringify(models)) return
  const list: ModelList = { models, source: 'cli', updatedAt: Date.now() }
  if (lastFp) mem.set(lastFp, { fp: lastFp, list })
  lastGood = list
  saveDisk()
  emit('models:update', list)
}
