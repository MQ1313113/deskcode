'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const project = path.resolve(__dirname,'../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(),'deskcode-adapter-unit.'))
execFileSync(process.execPath,[path.join(project,'node_modules/typescript/bin/tsc'),'--ignoreConfig','--target','ES2022','--module','Node16','--moduleResolution','Node16','--skipLibCheck','--strict','--types','node','--outDir',root,'src/main/claudeAdapter.ts'],{cwd:project,stdio:'pipe'})
const { ClaudeAdapter } = require(path.join(root,'claudeAdapter.js'))
const delay = ms => new Promise(r=>setTimeout(r,ms))
async function until(predicate, timeout=5000) { const begin=Date.now();while(!predicate()){if(Date.now()-begin>timeout)throw Error('timeout waiting for adapter');await delay(10)} }
function setup(mode, extra={}) {
 const log=path.join(root,mode+'_'+Math.random()+'.jsonl')
 const state={text:[],permissions:[],permissionEnds:[],login:[],notices:[],turns:0,exits:[],log}
 const adapter=new ClaudeAdapter({program:{executable:process.execPath,args:[path.join(__dirname,'adapter-fixture.cjs')]},cwd:root,env:{PATH:process.env.PATH,ADAPTER_SCENARIO:mode,ADAPTER_LOG:log,TEST_API_KEY:'unit-synthetic-long-secret',...extra},onText:x=>state.text.push(x),onPermission:x=>state.permissions.push(x),onPermissionEnd:x=>state.permissionEnds.push(x),onLogin:x=>state.login.push(x),onNotice:x=>state.notices.push(x),onTurnEnd:()=>state.turns++,onExit:x=>state.exits.push(x)})
 state.adapter=adapter;state.read=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x)):[]
 return state
}
async function finish(s) {s.adapter.stop();await until(()=>s.exits.length);assert.equal(s.exits.length,1)}

