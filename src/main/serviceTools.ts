// DeskCode 的本地工具通过 classicTransport 的真实 MCP 协议调用；不解释模型正文。
import { createLocalTool } from './classicTransport'
import { addService, findService, getLogs, isServiceLive, listBgTasks, listServices, restartService, startService, stopService, updateService, waitSettled } from './services'
import { STATUS_LABEL, parseEnvText, projectKey, readyFromToolInput, readyLabel, type ServiceView } from '@shared/services'

export const SERVICE_TOOL_NAMES = ['service_list', 'service_logs', 'service_add', 'service_start', 'service_stop', 'service_restart'] as const
export const SERVICE_READONLY = ['mcp__deskcode__service_list', 'mcp__deskcode__service_logs']

export interface ServiceToolCtx {
  taskId: string
  cwd: () => string
  also?: () => string | undefined
  confirm: (toolName: string, input: Record<string, any>, signal?: AbortSignal) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: Record<string, any>; message?: string }>
}
const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError: true } : {}) })
const schema = (properties: Record<string, any>, required: string[] = []) => ({ type: 'object' as const, properties, required, additionalProperties: false })
const str = (description: string) => ({ type: 'string', minLength: 1, description })
const serviceSchema = schema({ service: str('服务名称或 ID') }, ['service'])
const denied = (message?: string) => text(`用户未批准这次服务操作${message ? '：' + message : '。'}不要改用 Bash、后台命令或其它方式执行。`, true)

function tailOf(v: ServiceView, n: number, errorsOnly = false): string {
  const { lines } = getLogs(v.id)
  return lines.filter((l) => !errorsOnly || l.lv === 'error' || l.lv === 'warn').slice(-n).map((l) => (l.s === 'in' ? '> ' : l.s === 'sys' ? '# ' : l.s === 'err' ? '[stderr] ' : '') + l.text).join('\n')
}
function describe(v: ServiceView, tail = 30): string {
  const r = v.run
  const parts = [`服务「${v.name}」（ID: ${v.id}）— ${STATUS_LABEL[r.status]} (${r.status})`, `命令：${v.command}`, `工作目录：${v.cwd}`, `就绪检查：${readyLabel(v.ready)}`]
  if (r.pid) parts.push(`PID: ${r.pid}`)
  if (r.ports.length) parts.push(`监听端口：${r.ports.join(', ')}`)
  if (r.urls.length) parts.push(`URLs: ${r.urls.join('  ')}`)
  if (r.readyWarn) parts.push(`警告：${r.readyWarn}`)
  if (r.status === 'crashed' || r.status === 'exited') parts.push(`退出：${r.signal ? '信号 ' + r.signal : '代码 ' + (r.exitCode ?? '未知')}`)
  if (r.lastError) parts.push(`最后错误：${r.lastError}`)
  if (tail > 0) parts.push(tailOf(v, tail) || '暂无输出。')
  return parts.join('\n')
}
function inScope(ctx: ServiceToolCtx, project: string): boolean {
  const a = ctx.also?.()
  return project === projectKey(ctx.cwd()) || (!!a && project === projectKey(a))
}
function resolveService(ctx: ServiceToolCtx, ref: string): ServiceView | string {
  const def = findService(ctx.cwd(), ref, ctx.also?.())
  if (!def) return `当前项目没有服务「${ref}」。请先用 service_list 查看本项目已登记的服务。`
  const v = listServices().find((s) => s.id === def.id)
  return v && inScope(ctx, v.project) ? v : '服务不属于当前项目，不能访问。'
}
function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('服务工具请求已取消，未执行后续操作')
}

