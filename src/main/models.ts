// 只从本机 CLI initialize 控制应答读取模型；不调用供应商 API、不发送探测消息。
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { FALLBACK_MODELS, toEntries, type RawModel } from '@shared/models'
import type { ModelList } from '@shared/types'
import { buildSpawnEnv, findClaude } from './claude'
import { query as openClassicSession } from './classicTransport'
import { oplog } from './oplog'

type Emit = (channel: string, payload: any) => void
let emit: Emit = () => undefined
export function initModels(fn: Emit) { emit = fn }
const cache = new Map<string, ModelList>()
const inflight = new Map<string, Promise<ModelList>>()
const fingerprints = new Map<string, string>()
const STALE_MS = 60 * 60 * 1000
const cwdKey = (cwd?: string) => resolve(cwd || homedir())
const configDir = (env: Record<string, string>) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
function mtime(p: string) {
  try { return statSync(p).mtimeMs } catch { return 0 }
}
async function probeEnv(cwd: string, cli: string) {
  // 配置由官方命令自行解析；不在桌面进程解析 CC Switch 密钥或合并项目环境变量。
  const env = await buildSpawnEnv(cwd, cli)
  const files = [join(configDir(env), 'settings.json'), join(configDir(env), 'settings.local.json')]
  return { env, settingsModel: '', files }
}
function fingerprint(env: Record<string, string>, files: string[], cli: { path: string; version: string }, cwd: string, settingsModel: string): string {
  const h = createHash('sha256')
  // 只在内存哈希环境指纹；不读取凭据文件、不将原值写盘/日志或提交给供应商。
  for (const k of Object.keys(env).sort()) h.update(`${k}=${env[k]}\n`)
  for (const f of files) h.update(`${f}:${mtime(f)}\n`)
  h.update(`cwd:${cwd}\ncli:${cli.path}@${cli.version}\nmodel:${settingsModel}\n`)
  return h.digest('hex')
}
async function* noMessages(): AsyncGenerator<any> {
  // initialize 独立于用户输入。永不产生 user/model 消息。
  await new Promise<void>(() => undefined)
}
async function probe(cwd: string, env: Record<string, string>, settingsModel: string, cliPath: string): Promise<ModelList> {
  const abort = new AbortController()
  const q = openClassicSession({
    prompt: noMessages(),
    options: { cwd, env, pathToClaudeCodeExecutable: cliPath, settingSources: ['user'], persistSession: false, strictMcpConfig: true, abortController: abort }
  })
  let timer: NodeJS.Timeout | undefined
  try {
    const raw = await Promise.race([q.supportedModels(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('读取本机 CLI 模型控制列表超时，未发送探测消息')), 30_000) })])
    if (!Array.isArray(raw) || !raw.length) throw new Error('本机 CLI 未提供模型列表，不能确认可用模型')
    return { models: toEntries(raw, { settingsModel }), source: 'cli', updatedAt: Date.now() }
  } finally {
    if (timer) clearTimeout(timer)
    abort.abort()
    q.close()
  }
}
export async function listModels(o: { cwd?: string; force?: boolean } = {}): Promise<ModelList> {
  const loc = await findClaude(false, o.cwd)
  // 内置项仅保留“使用 CLI 默认”，不冒充当前环境的真实支持列表。
  const unavailable = (error: string): ModelList => ({ models: FALLBACK_MODELS.slice(0, 1), source: 'fallback', updatedAt: Date.now(), error })
  if (!loc) return unavailable('未找到本机 Claude Code，无法读取模型列表')
  if (o.cwd && !existsSync(o.cwd)) return unavailable('项目文件夹不存在，未改用其它工作目录探测模型')
  const cwd = cwdKey(o.cwd)
  const { env, settingsModel, files } = await probeEnv(cwd, loc.path)
  const fp = fingerprint(env, files, loc, cwd, settingsModel)
  fingerprints.set(cwd, fp)
  const hit = cache.get(fp)
  if (hit && !o.force && Date.now() - hit.updatedAt < STALE_MS) return hit
  let run = inflight.get(fp)
  if (!run) {
    run = probe(cwd, env, settingsModel, loc.path).then((list) => {
      cache.set(fp, list)
      if (cache.size > 32) cache.delete(cache.keys().next().value!)
      emit('models:update', list)
      oplog('system', 'models.list', { detail: `本机 CLI 控制协议返回 ${list.models.length} 个模型` })
      return list
    }).finally(() => inflight.delete(fp))
    inflight.set(fp, run)
  }
  try { return await run } catch (e: any) {
    const error = String(e?.message ?? e)
    oplog('system', 'models.list.fail', { detail: error })
    return hit ? { ...hit, source: 'fallback', error: `刷新失败；以下是上次确认的列表：${error}` } : unavailable(error)
  }
}
/** 使用真实会话控制列表更新对应工作目录，不把其它任务/网关缓存串过来。 */
export function updateFromSession(raw: RawModel[], cwd?: string) {
  if (!Array.isArray(raw) || !raw.length) return
  const list: ModelList = { models: toEntries(raw), source: 'cli', updatedAt: Date.now() }
  const fp = fingerprints.get(cwdKey(cwd))
  if (fp) cache.set(fp, list)
  emit('models:update', list)
}
