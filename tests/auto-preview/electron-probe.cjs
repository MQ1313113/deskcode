'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),net=require('node:net');
const {app,BrowserWindow,dialog,ipcMain}=require('electron');
const {startGateway,REPLY1,REPLY2}=require('./gateway.cjs');
const {createUi}=require('./ui-driver.cjs');
const run=process.env.RUN,fixture=process.env.MODE==='electron-fixture';assert.ok(run?.startsWith('/tmp/deskcode-auto-qa/runs/'));
app.setPath('userData',path.join(run,'userData'));app.setPath('sessionData',path.join(run,'chromium'));app.setPath('logs',path.join(run,'logs','electron'));app.disableHardwareAcceleration();
for(const s of ['disable-background-networking','disable-component-update','disable-sync'])app.commandLine.appendSwitch(s);
const save=(name,obj)=>fs.writeFileSync(path.join(run,name+'.json'),JSON.stringify(obj,null,2)+'\n');
const events=[],quickIds=[],ipc=[];let gateway,win,ui,phase='isolation';
const event=(kind,data={})=>{const row={at:Date.now(),kind,...data};events.push(row);fs.appendFileSync(path.join(run,'logs','electron.events.jsonl'),JSON.stringify(row)+'\n');console.log(kind,JSON.stringify(data))};
const originalHandle=ipcMain.handle.bind(ipcMain);
ipcMain.handle=(channel,listener)=>originalHandle(channel,async function(e,...args){ipc.push({channel,args});event('ipc',{channel,args});const result=await listener.call(this,e,...args);if(channel==='desk:chat:quick-task'){quickIds.push(result.id);event('quick-created',{id:result.id})}return result});
dialog.showOpenDialog=async()=>{throw new Error('Unexpected native directory picker in one-click automatic flow')};
dialog.showMessageBox=async(...args)=>{const o=args.find(a=>a?.buttons)||{};event('native-dialog',{title:o.title,buttons:o.buttons});return{response:o.cancelId??0}};
let done=false;
async function finish(error){if(done)return;done=true;clearTimeout(watchdog);if(error){event('FAIL',{phase,error:error.stack});try{await ui?.screenshot('FAIL-'+phase);fs.writeFileSync(path.join(run,'logs','FAIL-dom.html'),await ui.evaluate(()=>document.documentElement.outerHTML))}catch{}try{if(quickIds[0])await ui?.state(quickIds[0],'FAIL')}catch{}}
 try{for(const id of quickIds)await ui?.evaluate(id=>window.desk.stop(id),id)}catch(e){event('cleanup-error',{error:e.message})}
 try{await gateway?.close()}catch{}save('summary',{passed:!error,phase,error:error?.stack,fixture,officialCli:!fixture,electron:process.versions.electron,quickTaskIds:quickIds,ipcCount:ipc.length,assertions:checks,scope:fixture?'real product Electron UI + Workbench + controlled stream-json fixture; no real authentication':'real product Electron UI + Workbench + official independent CLI + fixed loopback SSE gateway; no real authentication'});app.exit(error?1:0)}
