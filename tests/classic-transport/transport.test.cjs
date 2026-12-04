'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { query, createLocalTool, createLocalServer } = require(process.env.CLASSIC_TRANSPORT_BUILD);
const fixture = path.join(__dirname,'fixture-cli.cjs');
const delay = ms => new Promise(r=>setTimeout(r,ms));
setTimeout(()=>{console.error('Fixture test suite exceeded its finite deadline');process.exit(2)},60000).unref();
function setup(t, mode = 'normal', extra = {}, prompt = 'test prompt') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'classic-transport-fixture.'));
  const log = path.join(dir,'stdin.jsonl');
  const id = randomUUID();
  const env = {PATH:process.env.PATH,HOME:dir,FIXTURE_MODE:mode,FIXTURE_LOG:log,ANTHROPIC_AUTH_TOKEN:'synthetic-fixture-secret-value',CLAUDE_AGENT_SDK_CLIENT_APP:'old-sdk-client',CLAUDE_CODE_ENTRYPOINT:'sdk-ts'};
  const q = query({prompt, options:{cwd:dir,env,sessionId:id,pathToClaudeCodeExecutable:fixture,settingSources:[],persistSession:false,controlTimeoutMs:1000,permissionTimeoutMs:100,toolTimeoutMs:1000,...extra}});
  t.after(()=>q.close());
  return {q,log,id,dir,rows:()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)):[]};
}
async function collect(q) { const rows=[];for await(const m of q)rows.push(m);return rows }
function never() { return {async *[Symbol.asyncIterator]() {await new Promise(()=>{})}} }
const hook = cb => ({PreToolUse:[{matcher:'Write|Edit',hooks:[cb]}]});
const local = handler => createLocalServer({name:'deskcode',version:'1.0.0',tools:[createLocalTool('echo','Echo a test value',{type:'object',properties:{text:{type:'string',minLength:1}},required:['text'],additionalProperties:false},handler,{annotations:{readOnlyHint:true}})]});

