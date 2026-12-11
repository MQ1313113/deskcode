import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync} from 'node:fs'
import {join,resolve,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {startFake} from './fake-model.mjs'
const here=dirname(fileURLToPath(import.meta.url)),repo=resolve(here,'../..')
if(!process.env.EFFORT_PROBE_CHILD){
  mkdirSync('/tmp/dc0311/qa',{recursive:true})
  const root=mkdtempSync('/tmp/dc0311/qa/probe-');mkdirSync(join(root,'home/.claude'),{recursive:true});mkdirSync(join(root,'project'))
  const fake=await startFake(join(root,'requests.jsonl'));const env={...process.env}
  for(const k of Object.keys(env))if(/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_|^NODE_OPTIONS$|^ELECTRON_|PROXY/i.test(k))delete env[k]
  Object.assign(env,{HOME:join(root,'home'),CLAUDE_CONFIG_DIR:join(root,'home/.claude'),XDG_CONFIG_HOME:join(root,'home/.config'),PATH:'/usr/bin:/bin',ANTHROPIC_BASE_URL:fake.url,ANTHROPIC_API_KEY:'sk-ant-local-qa-not-real',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',NO_PROXY:'127.0.0.1,localhost',EFFORT_PROBE_CHILD:root})
  writeFileSync(join(root,'home/.claude/settings.json'),JSON.stringify({effortLevel:'low'}))
  console.log('SDK probe root '+root)
  const child=spawn(process.execPath,[fileURLToPath(import.meta.url)],{cwd:root,env,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b;process.stdout.write(b)});child.stderr.on('data',b=>{output+=b;process.stderr.write(b)})
  const timer=setTimeout(()=>child.kill('SIGKILL'),120000);const code=await new Promise(r=>child.on('close',r));clearTimeout(timer);writeFileSync(join(root,'probe.log'),output);await fake.close();writeFileSync('/tmp/dc0311/qa/probe-latest',root+'\n');process.exit(code??1)
}
const root=process.env.EFFORT_PROBE_CHILD,cli=join(repo,'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude')
const sdk=await import('@anthropic-ai/claude-agent-sdk')
const version=spawnSync(cli,['--version'],{encoding:'utf8'}).stdout.trim();const hash=createHash('sha256').update(readFileSync(cli)).digest('hex')
assert.equal(JSON.parse(readFileSync(join(repo,'node_modules/@anthropic-ai/claude-agent-sdk/package.json'))).version,'0.3.332');assert.equal(hash,'a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026')
const results=[],messages=[]
function input(){let next,queue=[],closed=false;return {push(x){if(next){const r=next;next=null;r({value:x,done:false})}else queue.push(x)},close(){closed=true;next?.({done:true})},[Symbol.asyncIterator](){return {next(){if(queue.length)return Promise.resolve({value:queue.shift(),done:false});if(closed)return Promise.resolve({done:true});return new Promise(r=>next=r)}}}}}
const readRequests=()=>{try{return readFileSync(join(root,'requests.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(x=>x.path.startsWith('/v1/messages')&&!x.path.includes('count_tokens'))}catch{return []}}
const summary=()=>readRequests().map(x=>({model:x.body.model,effort:x.body.output_config?.effort,output_config:x.body.output_config,thinking:x.body.thinking,keys:Object.keys(x.body)}))
async function run(label,model,effort,envExtra={},settings){
 const queue=input(),env={...process.env,...envExtra};const options={cwd:join(root,'project'),env,pathToClaudeCodeExecutable:cli,model,settingSources:['user','project','local'],tools:[],mcpServers:{},strictMcpConfig:true,persistSession:true,stderr:s=>writeFileSync(join(root,'cli-stderr.log'),s,{flag:'a'}),...(effort?{effort}:{}),...(settings?{settings}:{})}
 const q=sdk.query({prompt:queue,options});let resultCount=0,sessionId
 const loop=(async()=>{for await(const m of q){messages.push({label,...m});if(m.session_id)sessionId=m.session_id;if(m.type==='result')resultCount++}})().catch(e=>messages.push({label,error:e.stack}))
 const models=await q.supportedModels();if(!results.length)writeFileSync(join(root,'supported-models.json'),JSON.stringify(models,null,2)+'\n')
 async function turn(marker){const n=resultCount,before=readRequests().length;const applied=(await q.getSettings()).applied;queue.push({type:'user',session_id:'',message:{role:'user',content:[{type:'text',text:'EFFORT_CASE '+marker}]},parent_tool_use_id:null});const end=Date.now()+20000;while(resultCount===n&&Date.now()<end)await new Promise(r=>setTimeout(r,30));assert.ok(resultCount>n,'CLI result timeout '+label);const reqs=summary().slice(before);assert.ok(reqs.length);assert.ok(reqs.every(r=>(r.effort??null)===(applied.effort??null)),'applied/wire disagreement '+marker);results.push({label:marker,model,sessionId,applied,requests:reqs});console.log(marker+': '+JSON.stringify({applied,requests:reqs}));return reqs}
 try{
  await turn(label)
  if(label==='local-low-default'){
   const before=readRequests().length;await q.applyFlagSettings({effortLevel:'high'});await new Promise(r=>setTimeout(r,150));assert.equal(readRequests().length,before,'selection must not request model');await turn('same-session-high')
   await q.applyFlagSettings({effortLevel:null});await turn('same-session-null-reset')
  }
 }finally{q.close();queue.close();await loop}
 return models
}
try{
 const models=await run('local-low-default','claude-opus-4-6')
 for(const model of models.filter(m=>m.supportsEffort))console.log('CAPABILITY '+JSON.stringify(model))
 for(const effort of ['low','medium','high','xhigh','max'])await run('opus46-'+effort,'claude-opus-4-6',effort)
 await run('env-low-overrides-high','claude-opus-4-6','high',{CLAUDE_CODE_EFFORT_LEVEL:'low'})
 await run('env-unset-omits-high','claude-opus-4-6','high',{CLAUDE_CODE_EFFORT_LEVEL:'unset'})
 await run('haiku-max','claude-haiku-4-5','max')
 await run('current-local-low-default','opus')
 writeFileSync(join(root,'home/.claude/settings.json'),JSON.stringify({effortLevel:'low',modelSettings:{'claude-opus-5-5':{effortLevel:'low'}}}))
 await run('current-model-local-low-default','opus')
 for(const effort of ['low','medium','high','xhigh','max'])await run('opus-current-'+effort,'opus',effort)
 const expected={'local-low-default':'low','same-session-high':'high','same-session-null-reset':'high','opus46-low':'low','opus46-medium':'medium','opus46-high':'high','opus46-xhigh':'high','opus46-max':'max','env-low-overrides-high':'low','env-unset-omits-high':undefined,'haiku-max':undefined,'current-local-low-default':'medium','current-model-local-low-default':'low',...Object.fromEntries(['low','medium','high','xhigh','max'].map(v=>['opus-current-'+v,v]))}
 for(const row of results)if(Object.hasOwn(expected,row.label))assert.ok(row.requests.every(r=>r.effort===expected[row.label]),'Unexpected wire effort '+row.label)
 writeFileSync(join(root,'summary.json'),JSON.stringify({version,hash,results},null,2)+'\n')
}finally{writeFileSync(join(root,'messages.json'),JSON.stringify(messages,null,2)+'\n');writeFileSync(join(root,'partial-summary.json'),JSON.stringify({version,hash,results},null,2)+'\n')}
