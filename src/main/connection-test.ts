import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import type { ConnectionTestInput, ConnectionTestContext, ConnectionTestResult } from '../shared/connection-test'
import { isTaskEffort } from '../shared/effort'
import { findClaude, NONESSENTIAL_OFF, resolveClaudeConnection } from './claude'
import type { ConnectionConfig } from './connection-config'
import { loadSdk } from './engine'
import { oplog } from './oplog'

export type { ConnectionTestInput, ConnectionTestContext, ConnectionTestResult } from '../shared/connection-test'
type Snapshot = { context: ConnectionTestContext; connection: ConnectionConfig; cwd: string; model: string; cli: Awaited<ReturnType<typeof findClaude>> }
type Status = ConnectionTestResult['status']
type Flight = { id: string; contextId: string; stale: boolean; abort: AbortController; stop: (reason: 'cancelled' | 'timeout') => void; query?: Query }
let active: Flight | undefined
const TIMEOUT_MS = 60_000

function origin(value: string): string {
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) ? url.origin : ''
  } catch { return '' }
}

function redact(text: string, envs: Record<string, string>[]): string {
  const values = new Set<string>()
  for (const env of envs) for (const [key, value] of Object.entries(env)) {
    if (!value) continue
    if (/secret|token|key|password|credential/i.test(key)) {
      values.add(value)
      values.add(encodeURIComponent(value))
    }
    try {
      const url = new URL(value)
      for (const part of [url.username, url.password, ...url.pathname.split('/'), ...url.searchParams.values()]) {
        if (part) { values.add(part); try { values.add(decodeURIComponent(part)) } catch { /* malformed escape */ } }
      }
    } catch { /* not a URL */ }
  }
  for (const value of [...values].sort((a, b) => b.length - a.length)) text = text.split(value).join('[redacted]')
  text = text.replace(/https?:\/\/[^\s<>"']+/gi, (value) => origin(value) || '[URL]')
  return text.slice(0, 512)
}

/** No raw SDK errors cross IPC. Preserve only bounded, redacted HTTP/request identifiers. */
function errorDetail(error: unknown, envs: Record<string, string>[]): string {
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : String(error ?? '')
  const text = redact(raw, envs)
  const status = /(?:\bHTTP(?:\/[\d.]+)?\s*|\bAPI\s+Error\s*[:：]\s*|\bstatus(?:Code)?\s*[:=]?\s*|^)([45]\d\d)\b/i.exec(text)?.[1]
  const request = /\b(?:request[_ -]?id\s*[:=]\s*|x-request-id\s*[:=]\s*)([A-Za-z0-9_-]{1,100})\b/i.exec(text)?.[1]
    ?? /\b(req_[A-Za-z0-9_-]{1,96})\b/.exec(text)?.[1]
  const category = status?.startsWith('5') || /server_error|overloaded_error/i.test(text) ? '服务端返回错误，请核对当前网关、模型与服务商状态。'
    : status === '401' || status === '403' || /authentication_error|permission_error/i.test(text) ? '认证或访问被拒绝，请核对当前凭据、权限及服务商提示。'
      : status === '429' || /rate_limit/i.test(text) ? '请求受到限流或额度限制，请查看服务商提示。'
        : /ENOTFOUND|EAI_AGAIN|DNS/i.test(text) ? '域名解析失败，请检查本机网络或 DNS。'
          : /ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout|certificate|TLS|SSL/i.test(text) ? '网络、代理或安全连接失败，请检查本机网络与代理。'
            : '请检查本机连接配置，或在普通聊天中验证。'
  return `连接测试失败${status ? `（HTTP ${status}）` : ''}${request ? `；requestId: ${request}` : ''}。${category}`
}

function emptyContext(_input: ConnectionTestInput): ConnectionTestContext {
  return { contextId: '', gateway: '', model: '', canTest: false, detail: '未能确认本机连接配置，未发送测试。' }
}

async function capture(input: ConnectionTestInput, force: boolean): Promise<Snapshot> {
  const cwd = resolve(input.cwd)
  const connection = await resolveClaudeConnection(cwd, force)
  const cli = await findClaude(force)
  const model = input.model || connection.settingsModel || ''
  const gateway = origin(connection.gateway)
  let detail = ''
  if (!input.cwd.trim()) detail = '请先选择工作目录，未发送测试。'
  else if (input.effort !== undefined && !isTaskEffort(input.effort)) detail = '推理强度无效，请恢复默认后重试。'
  else if (connection.credential === 'conflict') detail = '本机认证凭据冲突，请先确认所需凭据，未发送测试。'
  else if (connection.issues.length) detail = '本机连接配置存在问题，请先在环境检测中确认，未发送测试。'
  else if (!gateway || connection.cloud) detail = '未确认实际网关（包括云厂商 endpoint）；请先确认地址，未回退官方接口。'
  else if (connection.apiKeyHelper || connection.authMethod === 'helper') detail = '该认证使用 apiKeyHelper；安全测试不执行 helper，请改用普通聊天验证。'
  else if (!cli) detail = '未找到本机 Claude Code，请先完成环境配置。'
  const contextId = createHash('sha256').update(JSON.stringify([
    connection.fingerprint, cwd, cli?.path || '', cli?.version || '', model, input.effort || ''
  ])).digest('hex')
  return { connection, cli, cwd, model, context: {
    contextId, gateway: redact(gateway, [connection.env]), model: redact(model, [connection.env]), canTest: !detail,
    detail: detail || '仅点击测试时发送一次 hi；不保存会话，不使用工具、用户 hooks 或 MCP。'
  } }
}

/** Local context only: never loads the SDK or initiates a model request. */
export async function getConnectionTestContext(input: ConnectionTestInput): Promise<ConnectionTestContext> {
  try {
    const context = (await capture({ ...input }, false)).context
    if (active && active.contextId !== context.contextId) active.stale = true
    return context
  }
  catch { return emptyContext(input) }
}

export function cancelConnectionTest(id: string): boolean {
  if (active?.id !== id) return false
  active.stop('cancelled')
  return true
}

function log(phase: 'start' | 'end', id: string, status: string, context: ConnectionTestContext, envs: Record<string, string>[]) {
  // No cwd, fingerprint, response text, stderr, credentials or error prose in the operation log.
  try { oplog('user', `connection.test.${phase}`, { detail: JSON.stringify({ id: redact(id, envs), status, gateway: context.gateway, model: context.model }) }) }
  catch { /* logging must not prevent cleanup */ }
}

export async function testConnection(input: ConnectionTestInput & { id: string; contextId: string }): Promise<ConnectionTestResult> {
  const started = Date.now()
  const request = { ...input }
  let context = emptyContext(request)
  const finish = (status: Status, detail: string): ConnectionTestResult => ({
    ...context, id: request.id, status, detail, checkedAt: Date.now(), elapsedMs: Math.max(0, Date.now() - started)
  })
  // Acquire synchronously, including the asynchronous preparation window.
  if (active) return finish('blocked', '已有连接测试进行中，请等待完成或先取消；未重复发送。')
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(request.id)) return finish('blocked', '测试标识无效，未发送测试。')
  const abort = new AbortController()
  let stopped: 'cancelled' | 'timeout' | undefined
  let rejectStop!: (error: Error) => void
  const stopPromise = new Promise<never>((_, reject) => { rejectStop = reject })
  const flight: Flight = { id: request.id, contextId: request.contextId, stale: false, abort, stop(reason) {
    if (stopped) return
    stopped = reason
    abort.abort()
    try { flight.query?.close() } catch { /* already closed */ }
    rejectStop(new Error(reason))
  } }
  active = flight
  const timer = setTimeout(() => flight.stop('timeout'), TIMEOUT_MS)
  const envs: Record<string, string>[] = []
  const guard = () => { if (stopped || abort.signal.aborted) throw new Error('stopped') }
  let logged = false
  let result: ConnectionTestResult
  const run = async (): Promise<ConnectionTestResult> => {
    const before = await capture(request, true)
    guard()
    envs.push(before.connection.env)
    context = before.context
    if (request.contextId !== context.contextId) return finish('stale', '目录、配置、CLI、模型或推理强度已变化，请重新确认后点击测试。')
    if (!context.canTest) return finish('blocked', context.detail)
    const sdk = await loadSdk()
    guard()
    // SDK loading is asynchronous too. Do not send against an outdated displayed context.
    const prepared = await capture(request, true)
    guard()
    envs.push(prepared.connection.env)
    if (flight.stale || prepared.context.contextId !== context.contextId) return finish('stale', '准备期间连接配置已变化，未发送测试。')
    const off = {
      ...NONESSENTIAL_OFF, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      // Verified in bundled CLI 2.1.332: qho() accepts 0; watchdog and timeout budgets are independent.
      // These reduce retries, but are NOT a proof of zero lower-level retries (first-byte/fallback branches).
      CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: '0', CLAUDE_CODE_RETRY_WATCHDOG: '0'
    }
    const options: Options = {
      cwd: before.cwd, pathToClaudeCodeExecutable: before.cli!.path,
      env: { ...prepared.connection.env, ...off },
      settingSources: [], persistSession: false, strictMcpConfig: true, mcpServers: {},
      tools: [], allowedTools: [], skills: [], plugins: [], maxTurns: 1,
      permissionMode: 'dontAsk', abortController: abort,
      settings: { disableAllHooks: true, apiKeyHelper: '', autoMemoryEnabled: false, env: off,
        ...(before.model ? { model: before.model } : {}) },
      canUseTool: async () => ({ behavior: 'deny', message: '连接测试禁止执行工具。' }),
      stderr: () => undefined,
      ...(before.model ? { model: before.model } : {}),
      ...(request.effort ? { effort: request.effort } : {})
    }
    guard()
    log('start', request.id, 'running', context, envs)
    logged = true
    let text = false, success = false, failure: unknown, tool = false
    try {
      const q = flight.query = sdk.query({ prompt: 'hi', options })
      for await (const message of q) {
        guard()
        if (message.type === 'assistant') {
          if (message.error) failure = `${message.error} ${message.message.content.filter(block => block.type === 'text').map(block => block.type === 'text' ? block.text : '').join(' ')}`
          const real = !message.error && !message.aborted && message.message.model !== '<synthetic>' && message.parent_tool_use_id == null
          for (const block of message.message.content) {
            if (real && block.type === 'text' && block.text.trim()) text = true
            if (block.type === 'tool_use') tool = true
          }
        } else if (message.type === 'result') {
          success = message.subtype === 'success' && !message.is_error
          if (!success) failure = message.subtype === 'success' ? 'result error' : message.errors?.join(' ')
          break
        } else if (message.type === 'system' && message.subtype === 'api_retry') {
          failure = `HTTP ${message.error_status} SDK attempted retry`
          break
        }
      }
    } catch (error) { failure = error }
    guard()
    // Close before local revalidation; do not leave a model process running during shell refresh.
    abort.abort()
    try { flight.query?.close() } catch { /* already closed */ }
    const after = await capture(request, true)
    if (stopped) throw new Error('stopped')
    envs.push(after.connection.env)
    if (flight.stale || after.context.contextId !== context.contextId) return finish('stale', '测试期间目录、连接配置、CLI、模型或推理强度已变化；结果已作废。')
    if (tool) return finish('error', '服务返回了工具调用；连接测试禁止工具，未判定为成功。')
    if (failure) return finish('error', errorDetail(failure, envs))
    if (!success || !text) return finish('error', '未同时收到真实非空 assistant 文本和成功 result，无法确认连接成功。')
    return finish('success', '已收到非空模型回复及成功结果；仅代表本次连接测试成功。')
  }
  try { result = await Promise.race([run(), stopPromise]) }
  catch (error) {
    result = stopped === 'cancelled' ? finish('cancelled', '连接测试已取消。')
      : stopped === 'timeout' ? finish('error', '连接测试超过 60 秒，已停止；未自动重复发起。')
        : finish('error', envs.length ? errorDetail(error, envs) : '无法读取本机连接配置，未发送测试。')
  } finally {
    clearTimeout(timer)
    abort.abort()
    try { flight.query?.close() } catch { /* already closed */ }
    if (active === flight) active = undefined
  }
  if (logged) log('end', request.id, result.status, context, envs)
  return result
}