test('raw message data survives; no SDK identity, bypass flag, or hidden model probe',async t=>{
  const s=setup(t),rows=await collect(s.q);
  assert.ok(rows.some(r=>r.type==='stream_event'));
  assert.deepEqual(rows.find(r=>r.type==='assistant'&&r.message.id==='msg_tool').message.content[0],{type:'tool_use',name:'Write',id:'tool-original',input:{file_path:'/synthetic/output',content:'tool complete'}});
  assert.equal(rows.find(r=>r.type==='user').message.content[0].content,'raw tool output');
  assert.equal(rows.find(r=>r.type==='system'&&r.subtype==='task_notification').task_id,'background-original');
  assert.equal(rows.at(-1).result,'complete 1');
  const spawn=JSON.parse(fs.readFileSync(s.log+'.spawn','utf8'));
  assert.equal(spawn.sdkClient,undefined);assert.equal(spawn.entrypoint,undefined);
  assert.ok(!spawn.args.includes('--allow-dangerously-skip-permissions'));
  assert.ok(!spawn.args.includes('--dangerously-skip-permissions'));
  assert.equal(s.rows().filter(x=>x.type==='user').length,1);
  assert.ok(s.rows()[0].request.subtype==='initialize');
});
test('initialize-only query reads real init models without prompt',async t=>{
  const s=setup(t,'normal',{},never());
  assert.equal((await s.q.supportedModels())[0].value,'fixture-model');
  assert.equal((await s.q.supportedCommands())[0].name,'fixture');
  assert.equal(s.rows().filter(x=>x.type==='user').length,0);
  await s.q.setModel('fixture-2');await s.q.setPermissionMode('plan');await s.q.interrupt();await s.q.stopTask('background-1');
  assert.deepEqual(s.rows().filter(x=>x.type==='control_request').map(x=>x.request.subtype),['initialize','set_model','set_permission_mode','interrupt','stop_task']);
});
test('byte-split UTF8 JSON lines decode losslessly',async t=>{const rows=await collect(setup(t,'partial-unicode').q);assert.ok(rows.some(r=>r.message?.content?.[0]?.text==='中文 ✓ 完整'))});
for(const mode of ['bad-json','bad-utf8','truncated','disconnect','oversized-line','foreign-session','unknown-control','unknown-frame','perm-duplicate','hook-unknown']) {
  test('fails closed on '+mode,async t=>{
    const s=setup(t,mode,{canUseTool:()=>new Promise(()=>{}),hooks:hook(async()=>({continue:true}))});
    await assert.rejects(collect(s.q));
    assert.equal(s.rows().filter(x=>x.type==='control_response'&&x.response.response?.behavior==='allow').length,0);
  });
}
for(const [label,cb,behavior] of [
  ['allow',async(name,input,o)=>{assert.equal(name,'Bash');assert.equal(input.command,'printf full-visible-command');assert.equal(o.toolUseID,'tool_1');assert.ok(o.requestId);assert.equal(o.blockedPath,'/synthetic/blocked');assert.equal(o.decisionReason,'fixture request');assert.equal(o.suggestions.length,1);return {behavior:'allow',updatedInput:{...input,command:'approved replacement'},updatedPermissions:o.suggestions}},'allow'],
  ['deny',async()=>({behavior:'deny',message:'user denied'}),'deny'],
  ['no callback',undefined,'deny'],
  ['null decision',async()=>null,'deny'],
  ['throw',async()=>{throw Error('cannot show permission')},'deny'],
  ['missing behavior',async()=>({}),'deny'],
  ['timeout',async()=>new Promise(()=>{}),'deny'],
  ['persistent rules',async()=>({behavior:'allow',updatedPermissions:[{type:'addRules',destination:'userSettings',behavior:'allow',rules:[{toolName:'Bash'}]}]}),'deny'],
  ['implicit bypass',async()=>({behavior:'allow',updatedPermissions:[{type:'setMode',destination:'session',mode:'bypassPermissions'}]}),'deny']
]) test('permission '+label,async t=>{const s=setup(t,'perm',{canUseTool:cb});const rows=await collect(s.q);assert.equal(rows.at(-1).result,'decision:'+behavior);const res=s.rows().find(r=>r.type==='control_response');assert.equal(res.response.response.behavior,behavior);if(label==='allow')assert.equal(res.response.response.updatedInput.command,'approved replacement')});
for(const mode of ['perm-big','perm-secret','perm-control-char']) test('permission not fully displayable: '+mode,async t=>{let called=0;const s=setup(t,mode,{canUseTool:async()=>{called++;return{behavior:'allow'}}});const rows=await collect(s.q);assert.equal(rows.at(-1).result,'decision:deny');assert.equal(called,0)});
test('CLI cancellation aborts callback and late allow is never sent',async t=>{
  let resolve,signal;
  const s=setup(t,'perm-cancel',{canUseTool:async(_n,_i,o)=>{signal=o.signal;return new Promise(r=>resolve=r)}});
  const rows=[],consumer=(async()=>{for await(const m of s.q)rows.push(m)})();
  for(let i=0;i<100&&!signal?.aborted;i++)await delay(10);
  assert.equal(signal.aborted,true);resolve({behavior:'allow'});await delay(50);s.q.close();await consumer;
  assert.equal(s.rows().filter(r=>r.type==='control_response'&&r.response.response?.behavior==='allow').length,0);
});
for(const mode of ['init-hang','control-hang','control-reject']) test('control must receive a supported ack: '+mode,async t=>{
  const s=setup(t,mode,{controlTimeoutMs:100},never());
  await assert.rejects(mode==='init-hang'?s.q.supportedModels():s.q.setModel('fixture-model'));
  await assert.rejects(collect(s.q));
});
for(const mode of ['hooks-unsupported','hooks-unapplied','hooks-disabled','hooks-managed-disabled','hooks-managed-only']) test('unsupported memory hooks stop BEFORE user input: '+mode,async t=>{
  const s=setup(t,mode,{hooks:hook(async()=>({continue:true}))});await assert.rejects(collect(s.q));assert.equal(s.rows().filter(r=>r.type==='user').length,0);
});
test('hook callback and official hookCallbackIds preserve deny decision',async t=>{
  let count=0;const s=setup(t,'hook',{hooks:hook(async(input,id,{signal})=>{count++;assert.equal(input.tool_input.file_path,'/memory/other/MEMORY.md');assert.equal(id,'hook_tool');assert.equal(signal.aborted,false);return{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'memory guard'}}})});
  await collect(s.q);assert.equal(count,1);const init=s.rows()[0].request.hooks.PreToolUse[0];assert.equal(init.onFailure,'block');assert.equal(init.hookCallbackIds.length,1);assert.ok(JSON.stringify(s.rows()).includes('memory guard'));
});
test('throwing hook never degrades to continue',async t=>{const s=setup(t,'hook',{hooks:hook(async()=>{throw Error('guard failed')})});await assert.rejects(collect(s.q));assert.equal(s.rows().filter(r=>r.type==='control_response'&&r.response.response?.continue===true).length,0)});
test('hook without a response is aborted and never defaults to continue',async t=>{let signal;const s=setup(t,'hook',{hooks:{PreToolUse:[{matcher:'Write',timeout:0.05,hooks:[async(_i,_id,o)=>{signal=o.signal;await new Promise(()=>{})}]}]}});await assert.rejects(collect(s.q));assert.equal(signal.aborted,true)});
test('local MCP JSON-RPC initialize/list/call works without MCP SDK or zod',async t=>{
  let count=0;const s=setup(t,'mcp',{mcpServers:{deskcode:local(async(a,{signal})=>{count++;assert.equal(signal.aborted,false);return{content:[{type:'text',text:a.text}]}})}});
  const rows=await collect(s.q);assert.equal(count,1);assert.ok(rows.at(-1).result.includes('echo ✓'));
  const list=s.rows().find(r=>r.type==='control_response'&&r.response.response?.mcp_response?.id==='list');assert.equal(list.response.response.mcp_response.result.tools[0].annotations.readOnlyHint,true);assert.equal(list.response.response.mcp_response.result.tools[0].inputSchema.required[0],'text');
});
test('invalid local MCP args never reach a handler',async t=>{let count=0;const s=setup(t,'mcp-invalid-args',{mcpServers:{deskcode:local(async()=>{count++;return{content:[]}})}});const rows=await collect(s.q);assert.equal(count,0);assert.ok(rows.at(-1).result.includes('-32602'))});
test('unconnected local tool bridge fails instead of silently downgrading',async t=>{let count=0;const s=setup(t,'mcp-disconnected',{mcpServers:{deskcode:local(async()=>{count++;return{content:[]}})}});await assert.rejects(collect(s.q),/本地工具桥/);assert.equal(count,0)});
test('local tool exceptions are isError, never success',async t=>{const s=setup(t,'mcp',{mcpServers:{deskcode:local(async()=>{throw Error('private failure secret')})}});const rows=await collect(s.q);assert.ok(rows.at(-1).result.includes('isError'));assert.ok(!rows.at(-1).result.includes('private failure'))});
test('local tool without a response is aborted and terminates the task',async t=>{let signal;const s=setup(t,'mcp',{toolTimeoutMs:75,mcpServers:{deskcode:local(async(_a,o)=>{signal=o.signal;await new Promise(()=>{})})}});await assert.rejects(collect(s.q));assert.equal(signal.aborted,true)});
test('MCP cancellation notification reaches the local handler signal',async t=>{let aborted=false;const s=setup(t,'mcp-cancel',{mcpServers:{deskcode:local(async(_a,{signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve({content:[{type:'text',text:'cancelled'}]})},{once:true})))}});const rows=await collect(s.q);assert.equal(aborted,true);assert.ok(rows.at(-1).result.includes('-32000'))});
test('pending permission upper bound denies and terminates instead of accumulating',async t=>{const s=setup(t,'pending-overflow',{permissionTimeoutMs:1000,canUseTool:()=>new Promise(()=>{})});await assert.rejects(collect(s.q));assert.equal(s.rows().filter(r=>r.type==='control_response'&&r.response.response?.behavior==='allow').length,0)});
test('unconsumed output is bounded and cannot silently discard tool/message frames',async t=>{const s=setup(t,'buffer-overflow');await s.q.supportedModels();for(let i=0;i<200&&!s.q.stopped;i++)await delay(25);assert.equal(s.q.stopped,true,'transport must stop before any output consumer starts');await assert.rejects(collect(s.q),/队列/)});
test('stderr secrets split across chunks are redacted as complete bounded lines',async t=>{const stderr=[];const s=setup(t,'stderr',{stderr:x=>stderr.push(x)});await collect(s.q);assert.ok(stderr.join('').includes('[已隐藏凭据]'));assert.ok(!stderr.join('').includes('synthetic-fixture-secret-value'))});
test('stderr multi-line private key content is never forwarded',async t=>{const stderr=[];const s=setup(t,'stderr-private',{stderr:x=>stderr.push(x)});await collect(s.q);assert.ok(!stderr.join('').includes('SYNTHETIC_PRIVATE_BODY_NOT_FOR_LOGS'));assert.ok(stderr.join('').includes('[已隐藏私密数据]'))});
for(const mode of ['403','401','no-credential','error-result']) test('provider error is not success: '+mode,async t=>{const s=setup(t,mode);await assert.rejects(collect(s.q),e=>mode==='403'?e.message.includes('403')&&e.message.includes('不表示'):mode==='no-credential'?e.message.includes('没有可用凭据'):true)});
test('strict unsupported options / schema / mode fail before spawn',()=>{
  assert.throws(()=>query({prompt:'x',options:{strictMcpConfig:false}}));
  assert.throws(()=>query({prompt:'x',options:{permissionMode:'bypassPermissions'}}));
  assert.throws(()=>query({prompt:'x',options:{extraArgs:{'dangerously-skip-permissions':true}}}));
  assert.throws(()=>query({prompt:'x',options:{executableArgs:['--dangerously-skip-permissions']}}));
  assert.throws(()=>createLocalTool('x','x',{type:'object',patternProperties:{}},async()=>({content:[]})));
  assert.throws(()=>createLocalTool('x','x',{type:'object'},async()=>({content:[]}),{name:'fake',inputSchema:{type:'string'}}));
});