export function buildServiceTools(ctx: ServiceToolCtx) {
  const ro = { annotations: { readOnlyHint: true } }
  const mutations = (['start', 'stop', 'restart'] as const).map((action) => createLocalTool(
    `service_${action}`,
    `${action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'}当前项目在 DeskCode 登记的服务。必须由用户在真实工具审批卡片上确认。`,
    serviceSchema,
    async (a: Record<string, any>, extra: { signal: AbortSignal }) => {
      if (typeof a.service !== 'string' || !a.service.trim()) return text('服务名称或 ID 无效。', true)
      const original = resolveService(ctx, a.service)
      if (typeof original === 'string') return text(original, true)
      const snapshot = JSON.stringify({ command: original.command, cwd: original.cwd, env: original.env, ready: original.ready })
      const d = await ctx.confirm(`mcp__deskcode__service_${action}`, { service: original.id }, extra.signal)
      if (d.behavior !== 'allow') return denied(d.message)
      try {
        checkCancelled(extra.signal)
        const current = resolveService(ctx, original.id)
        if (typeof current === 'string') return text(current, true)
        if (JSON.stringify({ command: current.command, cwd: current.cwd, env: current.env, ready: current.ready }) !== snapshot) return text('审批期间服务配置已改变。本次审批已失效，请重新请求。', true)
        if (action === 'start') await startService(current.id, 'agent', ctx.taskId)
        else if (action === 'stop') await stopService(current.id, 'agent', false, ctx.taskId)
        else await restartService(current.id, 'agent', ctx.taskId)
        const after = action === 'stop' ? listServices().find((v) => v.id === current.id) : await waitSettled(current.id, 60_000)
        if (!after) return text('操作后无法读取服务状态，不能确认成功。', true)
        return text(describe(after, action === 'stop' ? 10 : 30), after.run.status === 'crashed' || (action !== 'stop' && after.run.status === 'exited'))
      } catch (e: any) {
        return text(`服务操作失败：${e?.message ?? e}`, true)
      }
    }
  ))
  return [
    createLocalTool('service_list', '列出当前项目在 DeskCode 服务面板登记的服务及后台命令（只读）。', schema({}), async () => {
      const key = projectKey(ctx.cwd())
      const svcs = listServices().filter((s) => inScope(ctx, s.project))
      const bg = listBgTasks().filter((b) => b.project === key && b.status === 'running')
      if (!svcs.length && !bg.length) return text('当前项目尚无服务。需要时使用 service_add 请求登记，用户批准后才能启动。')
      const out = svcs.map((s) => describe(s, 0))
      if (bg.length) out.push('后台命令（只读）：\n' + bg.map((b) => `- ${b.id}: ${b.command || b.description} (${b.status})`).join('\n'))
      return text(out.join('\n\n'))
    }, ro),
    createLocalTool('service_logs', '读取当前项目服务的近期输出（只读）。', schema({ service: str('服务名称或 ID'), lines: { type: 'integer', minimum: 1, maximum: 500 }, errors_only: { type: 'boolean' } }, ['service']), async (a: Record<string, any>) => {
      if (typeof a.service !== 'string' || (a.lines !== undefined && (!Number.isInteger(a.lines) || a.lines < 1 || a.lines > 500))) return text('服务日志参数无效。', true)
      const v = resolveService(ctx, a.service)
      if (typeof v === 'string') return text(v, true)
      return text(`${describe(v, 0)}\n\n${tailOf(v, a.lines ?? 100, a.errors_only === true) || '暂无符合条件的输出。'}`)
    }, ro),
    createLocalTool('service_add', '在 DeskCode 登记一个长期运行的服务。必须请求用户确认；用户可以选择添加并启动、只添加或拒绝。禁止根据自然语言自行批准。', schema({
      name: str('服务显示名称'), command: str('实际运行的 shell 命令'), cwd: { type: 'string', description: '相对当前项目的目录或绝对路径' },
      port: { type: 'integer', minimum: 1, maximum: 65535 }, ready_pattern: { type: 'string' }, ready_delay: { type: 'number', minimum: 0, maximum: 600 },
      env: { type: 'object', additionalProperties: { type: 'string' } }, start: { type: 'boolean', description: '是否启动；最终以用户审批为准' }
    }, ['name', 'command']), async (a: Record<string, any>, extra: { signal: AbortSignal }) => {
      if (typeof a.name !== 'string' || !a.name.trim() || typeof a.command !== 'string' || !a.command.trim()) return text('服务名称或命令不能为空。', true)
      const existing = findService(ctx.cwd(), a.name, ctx.also?.())
      const exact = existing && existing.name.toLowerCase() === a.name.trim().toLowerCase() ? existing : undefined
      const snapshot = exact ? JSON.stringify(exact) : undefined
      const ask: Record<string, any> = { ...a, start: a.start !== false, ...(exact ? { replaces: { id: exact.id, command: exact.command } } : {}) }
      const d = await ctx.confirm('mcp__deskcode__service_add', ask, extra.signal)
      if (d.behavior !== 'allow') return denied(d.message)
      try {
        checkCancelled(extra.signal)
        const now = findService(ctx.cwd(), a.name, ctx.also?.())
        if ((exact && (!now || JSON.stringify(now) !== snapshot)) || (!exact && now)) return text('审批期间同名服务配置已改变，本次审批已失效，请重新请求。', true)
        const i = { ...ask, ...(d.updatedInput ?? {}) }
        const env = typeof i.env === 'string' ? parseEnvText(i.env) : i.env && typeof i.env === 'object' ? i.env : undefined
        const input = { name: String(i.name), command: String(i.command), cwd: String(i.cwd ?? ''), env, ready: readyFromToolInput(i) }
        const v = exact ? updateService(exact.id, input, 'agent') : addService({ ...input, project: ctx.cwd(), origin: 'claude', taskId: ctx.taskId }, 'agent')
        if (i.start === false) return text(`服务「${v.name}」已${exact ? '更新' : '登记'}，未启动。用户选择了只添加，不得自行改用其它方式启动。`)
        checkCancelled(extra.signal)
        try {
          if (exact && isServiceLive(v.id)) await restartService(v.id, 'agent', ctx.taskId)
          else await startService(v.id, 'agent', ctx.taskId)
        } catch (e: any) {
          return text(`服务已登记，但启动失败：${e?.message ?? e}`, true)
        }
        const after = await waitSettled(v.id, 60_000)
        if (!after) return text('服务已登记，但无法读取启动后的状态，不能确认已启动。', true)
        return text(`服务已登记。\n${describe(after, 30)}${after.run.status === 'starting' ? '\n60 秒后仍在启动，尚不能确认就绪，请稍后读取日志。' : ''}`, after.run.status === 'crashed' || after.run.status === 'exited')
      } catch (e: any) {
        return text(`服务登记失败：${e?.message ?? e}`, true)
      }
    }),
    ...mutations
  ]
}
export const SERVICE_PROMPT = [
  'DeskCode has a Services panel. For long-running servers, APIs, watchers or workers call mcp__deskcode__service_add instead of Bash run_in_background, nohup or a trailing &.',
  'Use service_list to check registered project services first. Every mutation requires an actual tool approval. Never treat chat text as approval. If the request is denied or cancelled, do not start it another way.',
  'The user can choose add-only; a registered service is not necessarily running or ready. Report its real status and use service_logs to diagnose failures.'
].join('\n')
