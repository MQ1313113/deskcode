// 给 Claude 用的服务工具（挂在 DeskCode 自带的 MCP 服务器 deskcode 上）
// - service_list / service_logs：只读，直接放行
// - service_add：不论会话处于什么权限模式，都要用户在卡片上确认（添加并启动 / 只添加 / 拒绝）
// - service_start / service_stop / service_restart：按会话的权限模式走
import { z } from 'zod'
import { addService, findService, getLogs, isServiceLive, listBgTasks, listServices, restartService, startService, stopService, updateService, waitSettled } from './services'
import { STATUS_LABEL, parseEnvText, projectKey, readyFromToolInput, readyLabel, type ServiceView } from '@shared/services'
import { querySignature } from './queryGuardRuntime'

export const SERVICE_TOOL_NAMES = ['service_list', 'service_logs', 'service_add', 'service_start', 'service_stop', 'service_restart'] as const
/** 不需要询问的只读工具 */
export const SERVICE_READONLY = ['mcp__deskcode__service_list', 'mcp__deskcode__service_logs']

export interface ServiceToolCtx {
  taskId: string
  cwd: () => string
  /** 整理前任务共用的旧文件夹（该文件夹里已有的服务整理后仍可见） */
  also?: () => string | undefined
  strict?: () => boolean
  active?: () => boolean
  action?: (delta: number) => void
  /** 严格模式在执行点消费同一 SDK 调用的许可，原模式不另询问。 */
  authorize?: (toolName: string, input: Record<string, any>, signal?: AbortSignal) => Promise<{ behavior: 'allow' | 'deny'; message?: string }>
  /** 在界面上弹出确认卡片，等用户决定 */
  confirm: (toolName: string, input: Record<string, any>, signal?: AbortSignal, originalInput?: Record<string, any>) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: Record<string, any>; message?: string }>
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })

/** 只读快照供卡片和执行点签名核对；不调用 start/update 等外部副作用。 */
export function serviceApprovalInput(ctx: Pick<ServiceToolCtx, 'cwd' | 'also'>, tool: string, input: Record<string, any>): Record<string, any> {
  if (!['mcp__deskcode__service_add', 'mcp__deskcode__service_start', 'mcp__deskcode__service_stop', 'mcp__deskcode__service_restart'].includes(tool)) return input
  const adding = tool === 'mcp__deskcode__service_add'
  const found = findService(ctx.cwd(), String(adding ? input.name ?? '' : input.service ?? ''), ctx.also?.())
  const exact = found && (!adding || found.name.toLowerCase() === String(input.name ?? '').trim().toLowerCase()) ? found : undefined
  const snapshot = exact ? { id: exact.id, name: exact.name, command: exact.command, cwd: exact.cwd, env: exact.env, ready: exact.ready, updatedAt: exact.updatedAt, project: exact.project } : null
  return { ...input, ...(adding ? { start: input.start !== false, ...(exact ? { replaces: { id: exact.id, command: exact.command } } : {}) } : exact ? { command: exact.command, cwd: exact.cwd } : {}), serviceSnapshot: snapshot }
}

async function serviceAction(ctx: ServiceToolCtx, extra: any, run: () => Promise<ReturnType<typeof text>>): Promise<ReturnType<typeof text>> {
  if (extra?.signal?.aborted || ctx.active?.() === false) return text('Task/request cancelled; the service action did not run.', true)
  ctx.action?.(1)
  try { return await run() } finally { ctx.action?.(-1) }
}

async function authorize(ctx: ServiceToolCtx, tool: string, input: Record<string, any>, extra: any): Promise<string | undefined> {
  if (extra?.signal?.aborted || ctx.active?.() === false) return 'Task/request cancelled; the service action did not run.'
  if (!ctx.strict?.()) return undefined
  if (!ctx.authorize) return 'No local one-time service authorization is available.'
  const before = querySignature(tool, serviceApprovalInput(ctx, tool, input))
  const d = await ctx.authorize(tool, input, extra?.signal)
  if (before !== querySignature(tool, serviceApprovalInput(ctx, tool, input))) return 'The service definition changed after approval; please request this action again.'
  return d.behavior !== 'allow' || extra?.signal?.aborted || ctx.active?.() === false ? d.message || 'The service action was not authorized.' : undefined
}

