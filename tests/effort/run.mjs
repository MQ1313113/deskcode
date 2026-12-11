#!/usr/bin/env node
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync,copyFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {startFake} from './fake-model.mjs'
const here=dirname(fileURLToPath(import.meta.url)),repo=resolve(here,'../..'),require=createRequire(import.meta.url)
const args=process.argv.slice(2)
assert.ok(args.every(a=>['--check','--keep-going'].includes(a)))
for(const file of ['run.mjs','sdk-probe.mjs','fake-model.mjs','electron-bootstrap.cjs','suite.cjs','electron.vite.config.mjs']){const r=spawnSync(process.execPath,['--check',join(here,file)],{encoding:'utf8'});assert.equal(r.status,0,r.stderr)}
if(args.includes('--check')){console.log('Syntax checked; no behavior claim.');process.exit(0)}
mkdirSync('/tmp/dc0311/qa',{recursive:true})
const root=mkdtempSync('/tmp/dc0311/qa/integration-'),reports=join(root,'reports'),build=join(root,'build'),home=join(root,'home'),userData=join(root,'user-data')
for(const d of [reports,home,join(home,'.claude'),join(home,'roaming'),join(home,'local'),join(userData,'data')])mkdirSync(d,{recursive:true})
const sourceHashes=(dir=join(repo,'src'),out={})=>{for(const e of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const p=join(dir,e.name);if(e.isDirectory())sourceHashes(p,out);else if(e.isFile())out[p.slice(repo.length+1)]=createHash('sha256').update(readFileSync(p)).digest('hex')}return out}
const hashes=sourceHashes();writeFileSync(join(reports,'source-sha256.json'),JSON.stringify(hashes,null,2)+'\n')
console.log('Integration root '+root)
const buildEnv={...process.env,DC_EFFORT_BUILD:build}
const buildCmd=join(dirname(require.resolve('electron-vite/package.json')),'bin/electron-vite.js')
const b=spawnSync(process.execPath,[buildCmd,'build','--config',join(here,'electron.vite.config.mjs')],{cwd:repo,env:buildEnv,encoding:'utf8',timeout:180000,maxBuffer:12*1024*1024})
writeFileSync(join(reports,'build.log'),b.stdout+b.stderr);assert.equal(b.status,0,b.stderr)
for(const f of ['main/index.js','preload/index.js','renderer/index.html'])assert.ok(existsSync(join(build,f)))
copyFileSync(join(here,'electron-bootstrap.cjs'),join(root,'electron-bootstrap.cjs'));copyFileSync(join(here,'suite.cjs'),join(root,'suite.cjs'))
writeFileSync(join(build,'package.json'),JSON.stringify({name:'deskcode-effort-test',version:'0.0.0',main:'../electron-bootstrap.cjs'})+'\n')
// Resolve real official runtime dependencies from original installation without copying or modifying them.
const {symlinkSync}=await import('node:fs');symlinkSync(join(repo,'node_modules'),join(root,'node_modules'),'dir')
const sdkVersion=JSON.parse(readFileSync(join(repo,'node_modules/@anthropic-ai/claude-agent-sdk/package.json'))).version;assert.equal(sdkVersion,'0.3.332')
const cli=join(repo,'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude'),cliSha256=createHash('sha256').update(readFileSync(cli)).digest('hex');assert.equal(cliSha256,'a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026')
const fake=await startFake(join(reports,'requests.jsonl')),env={...process.env}
for(const k of Object.keys(env))if(/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_QC_|^DC_EFFORT_|PROXY/i.test(k))delete env[k]
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,'roaming'),LOCALAPPDATA:join(home,'local'),XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),CLAUDE_CONFIG_DIR:join(home,'.claude'),PATH:'/usr/bin:/bin',SHELL:'/bin/bash',DESKCODE_USERDATA:userData,DESKCODE_UPDATE_DELAY_MS:'600000',ANTHROPIC_BASE_URL:fake.url,ANTHROPIC_API_KEY:'sk-ant-local-qa-not-real',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',NO_PROXY:'127.0.0.1,localhost',DC_EFFORT_ROOT:root,DC_EFFORT_BUILD:build,DC_EFFORT_REPORTS:reports,DC_EFFORT_CLI:cli})
const localFixture=JSON.stringify({effortLevel:'low',modelSettings:{'claude-opus-5-5':{effortLevel:'low'}}})+'\n'
writeFileSync(join(home,'.claude/settings.json'),localFixture)
writeFileSync(join(userData,'data/settings.json'),JSON.stringify({setupDone:true,autoCheckUpdate:false,updateMode:'manual',apiKeyEnc:'',apiBaseUrl:fake.url,extraEnv:'',claudePath:cli,notifyOS:false,notifySound:false,servicesOnQuit:'keep',theme:'dark',defaultPermissionMode:'default'})+'\n');writeFileSync(join(userData,'data/tasks.json'),'{}\n')
const version=spawnSync(cli,['--version'],{cwd:root,env,encoding:'utf8',timeout:20000});assert.equal(version.status,0)
writeFileSync(join(reports,'environment.json'),JSON.stringify({sdkVersion,cliVersion:version.stdout.trim(),cliSha256,cli,build,root,node:process.version,scope:'Original product Electron main/preload/renderer/task/model IPC; locked official SDK and locally installed official native CLI; loopback model only; no cloud behavior guarantee'},null,2)+'\n')
let child,success=false
const stop=()=>{if(child?.pid&&child.exitCode===null){try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}}}
try{
 assert.ok(process.env.DISPLAY,'Use xvfb-run -a')
 const phases=[]
 for(const phase of ['primary','restart','environment']){
  if(phase==='environment')env.CLAUDE_CODE_EFFORT_LEVEL='low'
  let log='';child=spawn(require('electron'),['--no-sandbox',build],{cwd:root,env:{...env,DC_EFFORT_PHASE:phase},detached:true,stdio:['ignore','pipe','pipe']});child.stdout.on('data',b=>{log+=b;process.stdout.write(b)});child.stderr.on('data',b=>{log+=b;process.stderr.write(b)})
  const timer=setTimeout(stop,210000);const code=await new Promise((r,j)=>{child.once('error',j);child.once('close',r)});clearTimeout(timer);stop();writeFileSync(join(reports,phase+'-electron.log'),log)
  const s=JSON.parse(readFileSync(join(reports,phase+'-summary.json')));phases.push({phase,code,failed:s.failed});if((s.failed||code)&&!args.includes('--keep-going'))break
 }
 const changed=JSON.stringify(sourceHashes())!==JSON.stringify(hashes)
 const localSettingsUnchanged=readFileSync(join(home,'.claude/settings.json'),'utf8')===localFixture
 success=phases.length===3&&phases.every(p=>p.failed===0&&p.code===0)&&!changed&&localSettingsUnchanged
 writeFileSync(join(reports,'run-result.json'),JSON.stringify({success,phases,localSettingsUnchanged,sourceChangedDuringRun:changed,sourceHashes:join(reports,'source-sha256.json'),root,reports},null,2)+'\n')
 console.log('Integration '+(success?'PASS':'NOT PASS')+' '+reports)
}finally{stop();await fake.close();writeFileSync('/tmp/dc0311/qa/integration-latest',root+'\n')}
process.exit(success?0:1)
