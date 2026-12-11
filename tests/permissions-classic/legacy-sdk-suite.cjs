const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function runSuite({win,root,reports,phase,bridge,events,event}){
 const store=bridge.productStore,engine=bridge.productEngine,results=[]
 const evaluate=async(fn,...args)=>{const r=await win.webContents.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`,true);if(!r.ok)throw new Error(r.error);return r.value}
 async function until(fn,label,timeout=45000){const end=Date.now()+timeout;while(Date.now()<end){const r=await fn();if(r)return r;await sleep(40)}throw new Error('Timeout '+label)}
 async function test(name,fn){const at=Date.now();try{await fn();results.push({name,status:'pass',durationMs:Date.now()-at});console.log('PASS '+name)}catch(e){results.push({name,status:'fail',error:e.stack||String(e)});console.error('FAIL '+name+'\n'+e.stack)}}
 const prompt=spec=>'QC_CASE '+JSON.stringify(spec)
 const done=(id,at)=>until(()=>events.find(e=>e.at>=at&&e.channel==='task:event'&&e.payload?.taskId===id&&e.payload?.msg?.type==='result'),'real CLI result '+id)
 const rows=()=>fs.readFileSync(path.join(reports,'requests.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
 const pending=id=>engine.pendingPermissions().filter(p=>p.taskId===id)
 const project=path.join(root,'project'),file=path.join(project,'fixture.txt'),savedFile=path.join(reports,'old-session.json')
 const edit=(old,next)=>({kind:'edit',file,old,next,nonce:randomUUID()})
 if(phase==='primary'){
  await test('v0.3.11 real bypass session reads and edits physical file, stores official CLI history',async()=>{
   fs.mkdirSync(project,{recursive:true});fs.writeFileSync(file,'alpha\n');store.trustPath(project)
   const id=randomUUID(),at=Date.now(),r=await evaluate(p=>window.api.tasks.create(p),{id,cwd:project,text:prompt(edit('alpha','legacy')),images:[],files:[],permissionMode:'bypassPermissions',model:'opus',effort:'high',setup:{dir:'shared',memory:'off'}})
   assert.equal(r.ok,true,r.error);assert.equal((await done(id,at)).payload.msg.is_error,false);assert.equal(fs.readFileSync(file,'utf8'),'legacy\n');assert.equal(pending(id).length,0)
   assert.equal(engine.__qaOptions(id).permissionMode,'bypassPermissions');await evaluate((id,title)=>window.api.tasks.rename(id,title),id,'旧版真实 bypass 文件会话')
   const history=await evaluate(id=>window.api.tasks.history(id),id);assert.ok(JSON.stringify(history).includes('alpha'));assert.ok(JSON.stringify(history).includes('Edit'))
   const meta=structuredClone(store.getTaskMeta(id));store.flushStore();fs.writeFileSync(savedFile,JSON.stringify({id,file,meta,history,pid:process.pid},null,2)+'\n')
   event('baseline-real-old-session',{id,pid:process.pid,meta,permissionMode:engine.__qaOptions(id).permissionMode})
  })
  return summary()
 }
 const saved=JSON.parse(fs.readFileSync(savedFile)),id=saved.id
 await test('independent Electron restart lists same real session and migrates only old permission fields',async()=>{
  assert.notEqual(process.pid,saved.pid);assert.equal(fs.readFileSync(file,'utf8'),phase==='restart'?'legacy\n':'approved\n')
  const injected=JSON.parse(fs.readFileSync(path.join(reports,phase+'-injected-tasks.json'))),settings=JSON.parse(fs.readFileSync(path.join(reports,phase+'-injected-settings.json')))
  const list=await evaluate(()=>window.api.tasks.list());fs.writeFileSync(path.join(reports,phase+'-list.json'),JSON.stringify(list,null,2)+'\n')
  assert.equal(store.getSettings().defaultPermissionMode,phase==='restart'?'bypassPermissions':'default')
  const actual=list.find(t=>t.id===id);assert.ok(actual,'real SDK listSessions missing old session');assert.equal(actual.permissionMode,'default');assert.equal(actual.title,'旧版真实 bypass 文件会话');assert.equal(actual.model,'opus');assert.equal(actual.effort,'high')
  for(const [key,before] of Object.entries(injected)){
   const expected=structuredClone(before);if(!['default','acceptEdits','plan','bypassPermissions'].includes(expected.permissionMode))expected.permissionMode='default'
   const actual=structuredClone(store.getTaskMeta(key));if(phase==='restart'&&key===id){assert.equal(actual.lostPerm?.reason,'restart');assert.deepEqual(actual.lostPerm.items,[{title:'旧版等待批准 Edit',detail:'尚未由用户批准'}]);delete actual.lostPerm}
   assert.deepEqual(actual,expected,'migration modified unrelated meta '+key);assert.equal(list.find(t=>t.id===key)?.permissionMode,expected.permissionMode)
  }
  for(const key of Object.keys(settings))if(key!=='defaultPermissionMode')assert.deepEqual(store.getSettings()[key],settings[key],'changed unrelated settings '+key)
  const currentHistory=await evaluate(id=>window.api.tasks.history(id),id);if(phase==='restart')assert.deepEqual(currentHistory,saved.history,'restart rewrote actual prior messages')
  const beforeNotifs=JSON.parse(fs.readFileSync(path.join(reports,phase+'-injected-notifications.json')))
  const now=store.allNotifications();for(const n of beforeNotifs){const item=now.find(x=>x.id===n.id);assert.ok(item);if(n.kind==='approval'&&!n.handled){assert.equal(item.handled,true);assert.match(item.closed,/取消/)}else assert.deepEqual(item,n)}
  store.flushStore();fs.writeFileSync(path.join(reports,phase+'-migrated-tasks.json'),JSON.stringify(store.allTaskMeta(),null,2)+'\n');fs.writeFileSync(path.join(reports,phase+'-migrated-notifications.json'),JSON.stringify(now,null,2)+'\n')
  event('migration-verified',{pid:process.pid,id,global:store.getSettings().defaultPermissionMode})
 })
 await test('tasks:setMode rejects retired/unknown/non-string values atomically, without model traffic',async()=>{
  const before=rows().length,meta=structuredClone(store.getTaskMeta(id))
  for(const mode of ['queryConfirm','futureUnknown',null,42,{}]){const r=await evaluate(async(id,mode)=>{try{return {accepted:true,value:await window.api.tasks.setMode(id,mode)}}catch(e){return {accepted:false,error:String(e)}}},id,mode);assert.equal(r.accepted,false,JSON.stringify({mode,r}));assert.match(r.error,/无效的权限模式/);assert.deepEqual(store.getTaskMeta(id),meta);event('real-setMode-rejected',{mode,result:r})}
  await sleep(150);assert.equal(rows().length,before)
 })
 if(phase==='environment')return summary()
 async function turn(old,next,behavior){
  const at=Date.now(),spec=edit(old,next),r=await evaluate((id,text)=>window.api.tasks.send(id,text,[],[]),id,prompt(spec));assert.equal(r.ok,true,r.error)
  const p=await until(()=>pending(id).find(p=>p.toolName==='Edit'),'real resumed Edit permission');assert.equal(p.input.file_path,file)
  const options=engine.__qaOptions(id);assert.equal(options.resume,id);assert.equal(options.permissionMode,'default');assert.equal(options.model,'opus');assert.equal(options.effort,'high');assert.equal(engine.__qaRuntime(id).mode,'default')
  const init=events.find(e=>e.channel==='task:event'&&e.payload?.taskId===id&&e.payload?.msg?.type==='system'&&e.payload.msg.subtype==='init');assert.equal(init?.payload.msg.permissionMode,'default','actual official CLI init must confirm default, not only captured SDK options')
  assert.equal(fs.readFileSync(file,'utf8'),old+'\n');await sleep(500);assert.equal(fs.readFileSync(file,'utf8'),old+'\n','file changed while waiting for user IPC')
  const calls=rows().filter(r=>r.main&&r.spec?.nonce===spec.nonce);assert.ok(calls.some(r=>r.results.some(t=>JSON.stringify(t.content).includes(old))),'real Read tool result not captured');assert.ok(calls.every(r=>r.body.output_config?.effort==='high'))
  event('real-edit-awaiting-user',{request:p,old,fileContent:fs.readFileSync(file,'utf8'),sdk:{resume:options.resume,permissionMode:options.permissionMode,model:options.model,effort:options.effort},model: calls[0]?.body.model})
  const decision={behavior,...(behavior==='deny'?{message:'QA user denied actual Edit'}:{})}
  assert.equal(await evaluate((r,d)=>window.api.perm.respond(r,d),p.requestId,decision),true)
  assert.equal((await done(id,at)).payload.msg.is_error,false);assert.equal(fs.readFileSync(file,'utf8'),(behavior==='allow'?next:old)+'\n');assert.equal(pending(id).length,0)
  assert.equal(await evaluate(r=>window.api.perm.respond(r,{behavior:'allow'}),p.requestId),false,'stale approval must not be reused')
  const logs=rows().filter(r=>r.main&&r.spec?.nonce===spec.nonce);assert.ok(logs.some(r=>r.results.some(t=>behavior==='deny'?t.is_error:JSON.stringify(t.content).includes('successfully'))),'actual CLI Edit outcome missing')
  event('real-edit-user-decision',{requestId:p.requestId,decision,fileContent:fs.readFileSync(file,'utf8')})
 }
 await test('real SDK/CLI resumes old bypass history as default; deny leaves physical file byte-identical',()=>turn('legacy','denied-change','deny'))
 await test('same real task changes file only after one allow IPC; no always/session rule granted',()=>turn('legacy','approved','allow'))
 await test('next Edit asks again after allow once; denying preserves previously approved bytes',()=>turn('approved','must-not-happen','deny'))
 await test('history/title/model/effort and other task modes persist after resumed approvals',async()=>{
  const meta=store.getTaskMeta(id);assert.equal(meta.title,saved.meta.title);assert.equal(meta.model,saved.meta.model);assert.equal(meta.effort,saved.meta.effort);assert.equal(meta.permissionMode,'default')
  const h=await evaluate(id=>window.api.tasks.history(id),id);assert.ok(JSON.stringify(h).includes('alpha'));assert.ok(JSON.stringify(h).includes('approved'));fs.writeFileSync(path.join(reports,'resumed-history.json'),JSON.stringify(h,null,2)+'\n')
  const injected=JSON.parse(fs.readFileSync(path.join(reports,phase+'-injected-tasks.json')));for(const [key,before]of Object.entries(injected))if(key!==id){const expected=structuredClone(before);if(!['default','acceptEdits','plan','bypassPermissions'].includes(expected.permissionMode))expected.permissionMode='default';assert.deepEqual(store.getTaskMeta(key),expected)}
  assert.equal(store.getSettings().defaultPermissionMode,'bypassPermissions');const original=store.allNotifications().find(n=>n.id==='fixture-stale-approval');assert.match(original.closed,/取消/);assert.ok(!String(original.closed).includes('批准'))
 })
 return summary()
 function summary(){return {phase,pid:process.pid,electron:process.versions.electron,passed:results.filter(r=>r.status==='pass').length,failed:results.filter(r=>r.status==='fail').length,tests:results,scope:'Real v0.3.11 and frozen current Electron main/preload/renderer IPC; official SDK/native CLI and physical file, local fake model only; user decisions via real product IPC, not UI clicks'}}
}
module.exports={runSuite}
