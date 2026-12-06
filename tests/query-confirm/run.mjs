#!/usr/bin/env node
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {startFake} from './fake-model.mjs'
const here=dirname(fileURLToPath(import.meta.url)), repo=resolve(here,'../..'), require=createRequire(import.meta.url)
const args=process.argv.slice(2)
if(args.includes('--help')) {console.log('xvfb-run -a node tests/query-confirm/run.mjs [--no-build | --check] [--mark-ready]\n默认只构建本目录 .build，不改生产 out。仅锁定官方 SDK/CLI+回环伪模型。--mark-ready 在最新源完整通过时写授权 /tmp/dc0310/qa-passed。');process.exit(0)}
assert.ok(args.every(a=>['--no-build','--check','--mark-ready'].includes(a)))
for(const file of ['run.mjs','fake-model.mjs','electron-bootstrap.cjs','suite.cjs','electron.vite.config.mjs']) {const r=spawnSync(process.execPath,['--check',join(here,file)],{encoding:'utf8'});assert.equal(r.status,0,r.stderr)}
if(args.includes('--check')){console.log('脚本语法通过；未运行行为测试');process.exit(0)}
if(args.includes('--mark-ready'))rmSync('/tmp/dc0310/qa-passed',{force:true})
mkdirSync(join(here,'artifacts'),{recursive:true});mkdirSync(join(here,'.runtime'),{recursive:true})
const reports=join(here,'artifacts',new Date().toISOString().replace(/[:.]/g,'-'));mkdirSync(reports)
function sourceHashes(dir=join(repo,'src'),out={}){for(const e of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const p=join(dir,e.name);if(e.isDirectory())sourceHashes(p,out);else if(e.isFile())out[p.slice(repo.length+1)]=createHash('sha256').update(readFileSync(p)).digest('hex')}return out}
const testedSources=sourceHashes();writeFileSync(join(reports,'source-sha256.json'),JSON.stringify(testedSources,null,2)+'\n')
const build=join(here,'.build')
if(!args.includes('--no-build')) {const cli=join(dirname(require.resolve('electron-vite/package.json')),'bin/electron-vite.js');const r=spawnSync(process.execPath,[cli,'build','--config',join(here,'electron.vite.config.mjs')],{cwd:repo,encoding:'utf8',timeout:180000});writeFileSync(join(reports,'build.log'),r.stdout+r.stderr);process.stdout.write(r.stdout);assert.equal(r.status,0,r.stderr)}
for(const f of ['main/index.js','preload/index.js','renderer/index.html'])assert.ok(existsSync(join(build,f)),'缺少独立测试构建 '+f)
const sdkVersion=JSON.parse(readFileSync(join(repo,'node_modules/@anthropic-ai/claude-agent-sdk/package.json'))).version
assert.equal(sdkVersion,'0.3.332','SDK 版本变化后需审查并更新测试锁')
const cli=join(repo,'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude')
assert.ok(existsSync(cli),'本测试锁定 Linux x64 官方 CLI，未找到则不冒报通过')
const hash=createHash('sha256').update(readFileSync(cli)).digest('hex')
assert.equal(hash,'a2df1f41bb00250992926420d0063f89b127cb81abdd284dbefb80c50ff1d026','官方 CLI 二进制已变，需重新审查并更新测试锁')
const root=mkdtempSync(join(here,'.runtime/run-')),home=join(root,'home'),userData=join(root,'user-data')
for(const d of [home,join(home,'.claude'),join(home,'roaming'),join(home,'local'),join(userData,'data')])mkdirSync(d,{recursive:true})
const env={...process.env}
for(const k of Object.keys(env))if(/TOKEN|SECRET|API_KEY|^ANTHROPIC_|^CLAUDE_|^AWS_|^AZURE_|^GOOGLE_|^NODE_OPTIONS$|^ELECTRON_|^DESKCODE_|^DC_QC_|PROXY/i.test(k))delete env[k]
const fake=await startFake(join(reports,'fake-model.jsonl'))
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,'roaming'),LOCALAPPDATA:join(home,'local'),XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),CLAUDE_CONFIG_DIR:join(home,'.claude'),PATH:'/usr/bin:/bin',SHELL:'/bin/bash',DESKCODE_USERDATA:userData,DESKCODE_UPDATE_DELAY_MS:'600000',ANTHROPIC_BASE_URL:fake.url,ANTHROPIC_API_KEY:'sk-ant-qc-fake-not-real',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',NO_PROXY:'127.0.0.1,localhost',DC_QC_ROOT:root,DC_QC_BUILD:build,DC_QC_REPORTS:reports,DC_QC_CLI:cli})
const version=spawnSync(cli,['--version'],{cwd:root,env,encoding:'utf8',timeout:20000});assert.equal(version.status,0);assert.match(version.stdout,/2\.1\.332/)
writeFileSync(join(reports,'environment.json'),JSON.stringify({baseline:'0.3.9',packageVersion:JSON.parse(readFileSync(join(repo,'package.json'))).version,node:process.version,sdkVersion,cliVersion:version.stdout.trim(),cliSha256:hash,cli,build,isolation:'本目录临时 HOME/userData/Claude 设置/项目；无真实凭据；非回环代理封锁；禁用遥测',fakeBase:fake.url},null,2)+'\n')
const contract=spawnSync(process.execPath,[join(here,'sdk-contract.mjs')],{cwd:root,env,encoding:'utf8',timeout:20000});writeFileSync(join(reports,'sdk-settings-contract.log'),contract.stdout+contract.stderr);process.stdout.write(contract.stdout);assert.equal(contract.status,0,contract.stderr)
writeFileSync(join(userData,'data/settings.json'),JSON.stringify({setupDone:true,autoCheckUpdate:false,updateMode:'manual',apiKeyEnc:'',apiBaseUrl:fake.url,extraEnv:'',claudePath:cli,notifyOS:false,notifySound:false,servicesOnQuit:'keep',theme:'dark',defaultPermissionMode:'default'})+'\n')
writeFileSync(join(userData,'data/tasks.json'),'{}\n')
writeFileSync(join(build,'package.json'),JSON.stringify({name:'deskcode-query-confirm-test',version:'0.3.9',main:'../electron-bootstrap.cjs'})+'\n')
let child
const stop=()=>{if(child?.pid&&child.exitCode===null){try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}}}
process.once('SIGINT',()=>{stop();process.exit(130)});process.once('SIGTERM',()=>{stop();process.exit(130)})
let success=false
try {
  assert.ok(process.env.DISPLAY,'Linux 请用 xvfb-run -a')
  for(const phase of ['primary','restart']) {
    env.DC_QC_PHASE=phase
    let log='';child=spawn(require('electron'),['--no-sandbox',build],{cwd:root,env,detached:true,stdio:['ignore','pipe','pipe']})
    child.stdout.on('data',b=>{log+=b;process.stdout.write(b)});child.stderr.on('data',b=>{log+=b;process.stderr.write(b)})
    const timer=setTimeout(stop,240000)
    const code=await new Promise((r,j)=>{child.once('error',j);child.once('close',r)});clearTimeout(timer);stop()
    writeFileSync(join(reports,phase+'-electron.log'),log)
    const f=join(reports,phase+'-summary.json');assert.ok(existsSync(f),'缺少测试总结 '+reports)
    const s=JSON.parse(readFileSync(f));assert.equal(s.failed,0,'权限测试失败，详见 '+reports);assert.equal(code,0)
  }
  assert.deepEqual(sourceHashes(),testedSources,'测试期间生产源发生变化；不能宣称最新源通过，请重新完整构建运行')
  success=true;console.log('SDK 真工具 + 产品 hook/IPC/UI + 独立进程恢复通过；报告：'+reports)
} finally {stop();await fake.close();rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});writeFileSync(join(reports,'run-result.json'),JSON.stringify({success,reports},null,2)+'\n')}
if(success&&args.includes('--mark-ready')){assert.deepEqual(sourceHashes(),testedSources,'就绪标记前源已变化，必须重跑');const tests=['primary','restart'].reduce((n,p)=>n+JSON.parse(readFileSync(join(reports,p+'-summary.json'))).tests.length,0);writeFileSync('/tmp/dc0310/qa-passed',JSON.stringify({passed:true,tests,reports,sourceHashes:join(reports,'source-sha256.json'),sdk:sdkVersion,cli:version.stdout.trim(),scope:'真实SDK/官方CLI/实体文件/服务列表日志/IPC/UI/独立resume；其余原始options hook补充'},null,2)+'\n');console.log('已写 /tmp/dc0310/qa-passed（只认可对应源码哈希）')}
