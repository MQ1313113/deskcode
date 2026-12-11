#!/usr/bin/env node
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync,symlinkSync,copyFileSync,existsSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const here=dirname(fileURLToPath(import.meta.url)),repo=resolve(here,'../..'),require=createRequire(import.meta.url),base='/tmp/dc0313/qa/legacy-sdk'
assert.ok(process.env.DISPLAY,'Run with xvfb-run -a node tests/permissions-classic/legacy-sdk-run.mjs')
mkdirSync(base,{recursive:true});const root=mkdtempSync(join(base,'run-')),reports=join(root,'reports'),home=join(root,'home'),userData=join(root,'user-data')
for(const d of [reports,join(home,'.claude'),join(home,'roaming'),join(home,'local'),join(userData,'data'),join(root,'old-source')])mkdirSync(d,{recursive:true})
symlinkSync(join(repo,'node_modules'),join(root,'node_modules'),'dir')
function hashes(dir,out={}){if(!existsSync(dir))return out;for(const e of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const p=join(dir,e.name);if(e.isDirectory())hashes(p,out);else if(e.isFile())out[p.slice(repo.length+1)]=createHash('sha256').update(readFileSync(p)).digest('hex')}return out}
const snapshot=()=>({...hashes(join(repo,'src')),...hashes(join(repo,'out')), ...Object.fromEntries(['package.json','package-lock.json','README.md','CHANGELOG.md'].map(f=>[f,createHash('sha256').update(readFileSync(join(repo,f))).digest('hex')]))})
const before=snapshot();writeFileSync(join(reports,'frozen-before-sha256.json'),JSON.stringify(before,null,2)+'\n')
writeFileSync(join(reports,'git-status-before.txt'),spawnSync('git',['status','--short'],{cwd:repo,encoding:'utf8'}).stdout)
console.log('Legacy SDK QA root '+root);writeFileSync(join(base,'latest'),root+'\n')
const tag=spawnSync('git',['rev-parse','v0.3.11'],{cwd:repo,encoding:'utf8'}).stdout.trim()
const archive=spawnSync('git',['archive','v0.3.11','src','CHANGELOG.md','package.json'],{cwd:repo,maxBuffer:20*1024*1024});assert.equal(archive.status,0)
const untar=spawnSync('tar',['xf','-','-C',join(root,'old-source')],{input:archive.stdout});assert.equal(untar.status,0)
const buildCmd=join(dirname(require.resolve('electron-vite/package.json')),'bin/electron-vite.js'),builds={}
for(const [label,source] of [['old',join(root,'old-source')],['current',repo]]){
 const build=join(root,label+'-build'),entry=join(root,label+'-entry.ts');builds[label]=build
 writeFileSync(entry,`import ${JSON.stringify(join(source,'src/main/index.ts'))}\nimport * as productStore from ${JSON.stringify(join(source,'src/main/store.ts'))}\nimport * as productEngine from ${JSON.stringify(join(source,'src/main/engine.ts'))}\nexport {productStore,productEngine}\n`)
 const b=spawnSync(process.execPath,[buildCmd,'build','--config',join(here,'legacy-sdk.config.mjs')],{cwd:repo,env:{...process.env,DC_LEGACY_SOURCE:source,DC_LEGACY_ENTRY:entry,DC_EFFORT_BUILD:build},encoding:'utf8',timeout:180000,maxBuffer:12*1024*1024});writeFileSync(join(reports,label+'-build.log'),b.stdout+b.stderr);assert.equal(b.status,0,b.stderr)
 writeFileSync(join(build,'package.json'),JSON.stringify({name:'deskcode-legacy-sdk-qa',version:'0.0.0',main:'../electron-bootstrap.cjs'})+'\n')
 console.log('Built isolated '+label)
}
// Reuse existing bootstrap without replacing task/permission IPC, SDK query, or CLI execution.
let bootstrap=readFileSync(join(repo,'tests/effort/electron-bootstrap.cjs'),'utf8').replaceAll('/tmp/dc0311/qa/','/tmp/dc0313/qa/legacy-sdk/')
bootstrap=bootstrap.replace("channel==='models:list'","channel==='models:list'||channel==='perm:respond'")
bootstrap=bootstrap.replace("return listener(e,...args)","const result=await listener(e,...args); if(channel.startsWith('tasks:')||channel==='perm:respond')event('product-ipc-result',{channel,result});return result")
bootstrap=bootstrap.replace("'tasks:changed'].includes(channel)","'tasks:changed','perm:request','perm:resolved'].includes(channel)")
writeFileSync(join(root,'electron-bootstrap.cjs'),bootstrap);copyFileSync(join(here,'legacy-sdk-suite.cjs'),join(root,'suite.cjs'))
// Keep the retired loopback fixture unchanged except adding raw request evidence to its log.
let fakeSource;try{fakeSource=readFileSync('/tmp/dc0313/qa/retired-query-tests/fake-model.mjs','utf8')}catch{fakeSource=spawnSync('git',['show','v0.3.11:tests/query-confirm/fake-model.mjs'],{cwd:repo,encoding:'utf8'}).stdout}
assert.ok(fakeSource.includes('main,spec,step'));fakeSource=fakeSource.replace('main,spec,step','main,body,spec,step')
const {startFake}=await import('data:text/javascript;base64,'+Buffer.from(fakeSource).toString('base64'));const fake=await startFake(join(reports,'requests.jsonl'))
const cli=join(repo,'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude'),env={...process.env}
for(const k of Object.keys(env))if(/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_QC_|^DC_EFFORT_|PROXY/i.test(k))delete env[k]
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,'roaming'),LOCALAPPDATA:join(home,'local'),XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),CLAUDE_CONFIG_DIR:join(home,'.claude'),PATH:'/usr/bin:/bin',SHELL:'/bin/bash',DESKCODE_USERDATA:userData,DESKCODE_UPDATE_DELAY_MS:'600000',ANTHROPIC_BASE_URL:fake.url,ANTHROPIC_API_KEY:'sk-ant-local-qa-not-real',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',NO_PROXY:'127.0.0.1,localhost',DC_EFFORT_ROOT:root,DC_EFFORT_REPORTS:reports,DC_EFFORT_CLI:cli})
const settings={setupDone:true,autoCheckUpdate:false,updateMode:'manual',apiKeyEnc:'',apiBaseUrl:fake.url,extraEnv:'',claudePath:cli,notifyOS:false,notifySound:false,servicesOnQuit:'keep',theme:'dark',defaultPermissionMode:'bypassPermissions'}
writeFileSync(join(userData,'data/settings.json'),JSON.stringify(settings)+'\n');writeFileSync(join(userData,'data/tasks.json'),'{}\n')
const localSettings=JSON.stringify({effortLevel:'low',modelSettings:{'claude-opus-5-5':{effortLevel:'low'}}})+'\n';writeFileSync(join(home,'.claude/settings.json'),localSettings)
const cliVersion=spawnSync(cli,['--version'],{cwd:root,env,encoding:'utf8',timeout:20000});assert.equal(cliVersion.status,0)
writeFileSync(join(reports,'environment.json'),JSON.stringify({root,repo,oldTag:tag,sdkVersion:JSON.parse(readFileSync(join(repo,'node_modules/@anthropic-ai/claude-agent-sdk/package.json'))).version,cliVersion:cliVersion.stdout.trim(),cliSha256:createHash('sha256').update(readFileSync(cli)).digest('hex'),node:process.version,loopback:fake.url,realCloudCredentials:false,builds},null,2)+'\n')
let child,success=false;const phases=[]
const stop=()=>{if(child?.pid&&child.exitCode===null){try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}}}
function inject(phase){
 const saved=JSON.parse(readFileSync(join(reports,'old-session.json'))),file=join(userData,'data/tasks.json'),metas=JSON.parse(readFileSync(file));metas[saved.id].permissionMode='queryConfirm'
 if(phase==='restart')for(const mode of ['default','acceptEdits','plan','bypassPermissions','futureUnknown','MISSING']){const id=randomUUID();metas[id]={...saved.meta,id,title:'磁盘元数据夹具 '+mode,permissionMode:mode};if(mode==='MISSING')delete metas[id].permissionMode}
 const notifications=phase==='restart'?[{id:'fixture-stale-approval',kind:'approval',level:'strong',taskId:saved.id,ref:'old-process-request',title:'旧版等待批准 Edit',body:'旧会话 · 尚未由用户批准',handled:false,read:false,ts:1700000000000},{id:'fixture-already-notice',kind:'done',level:'normal',taskId:saved.id,title:'旧完成通知',body:'保留原内容',handled:false,read:false,ts:1700000000001}]:JSON.parse(readFileSync(join(userData,'data/notifications.json')))
 const currentSettings=JSON.parse(readFileSync(join(userData,'data/settings.json')));currentSettings.defaultPermissionMode=phase==='restart'?'bypassPermissions':'queryConfirm'
 for(const [name,data]of [['tasks',metas],['settings',currentSettings],['notifications',notifications]]){writeFileSync(join(userData,'data',name+'.json'),JSON.stringify(data,null,2)+'\n');writeFileSync(join(reports,phase+'-injected-'+name+'.json'),JSON.stringify(data,null,2)+'\n')}
}
try{
 for(const phase of ['primary','restart','environment']){
  if(phase!=='primary')inject(phase)
  const build=builds[phase==='primary'?'old':'current'];let log=''
  child=spawn(require('electron'),['--no-sandbox',build],{cwd:root,env:{...env,DC_EFFORT_PHASE:phase,DC_EFFORT_BUILD:build},detached:true,stdio:['ignore','pipe','pipe']});child.stdout.on('data',b=>{log+=b;process.stdout.write(b)});child.stderr.on('data',b=>{log+=b;process.stderr.write(b)})
  const timer=setTimeout(stop,160000),code=await new Promise((r,j)=>{child.once('error',j);child.once('close',r)});clearTimeout(timer);stop();writeFileSync(join(reports,phase+'-electron.log'),log)
  const summary=JSON.parse(readFileSync(join(reports,phase+'-summary.json')));phases.push({phase,code,passed:summary.passed,failed:summary.failed,pid:summary.pid});if(code||summary.failed)break
 }
 success=phases.length===3&&phases.every(p=>!p.code&&!p.failed)
}finally{
 stop();await fake.close();const after=snapshot(),frozenUnchanged=JSON.stringify(after)===JSON.stringify(before),localSettingsUnchanged=readFileSync(join(home,'.claude/settings.json'),'utf8')===localSettings;success=success&&frozenUnchanged&&localSettingsUnchanged
 writeFileSync(join(reports,'frozen-after-sha256.json'),JSON.stringify(after,null,2)+'\n');writeFileSync(join(reports,'run-result.json'),JSON.stringify({success,phases,frozenUnchanged,localSettingsUnchanged,root,reports},null,2)+'\n');writeFileSync(join(reports,'git-status-after.txt'),spawnSync('git',['status','--short'],{cwd:repo,encoding:'utf8'}).stdout);console.log('Legacy SDK QA '+(success?'PASS':'NOT PASS')+' '+reports)
}
process.exit(success?0:1)
