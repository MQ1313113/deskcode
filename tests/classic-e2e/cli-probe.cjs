'use strict';
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),net=require('node:net');
const {startGateway,REPLY1,REPLY2}=require('./gateway.cjs');
const run=process.env.RUN,logs=path.join(run,'logs'),sleep=ms=>new Promise(r=>setTimeout(r,ms));
let gateway,phase='isolation',child;
const save=(name,value)=>fs.writeFileSync(path.join(run,name+'.json'),JSON.stringify(value,null,2)+'\n');
const event=(kind,fields={})=>{console.log(kind,JSON.stringify(fields));fs.appendFileSync(path.join(logs,'probe.jsonl'),JSON.stringify({at:Date.now(),kind,...fields})+'\n')};
async function isolation(){assert.deepEqual(fs.readdirSync('/home'),[]);assert.deepEqual(fs.readdirSync('/root'),[]);const route=fs.readFileSync('/proc/net/route','utf8');assert.equal(route.trim().split('\n').length,1);const external=await new Promise(r=>{const s=net.connect(443,'1.1.1.1');s.once('error',e=>r(e.code));s.once('connect',()=>{s.destroy();r('CONNECTED')});s.setTimeout(1000,()=>{s.destroy();r('TIMEOUT')})});assert.equal(external,'ENETUNREACH');save('isolation',{home:process.env.HOME,emptyRealHome:true,emptyRoot:true,route,external,realCredentials:false,realAuthentication:false})}
function session(label){
 const rows=[],requests=[];let pending='',stderr='';
 const args=['--print','--verbose','--input-format','stream-json','--output-format','stream-json','--include-partial-messages','--permission-prompt-tool','stdio','--permission-mode','manual','--setting-sources','user','--strict-mcp-config','--settings','{"disableAllHooks":true}','--no-session-persistence'];
 const proc=cp.spawn(path.join(run,'bin','claude'),args,{cwd:path.join(run,'work'),env:{...process.env,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+gateway.port,ANTHROPIC_AUTH_TOKEN:'auto-preview-synthetic-loopback-only'},stdio:['pipe','pipe','pipe']});child=proc;
 proc.stdout.on('data',b=>{fs.appendFileSync(path.join(logs,label+'.stdout.jsonl'),b);pending+=b;let i;while((i=pending.indexOf('\n'))>=0){const line=pending.slice(0,i);pending=pending.slice(i+1);if(!line.trim())continue;try{const row=JSON.parse(line);rows.push(row);if(row.type==='control_request'){requests.push(row);event('control_request',{label,...row})}}catch{event('invalid-json',{label,line})}}});
 proc.stderr.on('data',b=>{stderr+=b;fs.appendFileSync(path.join(logs,label+'.stderr.txt'),b)});proc.on('exit',(code,signal)=>event('cli-exit',{label,code,signal}));
 const send=o=>{fs.appendFileSync(path.join(logs,label+'.stdin.jsonl'),JSON.stringify(o)+'\n');proc.stdin.write(JSON.stringify(o)+'\n')};
 const user=text=>send({type:'user',message:{role:'user',content:[{type:'text',text}]},parent_tool_use_id:null,session_id:''});
 const until=async(fn,what,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){const v=fn();if(v)return v;if(proc.exitCode!==null)throw new Error(`${label} exited ${proc.exitCode}: ${stderr.slice(-2000)}`);await sleep(40)}throw new Error(`timeout ${label}: ${what}; stderr=${stderr.slice(-1000)}`)};
 const resultCount=()=>rows.filter(r=>r.type==='result').length;
 const text=()=>rows.filter(r=>r.type==='assistant').flatMap(r=>(r.message?.content||[]).filter(b=>b.type==='text').map(b=>b.text)).join('\n');
 const stop=async()=>{proc.stdin.end();await Promise.race([new Promise(r=>proc.once('exit',r)),sleep(2000)]);if(proc.exitCode===null)proc.kill('SIGTERM')};
 return {rows,requests,send,user,until,resultCount,text,stop};
}
async function nativeInitialization(){
 const args=['--print','--verbose','--input-format','stream-json','--output-format','stream-json','--permission-prompt-tool','stdio','--permission-mode','default','--strict-mcp-config','--no-session-persistence'];
 const proc=cp.spawn(path.join(run,'bin','claude'),args,{cwd:path.join(run,'work'),env:process.env,stdio:['pipe','pipe','pipe']});child=proc;let pending='',response;
 proc.stdout.on('data',b=>{fs.appendFileSync(path.join(logs,'native-initialize.stdout.jsonl'),b);pending+=b;let i;while((i=pending.indexOf('\n'))>=0){const line=pending.slice(0,i);pending=pending.slice(i+1);try{const row=JSON.parse(line);if(row.type==='control_response'&&row.response?.request_id==='classic-native-init')response=row.response}catch{}}});
 proc.stderr.on('data',b=>fs.appendFileSync(path.join(logs,'native-initialize.stderr.txt'),b));
 proc.stdin.write(JSON.stringify({type:'control_request',request_id:'classic-native-init',request:{subtype:'initialize',sdkMcpServers:[],hooks:{PreToolUse:[{matcher:'Write|Edit',hookCallbackIds:['classic-test-hook'],timeout:30,onFailure:'block'}]}}})+'\n');
 const end=Date.now()+12000;while(!response&&Date.now()<end&&proc.exitCode===null)await sleep(40);
 proc.kill('SIGTERM');assert.ok(response,'官方 CLI 必须返回 initialize 控制响应');assert.equal(response.subtype,'success');const r=response.response||{};
 save('native-initialize',{hook_on_failure_supported:r.hook_on_failure_supported,hooks_applied:r.hooks_applied,modelCount:r.models?.length,commandCount:r.commands?.length,keys:Object.keys(r).filter(k=>k!=='account'),noUserMessageSent:true});
 event('native-initialize',{hook_on_failure_supported:r.hook_on_failure_supported,hooks_applied:r.hooks_applied,modelCount:r.models?.length,commandCount:r.commands?.length});
}
(async()=>{
 await isolation();phase='version';const version=cp.execFileSync(path.join(run,'bin','claude'),['--version'],{encoding:'utf8'}).trim();save('version',{version});event('version',{version});
 phase='native-auth-status';const auth=cp.spawnSync(path.join(run,'bin','claude'),['auth','status'],{encoding:'utf8',timeout:15000});let raw;try{raw=JSON.parse(auth.stdout)}catch{raw={parseable:false}}save('native-auth-status',{code:auth.status,loggedIn:raw.loggedIn,authMethod:raw.authMethod,apiProvider:raw.apiProvider,realCredentials:false,realAuthentication:false});assert.notEqual(raw.loggedIn,true,'空 HOME 不应发现真实账号');
 phase='native-initialize';await nativeInitialization();
 gateway=await startGateway(run);save('gateway',{bind:'127.0.0.1',port:gateway.port,fixedResponses:true});
 phase='first-and-followup';let s=session('dialogue');s.user('FIRST 请回复完整固定内容');await s.until(()=>s.resultCount()>=1,'first result');assert.ok(s.text().includes(REPLY1),'complete first reply');const firstSession=s.rows.find(r=>r.type==='system'&&r.subtype==='init')?.session_id;s.user('FOLLOWUP 同任务跟进');await s.until(()=>s.resultCount()>=2,'followup result');assert.ok(s.text().includes(REPLY2),'complete followup reply');assert.equal(new Set(s.rows.filter(r=>r.session_id).map(r=>r.session_id)).size,1,'same CLI session');save('dialogue',{passed:true,sessionId:firstSession,completeFirst:true,completeFollowup:true,partialEvents:s.rows.filter(r=>r.type==='stream_event').length,resultCount:s.resultCount()});await s.stop();
 for(const allow of [false,true]){
  const label=allow?'allow':'deny';phase='tool-'+label;s=session(label);s.user('REQUEST_'+label.toUpperCase()+' 请执行隔离工具');
  const req=await s.until(()=>s.requests.find(r=>r.request?.subtype==='can_use_tool'),'real can_use_tool');
  assert.equal(req.request.tool_name,'Bash');const marker=path.join(run,'work',label+'-marker');assert.equal(fs.existsSync(marker),false,'no execution before decision');await sleep(400);assert.equal(fs.existsSync(marker),false,'still no execution while waiting');
  const response=allow?{behavior:'allow',updatedInput:req.request.input}:{behavior:'deny',message:'Denied by isolated QA user'};
  s.send({type:'control_response',response:{subtype:'success',request_id:req.request_id,response}});
  await s.until(()=>s.resultCount()>=1,'tool result');assert.equal(fs.existsSync(marker),allow,'tool executes iff allowed');if(allow)assert.equal(fs.readFileSync(marker,'utf8'),'AUTO_PREVIEW_EXECUTED_ALLOW');
  assert.ok(s.text().includes('END_TOOL_REPLY'),'complete final tool reply');
  save('tool-'+label,{passed:true,requestId:req.request_id,tool:req.request.tool_name,decision:label,markerExists:fs.existsSync(marker),noExecutionBeforeDecision:true,realControlRequest:true});await s.stop();
 }
 phase='complete';save('summary',{passed:true,phase,version,officialCli:true,completeFirstAndFollowup:true,realCanUseToolAllowDeny:true,realFileEffectOnlyAfterAllow:true,scope:'official CLI + stream-json + loopback fixed gateway; not UI and no real authentication',gatewayRequests:gateway.records.length});event('PASS',{phase});await gateway.close();
})().catch(async e=>{save('summary',{passed:false,phase,error:e.stack});event('FAIL',{phase,error:e.stack});child?.kill('SIGTERM');await gateway?.close();process.exitCode=1});
setTimeout(()=>{save('timeout',{phase});child?.kill('SIGKILL');process.exit(2)},95000).unref();