test('multi-turn persistent transport; assistant/result and UUID/message dedup; no thinking or tool output',async()=>{
 const s=setup('text');try {
 s.adapter.send('first');assert.throws(()=>s.adapter.send('concurrent'),/当前轮次/);await until(()=>s.turns===1)
 s.adapter.send('second');await until(()=>s.turns===2)
 assert.equal(s.text.join(''),'visible_1visible_2');assert.equal(s.permissions.length,0);assert.equal(s.login.length,0)
 const args=s.read()[0].args
 assert(args.includes('--permission-prompt-tool'));assert(args.includes('stdio'));assert(args.includes('--strict-mcp-config'));assert(args.includes('--setting-sources'));assert(args.includes('{"disableAllHooks":true}'))
 assert(!args.some(x=>/skip-permission|acceptEdits|bypassPermissions|^auto$/.test(x)))
 } finally {await finish(s)}
})
test('progressive assistant snapshots append only unseen suffix',async()=>{const s=setup('snapshot');try{s.adapter.send('test');await until(()=>s.turns);assert.equal(s.text.join(''),'Hi there')}finally{await finish(s)}})
test('result-only response is a fallback',async()=>{const s=setup('fallback');try{s.adapter.send('test');await until(()=>s.turns);assert.equal(s.text.join(''),'fallback only')}finally{await finish(s)}})
for(const allow of [true,false])test('can_use_tool '+(allow?'allow':'deny')+' uses real fields and immutable original input',async()=>{
 const s=setup('permission');try {
 s.adapter.send('test');await until(()=>s.permissions.length)
 assert.equal(s.permissions.length,1);const p=s.permissions[0];assert.equal(p.tool,'Bash');assert(p.detail.includes('printf safe'))
 s.adapter.decide('permission_1',true);s.adapter.decide(p.id,allow);s.adapter.decide(p.id,!allow);await until(()=>s.turns)
 const responses=s.read().filter(x=>x.type==='control_response');assert.equal(responses.length,1)
 assert.equal(responses[0].response.request_id,'permission_1');assert.equal(responses[0].response.subtype,'success')
 const r=responses[0].response.response;assert.equal(r.behavior,allow?'allow':'deny');assert(!('updatedPermissions' in r))
 if(allow)assert.deepEqual(r.updatedInput,{command:'printf safe',description:'A complete test command'});else assert(!('updatedInput'in r))
 assert.deepEqual(s.permissionEnds,[p.id])
 } finally {await finish(s)}
})
test('same raw request id is isolated between task instances',async()=>{
 const a=setup('permission'),b=setup('permission');try{a.adapter.send('a');b.adapter.send('b');await until(()=>a.permissions.length&&b.permissions.length);assert.notEqual(a.permissions[0].id,b.permissions[0].id);b.adapter.decide(a.permissions[0].id,true);await delay(30);assert.equal(b.read().filter(x=>x.type==='control_response').length,0);a.adapter.decide(a.permissions[0].id,false);b.adapter.decide(b.permissions[0].id,false);await until(()=>a.turns&&b.turns)}finally{await finish(a);await finish(b)}
})
test('canceled permission is removed and a stale decision cannot authorize',async()=>{
 const s=setup('cancel');try{s.adapter.send('test');await until(()=>s.permissionEnds.length);s.adapter.decide(s.permissions[0].id,true);await until(()=>s.turns);assert.equal(s.read().filter(x=>x.type==='control_response').length,0)}finally{await finish(s)}
})
for(const mode of ['huge-permission','secret-permission','interactive'])test(mode+' is denied without a misleading approval card',async()=>{const s=setup(mode);try{s.adapter.send('test');await until(()=>s.turns);assert.equal(s.permissions.length,0);assert(s.notices.length);const r=s.read().find(x=>x.type==='control_response');assert.equal(r.response.response.behavior,'deny')}finally{await finish(s)}})
test('never emit reasoning, signatures, raw credentials, stderr or tool input',async()=>{
 for(const mode of ['thinking','secrets']){const s=setup(mode);try{s.adapter.send('test');await until(()=>s.turns);const output=JSON.stringify({text:s.text,notices:s.notices,login:s.login});assert(!/DO_NOT_LEAK|unit-synthetic-long-secret|abcdefsecret|sk-ant-api03-synthetic-value|another-secret/.test(output));if(mode==='secrets')assert(output.includes('已隐藏凭据'))}finally{await finish(s)}}
})
test('ordinary assistant/stderr prose is not converted into login or permission state',async()=>{const s=setup('fake-auth');try{s.adapter.send('test');await until(()=>s.turns);assert.equal(s.login.length,0);assert.equal(s.permissions.length,0);assert.equal(s.text.join(''),'Please login is just ordinary assistant text.');assert(!s.text.join('').includes('raw-secret'))}finally{await finish(s)}})
test('no_credential is the only login classification; upstream 401/auth failure is a notice',async()=>{
 for(const mode of ['noauth','authfail','failure']){const s=setup(mode);try{s.adapter.send('test');await until(()=>s.turns);assert.equal(s.login.length,mode==='noauth'?1:0);assert.equal(s.text.join(''),'');assert.equal(s.permissions.length,0);if(mode!=='noauth')assert(s.notices.length)}finally{await finish(s)}}
})
for(const mode of ['unknown','invalid-message','unexpected-permission','malformed','oversize'])test(mode+' fails closed and finishes turn/permissions exactly once',async()=>{
 const s=setup(mode);s.adapter.send('test');await until(()=>s.exits.length);assert.equal(s.exits[0],1);assert.equal(s.turns,1);assert.equal(s.permissions.length,0);assert.equal(s.login.length,0);assert(s.notices.length);s.adapter.stop();assert.equal(s.exits.length,1)
 if(mode==='unknown'){const r=s.read().find(x=>x.type==='control_response');assert.equal(r.response.subtype,'error')}
})
test('CLI failure exit ends an outstanding turn',async()=>{const s=setup('exit');s.adapter.send('test');await until(()=>s.exits.length);assert.deepEqual(s.exits,[7]);assert.equal(s.turns,1);assert(s.notices.length)})
test('spawn error is fixed notice, never raw path/env credentials; no double exit',async()=>{
 const s={exits:[],turns:0,notice:[]};const a=new ClaudeAdapter({program:{executable:'/definitely/missing/credential-path',args:[]},cwd:root,env:{},onText:()=>assert.fail(),onPermission:()=>assert.fail(),onPermissionEnd:()=>{},onLogin:()=>assert.fail(),onNotice:x=>s.notice.push(x),onTurnEnd:()=>s.turns++,onExit:x=>s.exits.push(x)});a.send('test');await until(()=>s.exits.length);await delay(20);assert.deepEqual(s.exits,[1]);assert.equal(s.turns,1);assert(!JSON.stringify(s.notice).includes('credential-path'))
})
for(const mode of ['hang','stubborn'])test('stop '+mode+' denies pending requests, interrupts and terminates',async()=>{
 const s=setup(mode);s.adapter.send('test');await until(()=>s.permissions.length);const p=s.permissions[0];s.adapter.stop();s.adapter.decide(p.id,true);s.adapter.stop();await until(()=>s.exits.length);assert.equal(s.turns,1);assert.deepEqual(s.permissionEnds,[p.id]);const messages=s.read();assert.equal(messages.filter(x=>x.type==='control_response'&&x.response.response?.behavior==='deny').length,1);assert.equal(messages.filter(x=>x.type==='control_response'&&x.response.response?.behavior==='allow').length,0);assert(messages.some(x=>x.type==='control_request'&&x.request.subtype==='interrupt'));assert.throws(()=>s.adapter.send('after stop'),/已停止/)
})
test('visible output has a byte limit',async()=>{const s=setup('long-text');try{s.adapter.send('test');await until(()=>s.turns);assert(Buffer.byteLength(s.text.join(''))<=128*1024);assert(s.notices.some(x=>x.includes('显示上限')))}finally{await finish(s)}})
test('unsafe CLI arguments cannot override the protocol or auto-authorize',()=>{
 for(const args of [['--dangerously-skip-permissions'],['--permission-mode','auto'],['--allowedTools','Bash'],['--settings','{}'],['--mcp-config','project.json'],['--resume','existing'],['--'],['-pc'],['--bare'],['--foo'],['--model']])assert.throws(()=>new ClaudeAdapter({program:{executable:process.execPath,args},env:{},cwd:root}),/参数/)
})
test('empty/oversize/control-character input never reaches stdin',async()=>{const s=setup('text');try{for(const input of ['', ' ', 'x'.repeat(32769),'hello\u001b','x\t'])assert.throws(()=>s.adapter.send(input),/消息/);assert.equal(s.turns,0)}finally{await finish(s)}})