function tailOf(v: ServiceView, n: number, errorsOnly = false): string {
  const { lines } = getLogs(v.id)
  const sel = lines.filter((l) => !errorsOnly || l.lv === 'error' || l.lv === 'warn').slice(-n)
  return sel.map((l) => (l.s === 'in' ? '> ' : l.s === 'sys' ? '# ' : l.s === 'err' ? '[stderr] ' : '') + l.text).join('\n')
}

function describe(v: ServiceView, tail = 30): string {
  const r = v.run
  const parts = [`Service "${v.name}" (id: ${v.id}) — status: ${r.status}（${STATUS_LABEL[r.status]}）`]
  parts.push(`Command: ${v.command}`)
  parts.push(`Working directory: ${v.cwd}`)
  parts.push(`Ready check: ${readyLabel(v.ready)}`)
  if (r.pid) parts.push(`PID: ${r.pid}`)
  if (r.ports.length) parts.push(`Listening ports: ${r.ports.join(', ')}`)
  if (r.urls.length) parts.push(`URLs: ${r.urls.join('  ')}`)
  if (r.readyWarn) parts.push(`Warning: ${r.readyWarn}`)
  if (r.status === 'crashed' || r.status === 'exited') parts.push(`Exit: ${r.signal ? 'signal ' + r.signal : 'code ' + (r.exitCode ?? 'unknown')}`)
  if (r.lastError) parts.push(`Last error line: ${r.lastError}`)
  if (tail > 0) {
    const t = tailOf(v, tail)
    parts.push(t ? `Recent output (last ${tail} lines):\n${t}` : 'No output yet.')
  }
  return parts.join('\n')
}

function inScope(ctx: ServiceToolCtx, project: string): boolean {
  const a = ctx.also?.()
  return project === projectKey(ctx.cwd()) || (!!a && project === projectKey(a))
}
function resolve(ctx: ServiceToolCtx, ref: string): ServiceView | string {
  const def = findService(ctx.cwd(), ref, ctx.also?.())
  if (!def) {
    const names = listServices().filter((s) => inScope(ctx, s.project)).map((s) => `"${s.name}"`)
    return `No service named "${ref}" in this project.${names.length ? ' Existing services: ' + names.join(', ') + '.' : ' There are no services yet; use service_add to create one.'}`
  }
  return listServices().find((s) => s.id === def.id)!
}

