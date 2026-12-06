const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function runSuite({win,root,reports,phase,bridge,events,event}) {
  const wc=win.webContents,engine=bridge.productEngine,store=bridge.productStore,results=[]
  const evaluate=async(fn,...args)=>{const r=await wc.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return {ok:false,error:e.stack||String(e)}}})()`,true);if(!r.ok)throw new Error(r.error);return r.value}
  async function until(fn,label,timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){const r=await fn();if(r)return r;await sleep(40)}throw new Error('超时：'+label)}
  async function click(selector){const p=await evaluate(s=>{const e=document.querySelector(s);if(!e)throw new Error('找不到真实点击目标 '+s);e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);if(!r.width||!r.height||!e.contains(document.elementFromPoint(x,y)))throw new Error('点击目标被遮挡 '+s);return {x,y}},selector);for(const type of ['mouseMove','mouseDown','mouseUp'])wc.sendInputEvent({type,...p,...(type==='mouseMove'?{}:{button:'left',clickCount:1})})}
  async function choose(scope,text){await until(()=>evaluate((scope,text)=>[...document.querySelectorAll(scope)].some(e=>e.textContent.trim()===text&&e.getBoundingClientRect().width&&e.getBoundingClientRect().height),scope,text),'按钮重绘 '+text);const s=await evaluate((scope,text)=>{document.querySelectorAll('[data-qc-click]').forEach(e=>e.removeAttribute('data-qc-click'));const e=[...document.querySelectorAll(scope)].find(e=>e.textContent.trim()===text&&e.getBoundingClientRect().width&&e.getBoundingClientRect().height);if(!e)throw new Error('找不到按钮 '+text+'；'+[...document.querySelectorAll(scope)].map(e=>e.textContent.trim()).join('|'));e.setAttribute('data-qc-click','1');return '[data-qc-click="1"]'},scope,text);await click(s)}
  async function shot(name){fs.writeFileSync(path.join(reports,phase+'-'+name+'.png'),(await wc.capturePage()).toPNG())}
  async function test(name,fn){const at=Date.now();try{await fn();results.push({name,status:'pass',durationMs:Date.now()-at});console.log('通过 '+name)}catch(e){results.push({name,status:'fail',durationMs:Date.now()-at,error:e.stack||String(e)});console.error('失败 '+name+'\n'+e.stack);try{await shot('failure-'+results.length);fs.writeFileSync(path.join(reports,phase+'-failure-'+results.length+'.html'),await evaluate(()=>document.documentElement.outerHTML))}catch{}}}
  const pending=id=>engine.pendingPermissions().filter(p=>p.taskId===id)
  const prompt=spec=>'QC_CASE '+JSON.stringify(spec)
  async function create(cwd,mode,spec){store.trustPath(cwd);const id=randomUUID();const r=await evaluate(p=>window.api.tasks.create(p),{id,cwd,text:prompt(spec),images:[],files:[],permissionMode:mode,model:'',setup:{dir:'shared',memory:'off'}});assert.equal(r.ok,true,r.error);assert.equal(r.task.id,id);await select(id);return id}
  async function select(id){const title='QA '+id;store.upsertTaskMeta(id,{title});wc.send('tasks:changed',null);await until(()=>evaluate(t=>Boolean([...document.querySelectorAll('.task-row')].find(e=>e.getAttribute('aria-label')==='任务：'+t)),title),'任务行刷新');const selector=await evaluate(t=>{document.querySelectorAll('[data-qc-task]').forEach(e=>e.removeAttribute('data-qc-task'));const e=[...document.querySelectorAll('.task-row')].find(e=>e.getAttribute('aria-label')==='任务：'+t);e.setAttribute('data-qc-task','target');return '[data-qc-task="target"]'},title);await click(selector);await until(()=>evaluate(t=>Boolean(document.querySelector('.composer'))&&document.querySelector('.task-row.on')?.getAttribute('aria-label')==='任务：'+t,title),'实际当前任务输入框')}
  async function ask(id,name){const p=await until(()=>pending(id).find(p=>p.toolName===name),'等待 '+name+' 真实请求',35000);assert.equal(p.queryConfirm,true,'审批请求必须携带 queryConfirm');assert.equal(p.canAlwaysAllow,false);return p}
  async function noPending(id){await until(()=>pending(id).length===0,'审批清空')}
  async function done(id,after){await until(()=>events.some(e=>e.at>=after&&e.kind==='product-event'&&e.channel==='task:event'&&e.payload?.taskId===id&&e.payload?.msg?.type==='result'),'官方 CLI 本轮完成',35000)}
  async function send(id,spec){const at=Date.now();assert.deepEqual(await evaluate((id,text)=>window.api.tasks.send(id,text,[],[]),id,prompt(spec)),{ok:true});return at}
  async function denyUI(id){await until(()=>evaluate(()=>[...document.querySelectorAll('.ask-card button')].some(e=>e.textContent.trim()==='拒绝')),'拒绝按钮');await choose('.ask-card button','拒绝');await choose('.ask-card button','确认拒绝');await noPending(id)}
  async function allowUI(id){await until(()=>evaluate(()=>[...document.querySelectorAll('.ask-card button')].some(e=>e.textContent.trim()==='允许一次')),'允许一次按钮');await choose('.ask-card button','允许一次');await noPending(id)}
  async function respond(id,p,d){assert.equal(await evaluate((r,d)=>window.api.perm.respond(r,d),p.requestId,d),true);await noPending(id)}
  function rawPreflight(taskId,name,input){const id='raw-'+randomUUID(),ctrl=new AbortController(),opts=engine.__qcOptions(taskId);const run=(async()=>{const outputs=[];for(const group of opts.hooks.PreToolUse||[]){if(group.matcher&&!(new RegExp(group.matcher)).test(name))continue;for(const hook of group.hooks)outputs.push(await hook({hook_event_name:'PreToolUse',session_id:taskId,cwd:engine.__qcRuntime(taskId).cwd,tool_name:name,tool_input:input,tool_use_id:id},id,{signal:ctrl.signal}))}return outputs})();return {run,ctrl,id}}
  const project=path.join(root,'project');fs.mkdirSync(project,{recursive:true})
  const file=path.join(project,'fixture.txt')
  const edit=(old,next)=>({kind:'edit',file,old,next})
  let main
  if(phase==='restart') {
    await test('独立 Electron 重启从磁盘恢复 queryConfirm；真实 SDK resume 后仍逐项询问',async()=>{
      const saved=JSON.parse(fs.readFileSync(path.join(reports,'restart-expected.json')))
      assert.equal(store.getTaskMeta(saved.id).permissionMode,'queryConfirm');assert.equal(fs.readFileSync(saved.file,'utf8'),'beta\n')
      await select(saved.id);const at=await send(saved.id,{kind:'edit',file:saved.file,old:'beta',next:'resumed'})
      await ask(saved.id,'Edit');assert.equal(fs.readFileSync(saved.file,'utf8'),'beta\n');await denyUI(saved.id);await done(saved.id,at);assert.equal(fs.readFileSync(saved.file,'utf8'),'beta\n');await shot('resumed-confirmation')
    })
    return {failed:results.filter(r=>r.status==='fail').length,tests:results,scope:'真实独立进程/SDK resume/IPC/UI'}
  }
  await test('任务档位完整菜单项存在；默认设置保持 default',async()=>{
    const option=bridge.productTypes.MODE_OPTIONS.find(m=>m.value==='queryConfirm');assert.equal(option.label,'查询自动允许，修改前确认');assert.equal(store.getSettings().defaultPermissionMode,'default')
  })
  await test('真实 SDK：Read 不问且读到夹具→Edit 询问→UI 拒绝→实体文件不变',async()=>{
    fs.writeFileSync(file,'alpha\n');const at=Date.now();main=await create(project,'queryConfirm',edit('alpha','beta'));const p=await ask(main,'Edit')
    assert.equal(fs.readFileSync(file,'utf8'),'alpha\n');assert.equal(p.input.file_path,file)
    assert.ok(!events.some(e=>e.kind==='product-event'&&e.channel==='perm:request'&&e.payload.taskId===main&&e.payload.toolName==='Read'),'Read 不能出现审批卡')
    const logs=fs.readFileSync(path.join(reports,'fake-model.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    assert.ok(logs.some(l=>l.spec.file===file&&l.results.some(r=>JSON.stringify(r.content).includes('alpha'))),'必须取得官方 CLI Read 工具结果，不以伪模型声称读取代替')
    await until(()=>evaluate(()=>document.querySelector('.composer-left')?.textContent.includes('查询放行，变更确认')),'输入框紧凑模式标签')
    assert.ok(!(await evaluate(()=>[...document.querySelectorAll('.ask-card button')].map(e=>e.textContent))).some(s=>s.includes('始终允许')))
    await click('.composer-left .pop-wrap > .chip');await until(()=>evaluate(()=>[...document.querySelectorAll('.composer-left .pop-label')].some(e=>e.textContent==='查询自动允许，修改前确认')),'真实菜单完整项名');await shot('native-mode-menu');await click('.composer-left .pop-wrap > .chip')
    await shot('real-edit-pending');await denyUI(main);await done(main,at);assert.equal(fs.readFileSync(file,'utf8'),'alpha\n')
  })
  if(!main) return {failed:1,tests:results,blocked:'真实 SDK 任务创建失败，依赖用例未运行；不能宣称通过'}
  await test('真实 SDK：批准前不变→UI 允许一次后才变→同任务下一轮再次询问',async()=>{
    assert.ok(main,'前置真实 SDK 任务未创建');let at=await send(main,edit('alpha','beta'));await ask(main,'Edit');assert.equal(fs.readFileSync(file,'utf8'),'alpha\n');await allowUI(main);await done(main,at);assert.equal(fs.readFileSync(file,'utf8'),'beta\n')
    at=await send(main,edit('beta','gamma'));await ask(main,'Edit');assert.equal(fs.readFileSync(file,'utf8'),'beta\n');await denyUI(main);await done(main,at);assert.equal(fs.readFileSync(file,'utf8'),'beta\n')
  })
  await test('真实 SDK：已有项目 Edit/Bash allow 规则仍不能跳过新档删除/编辑审批',async()=>{
    const cwd=path.join(root,'rules-project');fs.mkdirSync(path.join(cwd,'.claude'),{recursive:true});const f=path.join(cwd,'rules.txt');fs.writeFileSync(f,'old\n');fs.writeFileSync(path.join(cwd,'.claude/settings.json'),JSON.stringify({permissions:{allow:['Edit','Bash']}}))
    const at=Date.now(),id=await create(cwd,'queryConfirm',{kind:'edit',file:f,old:'old',next:'new'});await ask(id,'Edit');assert.equal(fs.readFileSync(f,'utf8'),'old\n');await denyUI(id);await done(id,at)
    const at2=await send(id,{kind:'tool',name:'Bash',input:{command:'rm -- '+JSON.stringify(f)}});await ask(id,'Bash');assert.ok(fs.existsSync(f));await denyUI(id);await done(id,at2);assert.equal(fs.readFileSync(f,'utf8'),'old\n')
  })
  await test('真实 SDK：服务新增走原工具内部一次询问；批准不带 updatedInput，原 start:false 不启动',async()=>{
    const at=await send(main,{kind:'tool',name:'mcp__deskcode__service_add',input:{name:'QC inactive',command:'printf qc-local-only',start:false}});await select(main);const p=await ask(main,'mcp__deskcode__service_add')
    await until(()=>evaluate(()=>Boolean(document.querySelector('.svc-add'))),'服务卡');const buttons=await evaluate(()=>[...document.querySelectorAll('.svc-add .ask-foot button')].map(e=>e.textContent.trim()));assert.deepEqual(buttons,['允许一次：添加，不启动','拒绝'])
    await choose('.svc-add button','允许一次：添加，不启动');await done(main,at)
    const asks=events.filter(e=>e.at>=at&&e.channel==='perm:request'&&e.payload?.taskId===main&&e.payload?.toolName==='mcp__deskcode__service_add');assert.equal(asks.length,1,'service_add 不得双问')
    const ipc=events.filter(e=>e.at>=at&&e.kind==='product-ipc'&&e.channel==='perm:respond').at(-1);assert.deepEqual(ipc.args[1],{behavior:'allow'})
    const svc=bridge.productServices.listServices().find(s=>s.name==='QC inactive');assert.ok(svc);assert.ok(!svc.run.pid)
  })
  await test('真实 SDK：默认用户规则下服务列表与日志无卡片，取得本机真实状态和 stdout',async()=>{
    const svc=bridge.productServices.listServices().find(s=>s.name==='QC inactive');assert.ok(svc)
    // 真实用户 IPC 启动一次性 printf 生成日志夹具；不由模型越权启动，不开端口或长驻进程。
    await evaluate((id,task)=>window.api.services.start(id,task),svc.id,main)
    await until(()=>bridge.productServices.getLogs(svc.id).lines.some(l=>l.text.includes('qc-local-only')),'实际服务 stdout',10000)
    await until(()=>['exited','crashed','stopped'].includes(bridge.productServices.listServices().find(s=>s.id===svc.id).run.status),'一次性服务退出',10000)
    const asked=[]
    for(const name of ['mcp__deskcode__service_list','mcp__deskcode__service_logs']){
      const at=await send(main,{kind:'tool',name,input:name.endsWith('_logs')?{service:'QC inactive',lines:20}:{}})
      await until(()=>pending(main).length||events.some(e=>e.at>=at&&e.channel==='task:event'&&e.payload?.taskId===main&&e.payload?.msg?.type==='result'),'服务只读真实 SDK 回合',35000)
      if(pending(main).length){asked.push(name);for(const p of pending(main))engine.respondPermission(p.requestId,{behavior:'deny',message:'只读直通回归发现非预期卡片；不批准，记录产品缺口'});await done(main,at);continue}
      assert.equal(events.filter(e=>e.at>=at&&e.channel==='perm:request'&&e.payload?.taskId===main).length,0,name+' 不应创建卡片')
      const logs=fs.readFileSync(path.join(reports,'fake-model.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(l=>l.at>=at&&l.main&&l.spec?.name===name)
      const actual=logs.flatMap(l=>l.results).map(r=>JSON.stringify(r.content)).join('\n');assert.ok(actual.includes('QC inactive')&&actual.includes('status:'),'必须收到真实服务状态工具结果')
      if(name.endsWith('_logs'))assert.ok(actual.includes('qc-local-only'),'必须收到本机 printf 的真实 stdout，不能以伪模型文字替代')
    }
    assert.deepEqual(asked,[],'官方 SDK 默认用户规则下这些只读工具仍弹卡，需修复真实 MCP 权限链路')
  })
  await test('原始 SDK options hook：只读文件/日志直通；删除/改名/服务启停/未知外部工具逐项询问',async()=>{
    assert.ok(main);await select(main);const opts=engine.__qcOptions(main);assert.ok(opts);assert.notEqual(opts.permissionMode,'queryConfirm','不能把应用自定义档位传给官方 CLI')
    async function preflight(name,input){const ctrl=new AbortController(),id='raw-'+randomUUID();const outputs=[];const run=(async()=>{for(const group of opts.hooks.PreToolUse||[]){if(group.matcher&&!(new RegExp(group.matcher)).test(name))continue;for(const hook of group.hooks)outputs.push(await hook({hook_event_name:'PreToolUse',session_id:main,cwd:project,tool_name:name,tool_input:input,tool_use_id:id},id,{signal:ctrl.signal}))}return outputs})();return {run,ctrl,id}}
    for(const [name,input] of [['Read',{file_path:file}],['Glob',{pattern:'*.txt'}],['Grep',{pattern:'beta',path:project}],['mcp__deskcode__service_list',{}],['mcp__deskcode__service_logs',{service:'QC inactive'}]]) {
      const call=await preflight(name,input);const out=await Promise.race([call.run,sleep(1500).then(()=>{throw new Error('只读 hook 被卡住 '+name)})]);assert.equal(pending(main).length,0,name);assert.ok(!out.some(o=>o.hookSpecificOutput?.permissionDecision==='deny'),name)
    }
    for(const [name,input] of [['Write',{file_path:file,content:'changed'}],['Bash',{command:'rm -- '+JSON.stringify(file)}],['Bash',{command:'mv -- '+JSON.stringify(file)+' '+JSON.stringify(file+'.renamed')}],['Bash',{command:'cat '+JSON.stringify(file)}],['mcp__deskcode__service_start',{service:'QC inactive'}],['mcp__deskcode__service_stop',{service:'QC inactive'}],['mcp__deskcode__service_restart',{service:'QC inactive'}],['mcp__unknown__inspect',{readOnlyHint:true}],['FutureUnknownTool',{}]]) {
      const call=await preflight(name,input);const p=await ask(main,name);await respond(main,p,{behavior:'deny'});const out=await call.run;assert.ok(out.some(o=>o.hookSpecificOutput?.permissionDecision==='deny'),name+' 必须在执行前阻止');assert.equal(fs.readFileSync(file,'utf8'),'beta\n')
    }
  })
  await test('原始 canUseTool + 真实 IPC：旧建议/始终允许/改输入/模式扩权均不能绕过',async()=>{
    const opts=engine.__qcOptions(main);const input={file_path:file,old_string:'beta',new_string:'poison'},suggestions=[{type:'addRules',rules:[{toolName:'Edit'}],behavior:'allow',destination:'session'}]
    const call=rawPreflight(main,'Edit',input);const p=await ask(main,'Edit');assert.equal(p.canAlwaysAllow,false)
    await respond(main,p,{behavior:'allow',always:true,updatedInput:{file_path:file,new_string:'injected'},switchMode:'bypassPermissions'})
    const pre=await call.run;assert.ok(pre.some(o=>['deny','ask'].includes(o.hookSpecificOutput?.permissionDecision)),'伪造决策不能自动执行');assert.equal(store.getTaskMeta(main).permissionMode,'queryConfirm');assert.equal(fs.readFileSync(file,'utf8'),'beta\n')
    const out=await opts.canUseTool('Edit',input,{signal:new AbortController().signal,toolUseID:'raw-without-preflight',suggestions});assert.equal(out.behavior,'deny','缺少 preflight 凭证的原始 callback 必须保守拒绝');assert.ok(!out.updatedPermissions?.length)
    assert.equal(await evaluate(id=>window.api.perm.respond(id,{behavior:'allow'}),p.requestId),false,'重复批准应幂等')
  })
  await test('真实审批 UI：多张新档卡片无批量批准，逐项决策彼此隔离',async()=>{
    await select(main);const opts=engine.__qcOptions(main),ctrl=new AbortController(),inputs=[{file_path:file,content:'a'},{file_path:file,content:'b'}]
    const runs=inputs.map(input=>rawPreflight(main,'Write',input).run)
    await until(()=>pending(main).length===2,'两项原始 canUseTool 请求');await until(()=>evaluate(()=>document.querySelector('.pending-bar')?.textContent.includes('/ 2')),'真实多项卡片')
    const buttons=await evaluate(()=>[...document.querySelectorAll('.pending button')].map(e=>e.textContent.trim()));assert.ok(!buttons.some(t=>t.includes('全部允许一次')));assert.ok(!buttons.some(t=>t.includes('始终允许')));await shot('no-bulk-approval')
    await allowUIOne();assert.equal(pending(main).length,1);await denyUI(main);const out=await Promise.all(runs);assert.ok(out[0].some(o=>o.hookSpecificOutput?.permissionDecision==='ask'));assert.ok(out[1].some(o=>o.hookSpecificOutput?.permissionDecision==='deny'));assert.equal(fs.readFileSync(file,'utf8'),'beta\n')
    async function allowUIOne(){await choose('.ask-card button','允许一次');await until(()=>pending(main).length===1,'只准许当前一项')}
  })
  await test('真实任务隔离与切换：A 更换档位不影响 B；切回新档再次询问',async()=>{
    const settleAt=await send(main,{kind:'text'});await done(main,settleAt)
    const b=await create(project,'default',{kind:'text'});await until(()=>engine.__qcOptions(b),'普通任务 options');const inB={command:'printf never-executed'},runB=engine.__qcOptions(b).canUseTool('Bash',inB,{signal:new AbortController().signal,toolUseID:'raw-normal',suggestions:[{type:'addRules',rules:[{toolName:'Bash'}],behavior:'allow',destination:'session'}]});const pB=await until(()=>pending(b)[0],'普通任务审批');assert.ok(!pB.queryConfirm);assert.equal(pB.canAlwaysAllow,true)
    await evaluate(id=>window.api.tasks.setMode(id,'acceptEdits'),main);assert.equal(store.getTaskMeta(b).permissionMode,'default');assert.equal(pending(b).length,1)
    await evaluate(id=>window.api.tasks.setMode(id,'queryConfirm'),main);assert.equal(store.getTaskMeta(main).permissionMode,'queryConfirm');await respond(b,pB,{behavior:'deny'});assert.equal((await runB).behavior,'deny')
    await select(main);const at=await send(main,edit('beta','switch'));await ask(main,'Edit');await denyUI(main);await done(main,at);assert.equal(fs.readFileSync(file,'utf8'),'beta\n')
    store.flushStore();fs.writeFileSync(path.join(reports,'restart-expected.json'),JSON.stringify({id:main,file},null,2)+'\n')
  })
  return {failed:results.filter(r=>r.status==='fail').length,tests:results,scope:'真实 SDK/官方 CLI/实体文件/产品 IPC/UI；原始 opts 补充测试不执行工具'}
}
module.exports={runSuite}
