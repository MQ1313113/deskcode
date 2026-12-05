#!/usr/bin/env node
'use strict'
// No model, HTTP client, shell command execution, credential lookup or private key.
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline')
const args = process.argv.slice(2), value = key => args.indexOf(key) < 0 ? undefined : args[args.indexOf(key) + 1]
if (args.includes('--version')) { console.log('full-access-offline-fixture 1.0'); process.exit(0) }
const session = value('--session-id') || value('--resume')
const log = row => fs.appendFileSync(process.env.FA_LOG, JSON.stringify({ pid: process.pid, session, ...row }) + '\n')
log({ event: 'spawn', args, cwd: process.cwd(), credentialKeys: Object.keys(process.env).filter(k => /TOKEN|API_KEY|PRIVATE_KEY/.test(k)) })
let mode = value('--permission-mode'), hooks = [], servers = [], seq = 0, held = false
const requests = new Map()
const emit = row => process.stdout.write(JSON.stringify(row) + '\n')
const response = (id, result = {}) => emit({ type: 'control_response', response: { subtype: 'success', request_id: id, response: result } })
const ask = (kind, request, data) => { const id = kind + '-' + (++seq); requests.set(id, { kind, ...data }); emit({ type: 'control_request', request_id: id, request }); return id }
const result = text => emit({ type: 'result', session_id: session, uuid: 'result-' + (++seq), subtype: 'success', is_error: false, result: text })
function marker(target) {
  const root = path.resolve(process.env.FA_ROOT), file = path.resolve(target)
  if (!file.startsWith(root + path.sep)) throw new Error('fixture target escaped its disposable root')
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'offline-approved\n'); log({ event: 'write', path: file })
}
function permission(target) {
  if (mode === 'bypassPermissions') { marker(target); result('approved'); return }
  ask('permission', { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: target, content: 'offline-approved\n' }, tool_use_id: 'write-' + seq, permission_suggestions: [] }, { target })
}
const cli = readline.createInterface({ input: process.stdin })
cli.on('line', line => {
  const row = JSON.parse(line); log({ event: 'input', row })
  if (row.type === 'control_request') {
    const req = row.request
    if (req.subtype === 'initialize') { hooks = req.hooks?.PreToolUse || []; servers = req.sdkMcpServers || []; response(row.request_id, { models: [{ value: 'offline-fixture', displayName: 'Offline' }], commands: [], hooks_applied: true, hook_on_failure_supported: true }); return }
    if (req.subtype === 'get_hooks_listing') { response(row.request_id, { policy: { allDisabled: false, disabledByPolicy: false, managedOnly: false }, hooks: [] }); return }
    if (req.subtype === 'set_permission_mode') { mode = req.mode; response(row.request_id); return }
    response(row.request_id)
    if (req.subtype === 'interrupt' && held) { held = false; result('interrupted') }
    return
  }
  if (row.type === 'control_response') {
    const r = row.response, req = requests.get(r.request_id)
    if (!req) return
    requests.delete(r.request_id)
    const answer = r.response || {}
    if (req.kind === 'hook') {
      if (answer.hookSpecificOutput?.permissionDecision === 'deny') { log({ event: 'hook-deny', target: req.target }); result('memory denied') }
      else permission(req.target)
    } else if (req.kind === 'permission') { if (answer.behavior === 'allow') marker(req.target); result('permission ' + answer.behavior) }
    return
  }
  if (row.type !== 'user') return
  const tools = ['Write', 'Bash', ...servers.flatMap(n => ['show_file', 'service_list', 'service_logs', 'service_add', 'service_start', 'service_stop', 'service_restart'].map(t => 'mcp__' + n + '__' + t))]
  emit({ type: 'system', subtype: 'init', session_id: session, permissionMode: mode, tools, mcp_servers: servers.map(name => ({ name, status: 'connected' })) })
  const content = row.message.content
  const text = typeof content === 'string' ? content : content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  if (text === 'HOLD') { held = true; return }
  const match = text.match(/^WRITE (.+)$/m)
  if (match) {
    const callback = hooks.find(h => h.matcher?.includes('Write'))?.hookCallbackIds?.[0]
    if (!callback) throw new Error('memory guard not negotiated')
    ask('hook', { subtype: 'hook_callback', callback_id: callback, input: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: match[1], content: 'offline-approved\n' } }, tool_use_id: 'hook-' + seq }, { target: match[1] }); return
  }
  result('offline complete')
})
cli.on('close', () => process.exit(0))
process.stdout.on('error', () => process.exit(0))