export function buildServiceTools(sdk: any, ctx: ServiceToolCtx) {
  const ro = { annotations: { readOnlyHint: true } }
  return [
    sdk.tool(
      'service_list',
      "List the long-running services (dev servers, APIs, watchers, docker compose …) registered in DeskCode's Services panel for the current project, with status, PID, ports and URLs. Also lists background Bash commands started in this project.",
      {},
      async () => {
        const key = projectKey(ctx.cwd())
        const svcs = listServices().filter((s) => inScope(ctx, s.project))
        const bg = listBgTasks().filter((b) => b.project === key && b.status === 'running')
        if (!svcs.length && !bg.length) return text('No services in this project yet. Use service_add to register (and start) a long-running process.')
        const out = svcs.map((s) => describe(s, 0))
        if (bg.length) out.push('Background Bash commands (read-only in the panel):\n' + bg.map((b) => `- ${b.id}: ${b.command || b.description} (${b.status})`).join('\n'))
        return text(out.join('\n\n'))
      },
      ro
    ),
    sdk.tool(
      'service_logs',
      'Read the recent output of a service in the DeskCode Services panel (stdout and stderr merged, newest last).',
      {
        service: z.string().describe('Service name or id'),
        lines: z.number().int().min(1).max(500).optional().describe('How many recent lines to return (default 100)'),
        errors_only: z.boolean().optional().describe('Only return error / warning lines')
      },
      async (a: { service: string; lines?: number; errors_only?: boolean }) => {
        const v = resolve(ctx, a.service)
        if (typeof v === 'string') return text(v, true)
        const n = a.lines ?? 100
        const t = tailOf(v, n, !!a.errors_only)
        return text(`${describe(v, 0)}\n\n${t ? `Output (last ${n}${a.errors_only ? ' error/warning' : ''} lines):\n${t}` : a.errors_only ? 'No error or warning lines.' : 'No output yet.'}`)
      },
      ro
    ),
    sdk.tool(
      'service_add',
      "Register a long-running process (dev server, API server, file watcher, `docker compose up`, a sandbox, a worker …) in DeskCode's Services panel and (by default) start it. Use this INSTEAD of Bash run_in_background, nohup or `&` for anything that keeps running. The user sees it in the panel and can start/stop/restart it with one click, read its output and send it input. The user must approve the command first. If a service with the same name already exists in this project, it is updated. Returns the status after start-up and the first lines of output.",
      {
        name: z.string().describe('Short display name, e.g. "Web 开发服务器" or "api"'),
        command: z.string().describe('Shell command to run, e.g. "npm run dev -- --port 5173"'),
        cwd: z.string().optional().describe('Working directory (absolute or relative to the project); defaults to the project directory'),
        port: z.number().int().min(1).max(65535).optional().describe('Port the service listens on; it is ready when the port accepts connections'),
        ready_pattern: z.string().optional().describe('Alternatively: text (or /regex/) in the output that means the service is ready'),
        ready_delay: z.number().min(0).max(600).optional().describe('Alternatively: seconds after which the service counts as ready if it is still running (0 = immediately)'),
        env: z.record(z.string(), z.string()).optional().describe('Extra environment variables'),
        start: z.boolean().optional().describe('Start it right away (default true)')
      },
      async (a: Record<string, any>, extra: any) => serviceAction(ctx, extra, async () => {
        const existing = findService(ctx.cwd(), String(a.name ?? ''), ctx.also?.())
        const exact = existing && existing.name.toLowerCase() === String(a.name ?? '').trim().toLowerCase() ? existing : undefined
        const ask: Record<string, any> = { ...a, start: a.start !== false, ...(exact ? { replaces: { id: exact.id, command: exact.command } } : {}) }
        const before = querySignature('mcp__deskcode__service_add', serviceApprovalInput(ctx, 'mcp__deskcode__service_add', a))
        const d = await ctx.confirm('mcp__deskcode__service_add', ask, extra?.signal, a)
        if (d.behavior !== 'allow') return text(`The user declined to add this service.${d.message ? ' Reason: ' + d.message : ''} Do not start it another way unless the user asks.`, true)
        if (ctx.strict?.() && before !== querySignature('mcp__deskcode__service_add', serviceApprovalInput(ctx, 'mcp__deskcode__service_add', a))) return text('The service definition changed after approval; please request this action again.', true)
        if (extra?.signal?.aborted || ctx.active?.() === false) return text('Task/request cancelled; this service was not added or started.', true)
        // queryConfirm 只执行模型所列动作，不接受 renderer 改命令/添加启动操作。
        const i: Record<string, any> = ctx.strict?.() ? ask : { ...ask, ...(d.updatedInput ?? {}) }
        const env = typeof i.env === 'string' ? parseEnvText(i.env) : i.env && typeof i.env === 'object' ? i.env : undefined
        const input = { name: String(i.name || '服务'), command: String(i.command || ''), cwd: String(i.cwd ?? ''), env, ready: readyFromToolInput(i) }
        let v: ServiceView
        try {
          v = exact ? updateService(exact.id, input, 'agent') : addService({ ...input, project: ctx.cwd(), origin: 'claude', taskId: ctx.taskId }, 'agent')
        } catch (e: any) {
          return text(`Failed to add the service: ${e?.message ?? e}`, true)
        }
        if (i.start === false) return text(`Service "${v.name}" was ${exact ? 'updated' : 'added'} but not started (the user chose "add only"). The user can start it from the Services panel; do not start it yourself unless asked.`)
        if (extra?.signal?.aborted || ctx.active?.() === false) return text(`Service "${v.name}" was registered, but its start was cancelled.`, true)
        try {
          if (exact && isServiceLive(v.id)) await restartService(v.id, 'agent', ctx.taskId)
          else await startService(v.id, 'agent', ctx.taskId)
        } catch (e: any) {
          return text(`Service "${v.name}" was added, but failed to start: ${e?.message ?? e}`, true)
        }
        const after = (await waitSettled(v.id, 60_000)) ?? v
        const bad = after.run.status === 'crashed' || after.run.status === 'exited'
        return text(`${exact ? 'Updated and restarted' : 'Added and started'} — it is now shown in the DeskCode Services panel.\n${describe(after, 30)}${after.run.status === 'starting' ? '\n(Still starting after 60 s; call service_logs later to check.)' : ''}`, bad)
      })
    ),
    sdk.tool(
      'service_start',
      'Start a service from the DeskCode Services panel (no-op if it is already running). Waits until it is ready (up to 60 s) and returns status and recent output.',
      { service: z.string().describe('Service name or id') },
      async (a: { service: string }, extra: any) => serviceAction(ctx, extra, async () => {
        const denied = await authorize(ctx, 'mcp__deskcode__service_start', a, extra)
        if (denied) return text(denied, true)
        const v = resolve(ctx, a.service)
        if (typeof v === 'string') return text(v, true)
        try {
          await startService(v.id, 'agent', ctx.taskId)
        } catch (e: any) {
          return text(`Failed to start "${v.name}": ${e?.message ?? e}`, true)
        }
        const after = (await waitSettled(v.id, 60_000)) ?? v
        return text(describe(after, 30), after.run.status === 'crashed' || after.run.status === 'exited')
      })
    ),
    sdk.tool(
      'service_stop',
      'Stop a running service in the DeskCode Services panel (its child processes are stopped too).',
      { service: z.string().describe('Service name or id') },
      async (a: { service: string }, extra: any) => serviceAction(ctx, extra, async () => {
        const denied = await authorize(ctx, 'mcp__deskcode__service_stop', a, extra)
        if (denied) return text(denied, true)
        const v = resolve(ctx, a.service)
        if (typeof v === 'string') return text(v, true)
        const after = (await stopService(v.id, 'agent', false, ctx.taskId)) ?? v
        return text(describe(after, 10))
      })
    ),
    sdk.tool(
      'service_restart',
      'Restart a service in the DeskCode Services panel (stop, then start again) and return status and recent output.',
      { service: z.string().describe('Service name or id') },
      async (a: { service: string }, extra: any) => serviceAction(ctx, extra, async () => {
        const denied = await authorize(ctx, 'mcp__deskcode__service_restart', a, extra)
        if (denied) return text(denied, true)
        const v = resolve(ctx, a.service)
        if (typeof v === 'string') return text(v, true)
        try {
          await restartService(v.id, 'agent', ctx.taskId)
        } catch (e: any) {
          return text(`Failed to restart "${v.name}": ${e?.message ?? e}`, true)
        }
        const after = (await waitSettled(v.id, 60_000)) ?? v
        return text(describe(after, 30), after.run.status === 'crashed' || after.run.status === 'exited')
      })
    )
  ]
}

export const SERVICE_PROMPT = [
  "DeskCode has a Services panel for long-running processes. For anything that keeps running — dev servers, API servers, file watchers, `docker compose up`, preview servers, sandboxes, workers — call mcp__deskcode__service_add (give it a short name, the command, and the port or a ready_pattern) instead of using Bash run_in_background, nohup or a trailing `&`.",
  'The user can then start, stop and restart it with one click, see its output and send it input. Services belong to the project and survive across sessions, so call mcp__deskcode__service_list first and reuse an existing service (service_start / service_restart) rather than adding a duplicate. Use service_logs to read output when debugging.'
].join('\n')
