#!/usr/bin/env node
'use strict';
// Explicit local synthetic CLI; not official Claude, no model or HTTP calls.
const fs = require('node:fs'), path = require('node:path'), readline = require('node:readline');
const run = process.env.RUN;
if (!run?.startsWith('/tmp/dc043-perm-ui/runs/')) throw new Error('Disposable UI run required');
const args = process.argv.slice(2), value = key => args[args.indexOf(key) + 1];
// Match the application's version protocol while visibly identifying this as a fixture.
if (args.includes('--version')) { console.log('2.1.335-task-permission-offline-fixture (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: false, authMethod: 'none' })); process.exit(1); }
const sid = value('--session-id') || value('--resume');
const log = (event, extra = {}) => fs.appendFileSync(path.join(run, 'logs/fixture.jsonl'), JSON.stringify({ event, pid: process.pid, sid, ...extra }) + '\n');
log('spawn', { args, cwd: process.cwd(), credentialKeys: Object.keys(process.env).filter(k => /TOKEN|API_KEY|PRIVATE_KEY/.test(k)) });
let mode = value('--permission-mode'), seq = 0, held = false, hooks = [], servers = [];
const pending = new Map(), emit = row => process.stdout.write(JSON.stringify({ session_id: sid, ...row }) + '\n');
const response = (id, answer = {}) => emit({ type: 'control_response', response: { subtype: 'success', request_id: id, response: answer } });
function result(text) {
  emit({ type: 'assistant', message: { id: 'offline-message-' + (++seq), role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: null, uuid: 'offline-assistant-' + seq });
  emit({ type: 'result', subtype: 'success', is_error: false, result: text, duration_ms: 10, num_turns: 1, total_cost_usd: 0, uuid: 'offline-result-' + (++seq) });
}
function ask(kind, request, extra) { const id = kind + '-' + (++seq); pending.set(id, { kind, ...extra }); emit({ type: 'control_request', request_id: id, request }); }
function marker(target) {
  const file = path.resolve(target);
  if (!file.startsWith(path.join(run, 'work') + path.sep)) throw new Error('Marker escaped disposable work directory');
  fs.writeFileSync(file, 'offline-approved\n'); log('write', { target: file });
}
function permission(target) {
  if (mode === 'bypassPermissions') { marker(target); result('OFFLINE_WRITE_ALLOWED'); return; }
  const toolId = 'offline-write-' + (++seq), input = { file_path: target, content: 'offline-approved\n' };
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Write', input }] }, uuid: 'offline-tool-' + seq });
  ask('permission', { subtype: 'can_use_tool', tool_name: 'Write', input, tool_use_id: toolId, permission_suggestions: [] }, { target, toolId });
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const row = JSON.parse(line); log('input', { row });
  if (row.type === 'control_request') {
    const req = row.request || {};
    if (req.subtype === 'initialize') {
      hooks = req.hooks?.PreToolUse || []; servers = req.sdkMcpServers || [];
      response(row.request_id, { commands: [], models: [{ value: 'offline-fixture', displayName: '纯本地 UI 夹具' }], hooks_applied: true, hook_on_failure_supported: true }); return;
    }
    if (req.subtype === 'get_hooks_listing') { response(row.request_id, { policy: { allDisabled: false, disabledByPolicy: false, managedOnly: false }, hooks: [] }); return; }
    if (req.subtype === 'set_permission_mode') mode = req.mode;
    response(row.request_id);
    if (req.subtype === 'interrupt' && held) { held = false; result('OFFLINE_INTERRUPTED'); }
    return;
  }
  if (row.type === 'control_response') {
    const r = row.response, req = pending.get(r.request_id);
    if (!req) return;
    pending.delete(r.request_id); const answer = r.response || {};
    if (req.kind === 'hook') {
      if (answer.hookSpecificOutput?.permissionDecision === 'deny') result('OFFLINE_MEMORY_DENIED');
      else permission(req.target);
    } else if (req.kind === 'permission') {
      log('decision', { behavior: answer.behavior, target: req.target });
      if (answer.behavior === 'allow') marker(req.target);
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: req.toolId, content: answer.behavior === 'allow' ? 'allowed' : 'denied', is_error: answer.behavior !== 'allow' }] }, parent_tool_use_id: null, uuid: 'offline-tool-result-' + (++seq) });
      result('OFFLINE_WRITE_' + String(answer.behavior).toUpperCase());
    }
    return;
  }
  if (row.type !== 'user') return;
  emit({ type: 'system', subtype: 'init', permissionMode: mode, tools: ['Write', 'Bash', ...servers.flatMap(n => ['show_file', 'service_list', 'service_logs', 'service_add', 'service_start', 'service_stop', 'service_restart'].map(t => 'mcp__' + n + '__' + t))], mcp_servers: servers.map(name => ({ name, status: 'connected' })) });
  const content = row.message.content, text = typeof content === 'string' ? content : content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  if (text === 'HOLD') { held = true; return; }
  const match = text.match(/^WRITE (.+)$/m);
  if (match) {
    const callback = hooks.find(h => h.matcher?.includes('Write'))?.hookCallbackIds?.[0];
    if (!callback) throw new Error('Real transport memory guard not negotiated');
    ask('hook', { subtype: 'hook_callback', callback_id: callback, input: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: match[1], content: 'offline-approved\n' } }, tool_use_id: 'offline-hook-' + seq }, { target: match[1] }); return;
  }
  result('OFFLINE_COMPLETE ' + text);
});
process.stdout.on('error', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
