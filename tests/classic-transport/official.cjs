'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const cp = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { query, createLocalTool, createLocalServer } = require('./build/classicTransport.js');
const run = process.env.RUN, cli = process.env.CLI;
const checks = [], records = [];
let server;
const timeout = setTimeout(() => { console.error('Official test deadline'); process.exit(2) }, 100000);
const note = (label, data = {}) => { checks.push({ label, ...data }); console.log(label, JSON.stringify(data)) };
const flatten = c => typeof c === 'string' ? c : (c || []).filter(x => x.type === 'text').map(x => x.text).join('\n');
const envFor = port => ({ HOME: path.join(run, 'home'), CLAUDE_CONFIG_DIR: path.join(run, 'config'), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port, ANTHROPIC_AUTH_TOKEN: 'synthetic-loopback-not-real', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
function gateway(req, res) {
  let raw = ''; req.on('data', b => raw += b); req.on('end', () => {
    let d; try { d = JSON.parse(raw || '{}') } catch { res.writeHead(400); return res.end() }
    if (req.url.includes('count_tokens')) { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"input_tokens":20}') }
    if (!req.url.match(/\/messages(?:\?|$)/)) { res.writeHead(404); return res.end('{}') }
    const messages = d.messages || [], allText = messages.filter(m => m.role === 'user').map(m => flatten(m.content)).join('\n');
    const toolResult = messages.flatMap(m => Array.isArray(m.content) ? m.content : []).findLast(x => x.type === 'tool_result');
    if (allText.includes('PROVIDER_403')) { res.writeHead(403, {'content-type':'application/json'}); return res.end(JSON.stringify({type:'error',error:{type:'permission_error',message:'Synthetic loopback service rejects access'}})) }
    const scenario = allText.includes('LOCAL_TOOL') ? 'local' : allText.includes('DENY_WRITE') ? 'hook' : allText.includes('APPROVE_WRITE') ? 'allow' : allText.includes('DENY_PERMISSION') ? 'deny' : 'text';
    records.push({ path: req.url, scenario, toolResult: toolResult ? {is_error:toolResult.is_error, content:toolResult.content} : null, tools: (d.tools || []).map(t => t.name) });
    let content = [{type:'text',text:'CLASSIC_OFFICIAL_COMPLETE_中文_✓\nEND_REPLY'}];
    if (!toolResult && scenario === 'local') content = [{type:'tool_use',id:'tool_local',name:'mcp__deskcode__echo',input:{text:'hello local'}}];
    if (!toolResult && ['hook','allow','deny'].includes(scenario)) content = [{type:'tool_use',id:'tool_write',name:'Write',input:{file_path:path.join(run,'work',scenario+'-marker.txt'),content:'written only if authorized'}}];
    if (!toolResult && allText.includes('FULL_ACCESS_')) {
      const cmd = allText.includes('FULL_ACCESS_COMMAND');
      const marker = allText.includes('FULL_ACCESS_GUARDED') ? 'protected.txt' : 'full-write.txt';
      content = [{type:'tool_use',id:'tool_full',name:cmd?'Bash':'Write',input:cmd?{command:"printf 'local-command-ok' > ./full-command.txt",description:'在测试目录写一个临时标记'}:{file_path:path.join(run,'work',marker),content:'local-write-ok'}}];
    }
    const msg = {id:'msg_'+randomUUID(),type:'message',role:'assistant',model:d.model || 'loopback',content,stop_reason:content[0].type === 'tool_use' ? 'tool_use' : 'end_turn',stop_sequence:null,usage:{input_tokens:20,output_tokens:20}};
    if (!d.stream) { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify(msg)) }
    res.writeHead(200, {'content-type':'text/event-stream'});
    const emit = (event, value) => res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
    emit('message_start',{type:'message_start',message:{...msg,content:[],stop_reason:null,usage:{input_tokens:20,output_tokens:0}}});
    content.forEach((b,i) => { emit('content_block_start',{type:'content_block_start',index:i,content_block:b.type === 'text' ? {type:'text',text:''} : {...b,input:{}}}); emit('content_block_delta',{type:'content_block_delta',index:i,delta:b.type === 'text' ? {type:'text_delta',text:b.text} : {type:'input_json_delta',partial_json:JSON.stringify(b.input)}}); emit('content_block_stop',{type:'content_block_stop',index:i}) });
    emit('message_delta',{type:'message_delta',delta:{stop_reason:msg.stop_reason,stop_sequence:null},usage:{output_tokens:20}}); emit('message_stop',{type:'message_stop'}); res.end();
  });
}
const noPrompt = () => ({ async *[Symbol.asyncIterator]() { await new Promise(() => {}) } });
async function turn(text, extra = {}) {
  const stderr = [], rows = [], id = randomUUID();
  const q = query({prompt:text,options:{env:envFor(server.address().port),cwd:path.join(run,'work'),pathToClaudeCodeExecutable:cli,sessionId:id,settingSources:[],strictMcpConfig:true,persistSession:false,includePartialMessages:true,controlTimeoutMs:20000,stderr:d=>stderr.push(d),...extra}});
  try { for await (const m of q) rows.push(m) } catch (e) { console.error('TURN FAILED',text,e.message,stderr.join('')); throw e } finally { q.close() }
  assert.ok(rows.find(m=>m.type === 'result' && m.subtype === 'success' && !m.is_error));
  assert.ok(rows.filter(m=>m.type === 'assistant').some(m=>m.message?.content?.some(b=>b.text?.includes('END_REPLY'))));
  assert.ok(rows.some(m=>m.type === 'stream_event'));
  fs.writeFileSync(path.join(run,text+'.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  return rows;
}
(async () => {
  assert.deepEqual(fs.readdirSync('/home'),[]); assert.deepEqual(fs.readdirSync('/root'),[]);
  const external = await new Promise(resolve => { const s = net.connect(443,'1.1.1.1'); s.on('error',e=>resolve(e.code)); s.on('connect',()=>{s.destroy();resolve('CONNECTED')}); s.setTimeout(500,()=>{s.destroy();resolve('TIMEOUT')}) });
  assert.equal(external,'ENETUNREACH'); note('isolation',{maskedHomes:true,external,version:cp.execFileSync(cli,['--version'],{encoding:'utf8'}).trim()});
  server = http.createServer(gateway); await new Promise(r=>server.listen(0,'127.0.0.1',r));
  if (process.env.FULL_ACCESS_QA === '1') {
    assert.notEqual(process.getuid(),0,'权限模式应与普通桌面用户一致');
    let prompts = 0, blocked = 0;
    const options = {permissionMode:'bypassPermissions',allowDangerouslySkipPermissions:true,
      canUseTool:async()=>{prompts++;return {behavior:'deny',message:'Unexpected interactive approval'}},
      hooks:{PreToolUse:[{matcher:'Write',hooks:[async input=>{
        if(path.basename(input.tool_input.file_path)!=='protected.txt') return {continue:true};
        blocked++; return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'Protected QA marker'}};
      }]}]}};
    const cases = [['FULL_ACCESS_WRITE','full-write.txt','local-write-ok'],['FULL_ACCESS_COMMAND','full-command.txt','local-command-ok'],['FULL_ACCESS_GUARDED','protected.txt',null]];
    for(const [token,file,expected] of cases){
      const target=path.join(run,'work',file); assert.equal(fs.existsSync(target),false);
      const rows=await turn(token,options); assert.equal(rows.find(m=>m.type==='system'&&m.subtype==='init')?.permissionMode,'bypassPermissions');
      if(expected===null) assert.equal(fs.existsSync(target),false); else assert.equal(fs.readFileSync(target,'utf8'),expected);
      assert.equal(prompts,0);note(token,{interactivePrompts:prompts,blocked,markerPresent:fs.existsSync(target)});
    }
    assert.equal(blocked,1);fs.writeFileSync(path.join(run,'summary.json'),JSON.stringify({passed:true,checks},null,2)+'\n');return;
  }
  const q = query({prompt:noPrompt(),options:{env:envFor(server.address().port),cwd:path.join(run,'work'),pathToClaudeCodeExecutable:cli,settingSources:[],persistSession:false,controlTimeoutMs:20000}});
  try { const r = await q.initializationResult(); assert.ok(r.models.length); assert.ok(Array.isArray(r.commands)); assert.equal(records.length,0); note('initialize-only-no-model-request',{models:r.models.length,commands:r.commands.length,version:r.claude_code_version,hookSupport:r.hook_on_failure_supported}); await q.setModel('sonnet'); await q.setPermissionMode('plan'); await q.interrupt(); note('real-control-acks') } finally { q.close() }
  await turn('TEXT'); note('raw-stream-text');
  const persistedId=randomUUID();
  const pending=[],waiters=[];
  const input={push(text){const m={type:'user',session_id:persistedId,parent_tool_use_id:null,message:{role:'user',content:text}};if(waiters.length)waiters.shift()({value:m,done:false});else pending.push(m)},[Symbol.asyncIterator](){return{next:()=>pending.length?Promise.resolve({value:pending.shift(),done:false}):new Promise(r=>waiters.push(r)),return:async()=>{while(waiters.length)waiters.shift()({done:true});return{done:true}}}}};
  const dialog=query({prompt:input,options:{env:envFor(server.address().port),cwd:path.join(run,'work'),pathToClaudeCodeExecutable:cli,sessionId:persistedId,settingSources:[],controlTimeoutMs:20000}});
  const dialogRows=[];input.push('FIRST_PERSISTED');
  for await(const m of dialog){dialogRows.push(m);if(m.type==='result'){if(dialogRows.filter(r=>r.type==='result').length===1)input.push('FOLLOWUP_PERSISTED');else{dialog.close();break}}}
  assert.equal(dialogRows.filter(r=>r.type==='result').length,2);assert.equal(new Set(dialogRows.filter(r=>r.session_id).map(r=>r.session_id)).size,1);note('same-process-followup',{sessionId:persistedId,results:2});
  await new Promise(r=>setTimeout(r,200));
  const resumedRows=await turn('RESUMED_PERSISTED',{sessionId:undefined,resume:persistedId,persistSession:true});
  assert.ok(resumedRows.filter(r=>r.session_id).every(r=>r.session_id===persistedId));note('real-session-resume',{sessionId:persistedId});
  let called = 0;
  const local = createLocalServer({name:'deskcode',version:'1.0.0',tools:[createLocalTool('echo','Echo a test value',{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},async a=>{called++;return {content:[{type:'text',text:'LOCAL:'+a.text}]}},{annotations:{readOnlyHint:true}})]});
  const localRows = await turn('LOCAL_TOOL',{mcpServers:{deskcode:local},allowedTools:['mcp__deskcode__echo']});
  assert.equal(called,1); assert.ok(records.some(r=>r.scenario === 'local' && r.toolResult && JSON.stringify(r.toolResult).includes('LOCAL:hello local'))); assert.ok(localRows.some(m=>m.type === 'user' && m.message?.content?.some(b=>b.type === 'tool_result'))); note('real-sdkMcpServers-jsonrpc-echo',{called});
  let hookCount = 0;
  await turn('DENY_WRITE',{permissionMode:'acceptEdits',hooks:{PreToolUse:[{matcher:'Write',hooks:[async (input,id,{signal})=>{hookCount++;assert.equal(input.hook_event_name,'PreToolUse');assert.ok(id);assert.equal(signal.aborted,false);return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'isolated memory guard'}}}]}]}});
  assert.equal(hookCount,1); assert.equal(fs.existsSync(path.join(run,'work','hook-marker.txt')),false); note('real-fail-closed-hook',{hookCount,noFile:true});
  for (const allow of [true,false]) {
    let permissionCount = 0;
    await turn(allow?'APPROVE_WRITE':'DENY_PERMISSION',{permissionMode:'manual',canUseTool:async (name,input,o)=>{permissionCount++;assert.equal(name,'Write');assert.ok(o.toolUseID);assert.ok(o.requestId);assert.equal(fs.existsSync(input.file_path),false);return allow?{behavior:'allow',updatedInput:input}:{behavior:'deny',message:'QA denied'} }});
    assert.equal(permissionCount,1);assert.equal(fs.existsSync(path.join(run,'work',(allow?'allow':'deny')+'-marker.txt')),allow);note('real-permission-'+(allow?'allow':'deny'),{permissionCount});
  }
  for (const scenario of ['PROVIDER_403','NO_CREDENTIAL']) {
    const env=envFor(server.address().port), rows=[];
    if(scenario === 'NO_CREDENTIAL') delete env.ANTHROPIC_AUTH_TOKEN;
    const q=query({prompt:scenario,options:{env,cwd:path.join(run,'work'),pathToClaudeCodeExecutable:cli,settingSources:[],persistSession:false,controlTimeoutMs:20000}});
    let error;
    try {for await(const m of q)rows.push(m)} catch(e) {error=e} finally {q.close()}
    fs.writeFileSync(path.join(run,scenario+'.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    assert.ok(error,'provider failure must reject the iterator');
    if(scenario === 'PROVIDER_403') assert.ok(error.message.includes('403') && !error.message.includes('认证失败（401'),error.message);
    else assert.ok(error.message.includes('没有可用凭据'),error.message);
    note('real-error-'+scenario,{message:error.message});
  }
  fs.writeFileSync(path.join(run,'summary.json'),JSON.stringify({passed:true,checks,requests:records},null,2)+'\n');
})().catch(e=>{console.error(e.stack);fs.writeFileSync(path.join(run,'summary.json'),JSON.stringify({passed:false,error:e.stack,checks,requests:records},null,2)+'\n');process.exitCode=1}).finally(async()=>{if(server)await new Promise(r=>server.close(r));clearTimeout(timeout)});
