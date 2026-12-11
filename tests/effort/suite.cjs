const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function runSuite({win,root,reports,phase,bridge,events,event}){
 const wc=win.webContents,engine=bridge.productEngine,store=bridge.productStore,results=[]
 const evaluate=async(fn,...args)=>{const r=await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`,true);if(!r.ok)throw new Error(r.error);return r.value}
 async function until(fn,label,timeout=30000){const end=Date.now()+timeout;while(Date.now()<end){const r=await fn();if(r)return r;await sleep(35)}throw new Error('Timeout: '+label)}
 async function test(name,fn){const at=Date.now();try{await fn();results.push({name,status:'pass',durationMs:Date.now()-at});console.log('PASS '+name)}catch(e){results.push({name,status:'fail',durationMs:Date.now()-at,error:e.stack||String(e)});console.error('FAIL '+name+'\n'+e.stack)}}
 const requests=()=>{try{return fs.readFileSync(path.join(reports,'requests.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(r=>r.path.startsWith('/v1/messages')&&!r.path.includes('count_tokens'))}catch{return []}}
 const lastUser=r=>JSON.stringify((r.body.messages||[]).filter(m=>m.role==='user').at(-1)?.content||'')
 const requestFor=marker=>requests().filter(r=>lastUser(r).includes(marker))
 const message=marker=>'EFFORT_TEST '+marker
 async function done(id,at){return until(()=>events.find(e=>e.at>=at&&e.channel==='task:event'&&e.payload?.taskId===id&&e.payload?.msg?.type==='result'),'official CLI result '+id)}
 async function create(cwd,effort,model='opus',marker=randomUUID()){
  fs.mkdirSync(cwd,{recursive:true});store.trustPath(cwd);const at=Date.now(),id=randomUUID()
  const p={id,cwd,text:message(marker),images:[],files:[],permissionMode:'default',model,setup:{dir:'shared',memory:'off'}};if(effort!==undefined)p.effort=effort
  const r=await evaluate(p=>window.api.tasks.create(p),p);return {id,r,at,marker}
 }
 async function send(id,marker=randomUUID()){
  const at=Date.now(),r=await evaluate((id,text)=>window.api.tasks.send(id,text,[],[]),id,message(marker));return {r,at,marker}
 }
 async function assertTurn(c,effort){assert.equal(c.r.ok,true,c.r.error);const result=await done(c.id,c.at);assert.equal(result.payload.msg.is_error,false,'Expected successful real CLI result');const rows=requestFor(c.marker);assert.ok(rows.length,'No actual model request for '+c.marker);assert.ok(rows.every(r=>r.body.output_config?.effort===effort),JSON.stringify(rows.map(r=>({model:r.body.model,output_config:r.body.output_config}))));return rows}
 async function assertSend(id,c,effort){return assertTurn({...c,id},effort)}
 const set=(id,value)=>evaluate((id,value)=>window.api.tasks.setEffort(id,value),id,value)
 const project=path.join(root,'project');fs.mkdirSync(project,{recursive:true})
 let a,b
 if(phase==='restart'){
  const saved=JSON.parse(fs.readFileSync(path.join(reports,'restart-expected.json')))
  await test('independent Electron restart restores persisted explicit effort and resumes actual session',async()=>{assert.equal(store.getTaskMeta(saved.a).effort,saved.aEffort);const c=await send(saved.a);await assertSend(saved.a,c,saved.aEffort)})
  await test('restart default task still inherits local settings and not another task override',async()=>{assert.equal(store.getTaskMeta(saved.b).effort||'','');const c=await send(saved.b);await assertSend(saved.b,c,'low')})
  return summary()
 }
 if(phase==='environment'){
  let envTask
  await test('default preserves CLAUDE_CODE_EFFORT_LEVEL override in actual request',async()=>{envTask=await create(project,'');await assertTurn(envTask,'low')})
  await test('explicit conflicting environment is rejected before any model request',async()=>{const marker='ENV_CONFLICT_'+randomUUID(),before=requests().length,c=await create(project,'high','opus',marker);assert.equal(c.r.ok,false,'Must not silently send low for explicit high');assert.ok(c.r.error,'Must explain nonapplication');await sleep(300);assert.equal(requestFor(marker).length,0,'Conflict model prompt was pushed');assert.equal(requests().length,before,'Conflict caused a model call')})
  await test('existing task conflicting explicit send fails visibly then reset inherits environment without stale value',async()=>{assert.ok(envTask?.r.ok);assert.equal((await set(envTask.id,'high')).ok,true);const c=await send(envTask.id);assert.equal(c.r.ok,false,'Conflict must fail send');assert.ok(c.r.error);assert.equal(requestFor(c.marker).length,0);assert.equal(store.getTaskMeta(envTask.id).effort,'high');assert.equal((await set(envTask.id,'')).ok,true);await assertSend(envTask.id,await send(envTask.id),'low');assert.equal(store.getTaskMeta(envTask.id).effort||'','')})
  return summary()
 }
 await test('model capability discovery preserves reported fields without requesting a model response',async()=>{const before=requests().length;const list=await evaluate(cwd=>window.api.models.list(cwd,true),project);assert.equal(list.source,'cli',list.error);fs.writeFileSync(path.join(reports,'product-models.json'),JSON.stringify(list,null,2)+'\n');const m=list.models.find(m=>m.value==='opus');assert.equal(m.supportsEffort,true);assert.deepEqual(m.supportedEffortLevels,['low','medium','high','xhigh','max']);assert.equal(m.resolved,'claude-opus-5-5');await sleep(200);assert.equal(requests().length,before)})
 await test('legacy absent task effort and default options do not override local user setting',async()=>{a=await create(project,undefined);await assertTurn(a,'low');const opt=engine.__qaOptions(a.id);assert.ok(!Object.hasOwn(opt,'effort'),'Default injected SDK effort');assert.equal(store.getTaskMeta(a.id).effort||'','')})
 if(!a?.r.ok)return {failed:1,tests:results,blocked:'Cannot create real base session'}
 await test('every explicitly supported level arrives as output_config.effort; changing selection does not request model',async()=>{
  for(const value of ['low','medium','high','xhigh','max']){
   const before=requests().length,r=await set(a.id,value);assert.equal(r.ok,true,r.error);assert.equal(store.getTaskMeta(a.id).effort,value);await sleep(200);assert.equal(requests().length,before,'Selection alone called model')
   await assertSend(a.id,await send(a.id),value)
  }
 })
 await test('same existing session reset follows local low instead of stale max/model high',async()=>{const before=requests().length,r=await set(a.id,'');assert.equal(r.ok,true,r.error);await sleep(100);assert.equal(requests().length,before);await assertSend(a.id,await send(a.id),'low');assert.equal(store.getTaskMeta(a.id).effort||'','');assert.ok(!Object.hasOwn(engine.__qaOptions(a.id),'effort'))})
 await test('task A override is isolated from task B and B default',async()=>{assert.equal((await set(a.id,'high')).ok,true);await assertSend(a.id,await send(a.id),'high');b=await create(project,'');await assertTurn(b,'low');await assertSend(a.id,await send(a.id),'high');assert.equal(store.getTaskMeta(b.id).effort||'','')})
 await test('project-local default wins over user default and survives explicit override/reset without affecting other tasks',async()=>{const cwd=path.join(root,'project-local');fs.mkdirSync(path.join(cwd,'.claude'),{recursive:true});const file=path.join(cwd,'.claude/settings.local.json'),fixture=JSON.stringify({modelSettings:{'claude-opus-5-5':{effortLevel:'medium'}}})+'\n';fs.writeFileSync(file,fixture);const c=await create(cwd,'');await assertTurn(c,'medium');assert.equal((await set(c.id,'max')).ok,true);await assertSend(c.id,await send(c.id),'max');assert.equal((await set(c.id,'')).ok,true);await assertSend(c.id,await send(c.id),'medium');await assertSend(b.id,await send(b.id),'low');assert.equal(fs.readFileSync(file,'utf8'),fixture,'Project-local configuration must not be rewritten')})
 await test('busy selection only saves next-message config, preserves current request, and refuses premature send',async()=>{
  const c=await send(a.id,'EFFORT_CASE_SLOW_'+randomUUID());assert.equal(c.r.ok,true,c.r.error);await until(()=>requestFor(c.marker).length,'slow actual model request');const before=requests().length,r=await set(a.id,'medium');assert.equal(r.ok,true,r.error);assert.equal(store.getTaskMeta(a.id).effort,'medium');assert.equal(engine.__qaRuntime(a.id).effort,'high','Running process must remain at previous effort');const early=await send(a.id);assert.equal(early.r.ok,false,'Sending changed config while old input is active must refuse');assert.ok(early.r.error);assert.equal(requestFor(early.marker).length,0);await done(a.id,c.at);assert.equal(requestFor(c.marker)[0].body.output_config.effort,'high');assert.equal(requests().length,before);await assertSend(a.id,await send(a.id),'medium');assert.equal((await set(a.id,'high')).ok,true);await assertSend(a.id,await send(a.id),'high')
 })
 await test('invalid/unsupported selections fail atomically and never call model',async()=>{
  const before=requests().length,old=store.getTaskMeta(a.id).effort;for(const v of ['ultra',{},null,42]){const r=await set(a.id,v);assert.equal(r.ok,false,'Invalid IPC input accepted '+JSON.stringify(v));assert.ok(r.error);assert.equal(store.getTaskMeta(a.id).effort,old)}
  const legacy=await create(project,'','claude-opus-4-6');await assertTurn(legacy,'low');const n=requests().length,r=await set(legacy.id,'xhigh');assert.equal(r.ok,false,'Opus4.6 xhigh must not silently downgrade');assert.equal(store.getTaskMeta(legacy.id).effort||'','');assert.equal(requests().length,n);assert.ok(n>before)
 })
 await test('unsupported/unknown model explicit effort refuses before message; default still works',async()=>{
  for(const model of ['claude-haiku-4-5','custom-qa-unknown']){const marker=randomUUID(),c=await create(project,'high',model,marker);assert.equal(c.r.ok,false,'Unknown capability accepted '+model);assert.equal(requestFor(marker).length,0)}
  const c=await create(project,'','claude-haiku-4-5');await assertTurn(c,undefined)
 })
 await test('model change cannot retain previous explicit effort when target does not report capability',async()=>{
  assert.equal((await set(a.id,'high')).ok,true);const r=await evaluate(id=>window.api.tasks.setModel(id,'claude-haiku-4-5'),a.id);assert.ok(r===undefined||r.ok!==false,JSON.stringify(r));assert.equal(store.getTaskMeta(a.id).effort||'','');await assertSend(a.id,await send(a.id),undefined)
  await evaluate(id=>window.api.tasks.setModel(id,'opus'),a.id);assert.equal((await set(a.id,'high')).ok,true);await assertSend(a.id,await send(a.id),'high')
 })
 await test('intentional model HTTP failure is visible and does not silently replace selected effort',async()=>{
  const c=await send(a.id,'EFFORT_CASE_FAIL_'+randomUUID());assert.equal(c.r.ok,true,c.r.error);const e=await done(a.id,c.at);assert.equal(e.payload.msg.is_error,true,'Failure must be emitted to real renderer');assert.equal(requestFor(c.marker)[0].body.output_config.effort,'high');assert.equal(store.getTaskMeta(a.id).effort,'high');await assertSend(a.id,await send(a.id),'high')
 })
 await test('store flush preserves task-level explicit/default values for independent process restart',async()=>{
  assert.equal((await set(a.id,'medium')).ok,true);assert.equal((await set(b.id,'')).ok,true);store.flushStore();fs.writeFileSync(path.join(reports,'restart-expected.json'),JSON.stringify({a:a.id,aEffort:'medium',b:b.id},null,2)+'\n')
 })
 return summary()
 function summary(){return {electron:process.versions.electron,chromium:process.versions.chrome,phase,failed:results.filter(r=>r.status==='fail').length,passed:results.filter(r=>r.status==='pass').length,tests:results,scope:'Original Electron main/preload/renderer IPC -> locked SDK -> locally installed official CLI -> loopback captured HTTP request; no guarantee of real provider enforcement'}}
}
module.exports={runSuite}
