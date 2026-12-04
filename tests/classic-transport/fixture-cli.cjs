#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const mode = process.env.FIXTURE_MODE || 'normal';
const args = process.argv.slice(2);
const value = key => args[args.indexOf(key) + 1];
const session = value('--session-id') || value('--resume');
if (process.env.FIXTURE_LOG) fs.writeFileSync(process.env.FIXTURE_LOG+'.spawn',JSON.stringify({args,sdkClient:process.env.CLAUDE_AGENT_SDK_CLIENT_APP,entrypoint:process.env.CLAUDE_CODE_ENTRYPOINT,cwd:process.cwd()})+'\n');
const log = row => { if (process.env.FIXTURE_LOG) fs.appendFileSync(process.env.FIXTURE_LOG,JSON.stringify(row)+'\n') };
const emit = row => process.stdout.write(JSON.stringify(row)+'\n');
const response = (id,r={}) => emit({type:'control_response',response:{subtype:'success',request_id:id,response:r}});
const init = () => emit({type:'system',subtype:'init',session_id:session,tools:['Write','mcp__deskcode__echo'],mcp_servers:serverNames.map(name=>({name,status:mode === 'mcp-disconnected' ? 'failed' : 'connected',source:'sdk'})),permissionMode:value('--permission-mode')});
const result = text => { emit({type:'assistant',session_id:session,uuid:'assistant-'+Date.now(),message:{id:'msg_fixture',role:'assistant',content:[{type:'text',text}]}}); emit({type:'result',session_id:session,subtype:'success',is_error:false,result:text}) };
const ask = (id,r) => emit({type:'control_request',request_id:id,request:r});
let initialized = false, hookId, localPhase = 0, turns = 0, serverNames = [];
const cli = readline.createInterface({input:process.stdin});
cli.on('line',line => {
  const row = JSON.parse(line); log(row);
  if (row.type === 'control_request') {
    const r = row.request;
    if (r.subtype === 'initialize') {
      if (mode === 'init-hang') return;
      initialized = true;
      hookId = r.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
      serverNames = r.sdkMcpServers || [];
      response(row.request_id,{models:[{value:'fixture-model',displayName:'Fixture'}],commands:[{name:'fixture'}],hooks_applied:mode !== 'hooks-unapplied',hook_on_failure_supported:mode !== 'hooks-unsupported'});
      return;
    }
    if (r.subtype === 'get_hooks_listing') { response(row.request_id,{policy:{allDisabled:mode === 'hooks-disabled',disabledByPolicy:mode === 'hooks-managed-disabled',managedOnly:mode === 'hooks-managed-only'},hooks:[]}); return }
    if (mode === 'control-hang') return;
    if (mode === 'control-reject') return emit({type:'control_response',response:{subtype:'error',request_id:row.request_id,error:'Unsupported control'}});
    response(row.request_id,{});return;
  }
  if (row.type === 'control_response') {
    const r = row.response;
    if (r.request_id.startsWith('perm')) { result('decision:'+r.response?.behavior); return }
    if (r.request_id === 'hook') { result(JSON.stringify(r.response)); return }
    if (r.request_id.startsWith('rpc')) {
      const rpc = (method,params,id) => ask('rpc'+(++localPhase),{subtype:'mcp_message',server_name:'deskcode',message:{jsonrpc:'2.0',method,...(id === undefined ? {} : {id}),...(params ? {params} : {})}});
      if (localPhase === 1) rpc('notifications/initialized');
      else if (localPhase === 2) rpc('tools/list',{},'list');
      else if (localPhase === 3) {
        rpc('tools/call',{name:'echo',arguments:mode === 'mcp-invalid-args' ? {text:4} : {text:'echo ✓'}},'call');
        if (mode === 'mcp-cancel') setTimeout(()=>ask('notify-cancel',{subtype:'mcp_message',server_name:'deskcode',message:{jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:'call',reason:'QA cancelled'}}}),20);
      }
      else if (localPhase === 4) result(JSON.stringify(r.response));
      return;
    }
    return;
  }
  if (row.type !== 'user') return;
  if (!initialized) throw new Error('prompt before initialize');
  turns++; init();
  if (mode === 'bad-json') return process.stdout.write('{not-json}\n');
  if (mode === 'bad-utf8') return process.stdout.write(Buffer.from([0xff,0xfe,0x0a]));
  if (mode === 'truncated') { process.stdout.write('{"type":"assistant"'); return process.exit(0) }
  if (mode === 'disconnect') return process.exit(0);
  if (mode === 'oversized-line') return process.stdout.write('x'.repeat(8*1024*1024+1));
  if (mode === 'foreign-session') return emit({type:'assistant',session_id:'00000000-0000-0000-0000-000000000000',message:{content:[]}});
  if (mode === 'unknown-control') return ask('unknown',{subtype:'request_user_dialog',payload:{message:'not supported'}});
  if (mode === 'unknown-frame') return emit({type:'unimplemented_interaction',data:'no auto accept'});
  if (mode === 'buffer-overflow') { for(let i=0;i<34;i++)emit({type:'stream_event',session_id:session,payload:'x'.repeat(1024*1024)});return }
  if (mode === 'pending-overflow') { for(let i=0;i<34;i++)ask('pending-'+i,{subtype:'can_use_tool',tool_name:'Bash',input:{command:'fixture '+i},tool_use_id:'tool-'+i});return }
  if (mode.startsWith('perm')) {
    const input = {command:'printf full-visible-command',description:'complete approval detail'};
    if (mode === 'perm-big') input.description = 'x'.repeat(129*1024);
    if (mode === 'perm-secret') input.command = 'echo '+process.env.ANTHROPIC_AUTH_TOKEN;
    if (mode === 'perm-control-char') input.command = 'echo \u001b[31mhidden';
    ask('perm1',{subtype:'can_use_tool',tool_name:'Bash',input,tool_use_id:'tool_1',permission_suggestions:[{type:'addRules',rules:[{toolName:'Bash',ruleContent:'printf *'}],behavior:'allow',destination:'session'}],blocked_path:'/synthetic/blocked',decision_reason:'fixture request'});
    if (mode === 'perm-cancel') setTimeout(()=>emit({type:'control_cancel_request',request_id:'perm1'}),20);
    if (mode === 'perm-duplicate') ask('perm1',{subtype:'can_use_tool',tool_name:'Bash',input,tool_use_id:'tool_1'});
    return;
  }
  if (mode.startsWith('hook')) return ask('hook',{subtype:'hook_callback',callback_id:mode === 'hook-unknown' ? 'unknown' : hookId,input:{hook_event_name:'PreToolUse',tool_name:'Write',tool_input:{file_path:'/memory/other/MEMORY.md'}},tool_use_id:'hook_tool'});
  if (mode.startsWith('mcp')) {
    localPhase = 1; return ask('rpc1',{subtype:'mcp_message',server_name:'deskcode',message:{jsonrpc:'2.0',id:'init',method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}}});
  }
  if (mode === '403' || mode === '401' || mode === 'no-credential') return emit({type:'assistant',session_id:session,is_api_error_message:true,error:'authentication_failed',api_error_status:mode === 'no-credential' ? undefined : +mode,api_error:mode === 'no-credential' ? 'no_credential' : undefined,message:{content:[{type:'text',text:'raw synthetic failure'}]}});
  if (mode === 'stderr') {
    process.stderr.write('token='); process.stderr.write(process.env.ANTHROPIC_AUTH_TOKEN.slice(0,7));
    setTimeout(()=>{process.stderr.write(process.env.ANTHROPIC_AUTH_TOKEN.slice(7)+'\n');result('stderr done')},20); return;
  }
  if (mode === 'stderr-private') {process.stderr.write('-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PRIVATE_BODY_NOT_FOR_LOGS\n-----END PRIVATE KEY-----\n');result('private stderr done');return}
  if (mode === 'error-result') return emit({type:'result',session_id:session,subtype:'error_during_execution',is_error:true,errors:['fixture failure']});
  if (mode === 'partial-unicode') {
    const line = Buffer.from(JSON.stringify({type:'assistant',session_id:session,message:{content:[{type:'text',text:'中文 ✓ 完整'}]}})+'\n');
    let i = 0; const tick = () => { if (i === line.length) { result('unicode completed'); return } process.stdout.write(line.subarray(i,i+1)); i++; setImmediate(tick) }; tick(); return;
  }
  emit({type:'stream_event',session_id:session,event:{type:'content_block_delta',delta:{type:'text_delta',text:'partial'}}});
  emit({type:'assistant',session_id:session,message:{id:'msg_tool',content:[{type:'tool_use',name:'Write',id:'tool-original',input:{file_path:'/synthetic/output',content:'tool complete'}}]}});
  emit({type:'user',session_id:session,message:{role:'user',content:[{type:'tool_result',tool_use_id:'tool-original',content:'raw tool output'}]},parent_tool_use_id:null});
  emit({type:'system',subtype:'task_notification',session_id:session,task_id:'background-original',status:'completed'});
  result('complete '+turns);
});
cli.on('close',()=>process.exit(0));
process.stdout.on('error',()=>process.exit(0));
