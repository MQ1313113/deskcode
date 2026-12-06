const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
const {app,BrowserWindow,ipcMain,session,shell}=require('electron')
const root=process.env.DC_QC_ROOT,reports=process.env.DC_QC_REPORTS,build=process.env.DC_QC_BUILD,phase=process.env.DC_QC_PHASE
assert.ok(root&&reports&&build&&['primary','restart'].includes(phase),'必须使用 run.mjs')
assert.ok(path.resolve(process.env.DESKCODE_USERDATA).startsWith(path.resolve(root)+path.sep))
const events=[]
const event=(kind,extra={})=>{const e={kind,at:Date.now(),...extra};events.push(e);fs.appendFileSync(path.join(reports,phase+'-events.jsonl'),JSON.stringify(e)+'\n')}
for(const d of ['chromium','logs'])fs.mkdirSync(path.join(root,d),{recursive:true})
app.setPath('userData',process.env.DESKCODE_USERDATA);app.setPath('sessionData',path.join(root,'chromium'));app.setPath('logs',path.join(root,'logs'))
app.disableHardwareAcceleration();app.commandLine.appendSwitch('disable-background-networking');app.commandLine.appendSwitch('disable-component-update')
function allowed(url){try{const u=new URL(url);return ['file:','data:','about:','devtools:','chrome:','dc-file:'].includes(u.protocol)||['127.0.0.1','localhost'].includes(u.hostname)}catch{return false}}
const attach=s=>s.webRequest.onBeforeRequest({urls:['<all_urls>']},(d,cb)=>{if(!allowed(d.url))event('blocked-chromium-network',{url:d.url});cb({cancel:!allowed(d.url)})})
app.on('session-created',attach);app.whenReady().then(()=>attach(session.defaultSession))
const deny=(source,target)=>{event('blocked-network',{source,target:String(target)});throw Object.assign(new Error('本地权限测试禁止外部连接 '+target),{code:'ENETUNREACH'})}
const net=require('node:net'),connect=net.Socket.prototype.connect
net.Socket.prototype.connect=function(...args){const a=Array.isArray(args[0])?args[0][0]:args[0];if(a?.path||typeof a==='string'&&!/^\w+:\/\//.test(a)||['127.0.0.1','localhost','::1'].includes(a?.host||args[1]))return connect.apply(this,args);return deny('tcp',a?.host||a)}
const fetch=global.fetch;if(fetch)global.fetch=(url,opts)=>allowed(String(url?.url||url))?fetch(url,opts):deny('fetch',url)
shell.openExternal=async url=>deny('openExternal',url)
const cp=require('node:child_process')
for(const name of ['spawn','execFile']){const orig=cp[name];cp[name]=function(file,...args){if(['/bin/sh','/bin/bash','/bin/zsh'].includes(String(file))&&args[0]?.includes('-ilc')){file='/bin/bash';args[0]=['--noprofile','--norc','-c',args[0].at(-1)]}if(String(file)===process.env.DC_QC_CLI)event('official-cli-spawn',{file:String(file),args:args[0]});return orig.call(this,file,...args)}}
const native=ipcMain.handle.bind(ipcMain)
ipcMain.handle=(channel,listener)=>{
  // 环境检测和模型列表不参与权限行为；避免任何联网检测/安装。任务、权限 IPC 不替换。
  if(channel==='env:check')return native(channel,async()=>({ready:true,supported:true,items:[],claudePath:process.env.DC_QC_CLI}))
  if(channel==='models:list')return native(channel,async()=>({models:[{value:'',label:'本地伪模型',short:'测试',hint:'无真实供应商'}],source:'fallback',updatedAt:0}))
  return native(channel,async(e,...args)=>{if(['tasks:create','tasks:setMode','tasks:send','perm:respond'].includes(channel))event('product-ipc',{channel,args});return listener(e,...args)})
}
let finished=false
function fatal(error){if(finished)return;finished=true;const e=error?.stack||String(error);fs.writeFileSync(path.join(reports,phase+'-summary.json'),JSON.stringify({failed:1,error:e},null,2)+'\n');console.error(e);app.exit(1)}
process.on('uncaughtException',fatal);process.on('unhandledRejection',fatal)
const bridge=require(path.join(build,'main/index.js'))
app.whenReady().then(async()=>{
  let win;const end=Date.now()+45000
  while(Date.now()<end){win=BrowserWindow.getAllWindows().find(w=>!w.isDestroyed());if(win&&!win.webContents.isLoadingMainFrame()&&await win.webContents.executeJavaScript('Boolean(window.api && document.querySelector(".sidebar"))'))break;await new Promise(r=>setTimeout(r,100))}
  assert.ok(win&&Date.now()<end,'真实 renderer 未就绪');assert.ok(win.webContents.getURL().startsWith('file:'))
  win.setContentSize(1180,820);win.show();win.focus();win.webContents.focus()
  // 观察产品广播，不替换 emitter。
  const send=win.webContents.send.bind(win.webContents);win.webContents.send=(channel,payload,...rest)=>{if(['perm:request','perm:resolved','task:state','task:event'].includes(channel))event('product-event',{channel,payload});return send(channel,payload,...rest)}
  const summary=await require('./suite.cjs').runSuite({win,root,reports,phase,bridge,events,event})
  bridge.productEngine.shutdownAll();bridge.productStore.flushStore()
  fs.writeFileSync(path.join(reports,phase+'-summary.json'),JSON.stringify(summary,null,2)+'\n');finished=true;app.exit(summary.failed?1:0)
}).catch(fatal)