const checks={};const check=(name)=>{checks[name]=true;event('PASS',{name})};
const watchdog=setTimeout(()=>finish(new Error('180 second global test timeout')),175000);
(async()=>{
 assert.equal(process.env.HOME,path.join(run,'home'));assert.deepEqual(fs.readdirSync('/home'),[]);assert.deepEqual(fs.readdirSync('/root'),[]);assert.equal(fs.readFileSync('/proc/net/route','utf8').trim().split('\n').length,1);
 assert.equal(fs.readdirSync(path.join(run,'home')).length,0,'fresh HOME before product');assert.equal(fs.readdirSync(path.join(run,'userData')).length,0,'fresh userData before product');
 const external=await new Promise(r=>{const s=net.connect(443,'1.1.1.1');s.once('error',e=>r(e.code));s.once('connect',()=>{s.destroy();r('CONNECTED')});s.setTimeout(1000,()=>{s.destroy();r('TIMEOUT')})});assert.equal(external,'ENETUNREACH');save('isolation',{emptyHome:true,emptyUserData:true,realHomeHidden:true,external,realCredentials:false,realAuthentication:false});check('isolation');
 if(!fixture){gateway=await startGateway(run);process.env.ANTHROPIC_BASE_URL='http://127.0.0.1:'+gateway.port;process.env.ANTHROPIC_AUTH_TOKEN='auto-preview-synthetic-loopback-only';save('gateway',{bind:'127.0.0.1',port:gateway.port})}
 phase='product-start';require(path.join(run,'app','out','main','index.js'));await app.whenReady();
 const end=Date.now()+20000;while(Date.now()<end){win=BrowserWindow.getAllWindows().find(w=>!w.isDestroyed());if(win&&!win.webContents.isLoadingMainFrame()&&await win.webContents.executeJavaScript('Boolean(window.desk && document.querySelector("[data-testid=home-view]"))'))break;await new Promise(r=>setTimeout(r,50))}
 assert.ok(win&&Date.now()<end,'actual product home must load');assert.ok(win.webContents.getURL().startsWith('file:'));assert.equal(app.getPath('userData'),path.join(run,'userData'));win.setContentSize(1450,950);win.show();win.focus();win.webContents.focus();ui=createUi(win,run);await ui.observe();
 phase='first-home-one-click';await ui.until(async()=>{const d=await ui.chat('detect');return d.available},'automatic detection');assert.equal(await ui.exists(ui.byId('dialog-settings')),false);assert.equal(await ui.exists(ui.byId('native-drawer')),false);await ui.screenshot('01-clean-home');
 await ui.type(ui.byId('home-quick-input'),'FIRST 请回复完整固定内容');await ui.click(ui.byId('home-quick-send'));await ui.until(()=>quickIds[0],'quick task id');const id=quickIds[0];
 await ui.reply(id,REPLY1,'02-first-complete');assert.equal(quickIds.length,1);assert.equal(ipc.filter(e=>e.channel==='desk:chat:submit').length,1,'exactly one automatic submit');assert.equal(await ui.exists(ui.byId('dialog-settings')),false);assert.equal(await ui.exists(ui.byId('native-drawer')),false);assert.equal(await ui.exists(ui.byId('native-toggle')),false);check('freshHomeOneClickNoSettingsNoNative');await ui.screenshot('02-first-complete');
 const first=(await ui.state(id)).entries.find(e=>e.kind==='output'&&e.text.includes(REPLY1));
 phase='followup';await ui.send('FOLLOWUP 同任务跟进');await ui.reply(id,REPLY2,'03-followup-complete');const preserved=(await ui.state(id)).entries.find(e=>e.id===first.id);assert.equal(preserved.text,first.text,'followup preserves complete first response');check('completeFirstAndFollowupSameTask');
 for(const allow of [true,false]){
  const label=allow?'allow':'deny';phase='approval-'+label;await ui.send('REQUEST_'+label.toUpperCase()+' 请请求工具审批');
  const s=await ui.until(async()=>{const s=await ui.state(id);return s.adapter?.phase==='permission'&&s.adapter.pending.length?s:null},'structured permission');const request=s.adapter.pending[0];await ui.until(()=>ui.exists(ui.byId('approval-card')),'real approval card');
  const marker=path.join(run,'work',(fixture?'fixture-':'')+label+'-marker');assert.equal(fs.existsSync(marker),false,'no execution before UI decision');await ui.sleep(400);assert.equal(fs.existsSync(marker),false);await ui.state(id,'04-'+label+'-pending');await ui.screenshot('04-'+label+'-pending');
  const toolReply='AUTO_PREVIEW_TOOL_'+label.toUpperCase()+'_COMPLETE\n'+(fixture?'':'工具结果已回到固定网关。\n')+'END_TOOL_REPLY';
  await ui.click(ui.byId(allow?'approval-allow':'approval-deny'));await ui.reply(id,toolReply,'05-'+label+'-complete');assert.equal(fs.existsSync(marker),allow,'real tool effect iff approved in UI');assert.equal(ipc.filter(e=>e.channel==='desk:chat:decide'&&e.args[1]===request.id).length,1);check('chatApproval'+(allow?'AllowExecutes':'DenyDoesNotExecute'));
 }
 if(fixture){
  phase='text-not-permission';await ui.send('TEXT_SPOOF');await ui.reply(id,'END_SPOOF','06-text-spoof');assert.equal(await ui.exists(ui.byId('approval-card')),false);assert.equal(await ui.exists(ui.byId('login-card')),false);check('ordinaryTextCannotCreateApprovalOrLogin');
  phase='background-attention';await ui.send('REQUEST_BACKGROUND');await ui.until(async()=>{const s=await ui.state(id);return s.adapter?.phase==='permission'},'background permission');await ui.click(ui.byId('home'));await ui.type(ui.byId('home-quick-input'),'SECOND 普通第二任务');await ui.click(ui.byId('home-quick-send'));await ui.until(()=>quickIds[1],'second task');await ui.reply(quickIds[1],REPLY1,'07-second-task');
  const attention=`[data-testid="attention"][data-task-id="${id}"][data-kind="permission"]`;await ui.until(()=>ui.exists(attention),'cross-task global strong reminder');assert.equal(await ui.exists(ui.byId('approval-card')),false,'not misroute old approval into current task');
  const group=await ui.evaluate(id=>document.querySelector(`.task-row[data-task-id="${id}"]`)?.closest('[data-project-id]')?.getAttribute('data-project-id'),id);
  if(group){const fold=`[data-project-id="${group}"] .fold-button`;await ui.click(fold);assert.equal(await ui.exists(attention),true,'global reminder survives collapsed project')}
  await ui.screenshot('08-cross-task-attention');await ui.click(attention);await ui.until(()=>ui.exists(ui.byId('approval-card')),'attention routes to owning task');assert.equal(await ui.evaluate(()=>document.querySelector('[data-testid="chat-pane"]')?.getAttribute('data-task-id')),id);await ui.click(ui.byId('approval-deny'));await ui.reply(id,'AUTO_PREVIEW_TOOL_BACKGROUND_COMPLETE\nEND_TOOL_REPLY','09-background-denied');assert.equal(fs.existsSync(path.join(run,'work','fixture-background-marker')),false);check('crossTaskStrongReminderRoutesOwnerAndSurvivesCollapse');
  phase='offline-login';await ui.send('REQUEST_LOGIN');await ui.until(()=>ui.exists(ui.byId('login-card')),'structured login card');await ui.state(id,'10-login-needed');await ui.screenshot('10-login-card');const submitted=ipc.filter(e=>e.channel==='desk:chat:submit').length;
  await ui.click(ui.byId('login-action'));await ui.until(async()=>{const s=await ui.state(id);return s.adapter?.phase==='logging-in'},'explicit login starts controlled CLI');await ui.screenshot('11-login-waiting');await ui.click(ui.byId('login-cancel'));await ui.until(async()=>{const s=await ui.state(id);return s.adapter?.phase!=='logging-in'},'cancel login');await ui.sleep(300);assert.equal(ipc.filter(e=>e.channel==='desk:chat:submit').length,submitted,'no replay after login/cancel');const fixtureRows=fs.readFileSync(path.join(run,'logs','fixture.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(fixtureRows.filter(e=>e.kind==='login-start').length,1);assert.equal(fixtureRows.filter(e=>e.kind==='login-cancel').length,1);check('offlineLoginCardExplicitStartCancelNoReplay');
  await ui.until(()=>ui.evaluate(()=>document.querySelector('[data-testid="chat-input"]')?.value==='REQUEST_LOGIN'),'input restores exact failed message after login cancellation');check('cancelLoginPreservesExactDraft');
 } else {
  phase='official-provider-403';const text='QA_PROVIDER_403 请保留这条草稿';await ui.send(text);
  const failed=await ui.until(async()=>{const s=await ui.state(id);return s.adapter?.turn?.status==='failed'&&s.adapter?.phase==='error'&&s.adapter?.message?.includes('403')?s:null},'native provider 403 remains a concrete error');
  await ui.until(()=>ui.evaluate(text=>document.querySelector('[data-testid="chat-error"]')?.textContent?.includes('403')&&document.querySelector('[data-testid="chat-input"]')?.value===text,text),'visible provider diagnosis and recoverable original draft');
  assert.equal(await ui.exists(ui.byId('login-card')),false);assert.equal(failed.entries.some(e=>e.kind==='output'&&e.text.includes('SYNTHETIC_RAW_403')),false);assert.equal(ipc.filter(e=>e.channel==='desk:chat:submit'&&e.args[1]===text).length,1);
  await ui.state(id,'10-official-provider-403');await ui.screenshot('10-official-provider-403');check('official403OffersExactDraftWithoutLoginOrReplay');
 }
 phase='final-audit';const forbidden=ipc.filter(e=>['desk:chat:configure','desk:chat:start','desk:chat:send','desk:open','desk:input'].includes(e.channel));assert.deepEqual(forbidden,[],'automatic UI never invokes native/start/send/configure');check('noLegacyOrNativeIpc');checks.trustedNativeInputEvents=await ui.trusted();save('ipc-audit',ipc);phase='complete';await ui.screenshot('12-complete');await finish();
})().catch(finish);