test('expired permission is denied and stale approval cannot revive it',async()=>{
 const original=global.setTimeout
 global.setTimeout=(fn,ms,...args)=>original(fn,ms===120000?30:ms,...args)
 const s=setup('hang')
 try{s.adapter.send('test');await until(()=>s.permissionEnds.length);s.adapter.decide(s.permissions[0].id,true);await delay(30);const r=s.read().filter(x=>x.type==='control_response');assert.equal(r.length,1);assert.equal(r[0].response.response.behavior,'deny');assert(s.notices.some(x=>x.includes('超时')))}finally{global.setTimeout=original;await finish(s)}
})
test('a credential split across visible messages cannot be completed in output',async()=>{
 const s=setup('split-secret');s.adapter.send('test');await until(()=>s.exits.length);assert.equal(s.exits[0],1);assert(!s.text.join('').includes('unit-synthetic-long-secret'));assert(s.notices.some(x=>x.includes('敏感凭据')))
})
test('owned descendants cannot survive CLI leader exit during stop',{skip:process.platform==='win32'},async()=>{
 const s=setup('child');s.adapter.send('test');await until(()=>s.permissions.length);const pid=s.read().find(x=>x.descendant).descendant;s.adapter.stop();await until(()=>s.exits.length);await until(()=>{try{const stat=fs.readFileSync('/proc/'+pid+'/stat','utf8');return stat.split(' ')[2]==='Z'}catch{return true}});assert.equal(s.turns,1)
})
