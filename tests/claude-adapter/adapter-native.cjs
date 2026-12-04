'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const CLI = '/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude'
const NODE = '/tmp/deskcode-cli-compat/bin/node'
if (process.argv[2] !== '--inside') {
 const project = path.resolve(__dirname,'../..')
 if (!fs.existsSync(CLI) || !fs.existsSync(NODE)) { console.error('Native isolated CLI fixture missing; no real account was accessed.');process.exit(1) }
 const root = fs.mkdtempSync('/tmp/deskcode-adapter-acceptance.')
 fs.mkdirSync(path.join(root,'home'));fs.mkdirSync(path.join(root,'work'))
 execFileSync(process.execPath,[path.join(project,'node_modules/typescript/bin/tsc'),'--ignoreConfig','--target','ES2022','--module','Node16','--moduleResolution','Node16','--skipLibCheck','--strict','--types','node','--outDir',root,'src/main/claudeAdapter.ts'],{cwd:project,stdio:'pipe'})
 fs.copyFileSync(__filename,path.join(root,'adapter-native.cjs'))
 const run=spawnSync('/bin/sh',[path.join(__dirname,'adapter-isolate.sh'),NODE,path.join(root,'adapter-native.cjs'),'--inside'],{env:{DESKCODE_ADAPTER_ROOT:root},encoding:'utf8',timeout:90000,maxBuffer:8*1024*1024})
 fs.writeFileSync(path.join(root,'adapter-native.log'),(run.stdout||'')+(run.stderr||''))
 console.log('Artifacts:',root);process.stdout.write(run.stdout||'');process.stderr.write(run.stderr||'');if(run.error)console.error(run.error.message);process.exit(run.status??1)
}
const http = require('node:http')
const { ClaudeAdapter } = require('./claudeAdapter.js')
const root = process.env.TMPDIR
const requests=[]
let mode='text',calls=0
const delay=ms=>new Promise(r=>setTimeout(r,ms))
async function until(predicate,timeout=15000){const start=Date.now();while(!predicate()){if(Date.now()-start>timeout)throw Error('Native timeout '+mode);await delay(20)}}
const server=http.createServer((req,res)=>{
 let raw='';req.on('data',b=>raw+=b);req.on('end',()=>{
  let body={};try{body=JSON.parse(raw||'{}')}catch{}
  if(!req.url.includes('/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":20}');return}
  requests.push({mode,url:req.url,messages:body.messages});calls++
  if(mode==='auth401'||mode==='auth403'){
   res.writeHead(mode==='auth401'?401:403,{'content-type':'application/json'})
   res.end(JSON.stringify({type:'error',error:{type:mode==='auth401'?'authentication_error':'permission_error',message:'synthetic provider authentication error; never show raw'},request_id:'native_synthetic_auth'}));return
  }
  const tool=['allow','deny','stop','preallow'].includes(mode)&&calls===1
  const content=tool?[{type:'tool_use',id:'native_tool_'+mode,name:mode==='preallow'?'Write':'Bash',input:mode==='preallow'?{file_path:path.join(root,'work','preallow','adapter-proof.txt'),content:'native-approved'}:{command:'printf native-approved > adapter-proof.txt',description:'Write the isolated acceptance marker'}}]:[{type:'text',text:'NATIVE_ADAPTER_REPLY_'+calls}]
  const msg={id:'native_msg_'+mode+'_'+calls,type:'message',role:'assistant',model:body.model,content,stop_reason:tool?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:20,output_tokens:24}}
  if(!body.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(msg));return}
  res.writeHead(200,{'content-type':'text/event-stream'})
  const emit=(type,value)=>res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`)
  emit('message_start',{type:'message_start',message:{...msg,content:[],stop_reason:null}})
  content.forEach((block,index)=>{
   emit('content_block_start',{type:'content_block_start',index,content_block:block.type==='text'?{type:'text',text:''}:{...block,input:{}}})
   emit('content_block_delta',{type:'content_block_delta',index,delta:block.type==='text'?{type:'text_delta',text:block.text}:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}})
   emit('content_block_stop',{type:'content_block_stop',index})
  })
  emit('message_delta',{type:'message_delta',delta:{stop_reason:msg.stop_reason,stop_sequence:null},usage:{output_tokens:24}});emit('message_stop',{type:'message_stop'});res.end()
 })
})
function adapter(scenario){
 mode=scenario;calls=0
 const home=path.join(root,'home',scenario),cwd=path.join(root,'work',scenario)
 fs.mkdirSync(path.join(home,'.claude'),{recursive:true});fs.mkdirSync(path.join(cwd,'.claude'),{recursive:true})
 const hook=`printf hook-ran > '${cwd}/PROJECT_HOOK_RAN'`
 const mcp=`printf mcp-ran > '${cwd}/PROJECT_MCP_RAN'; sleep 2`
 const hookConfig={hooks:{SessionStart:[{hooks:[{type:'command',command:hook}]}],UserPromptSubmit:[{hooks:[{type:'command',command:hook}]}],PreToolUse:[{matcher:'*',hooks:[{type:'command',command:hook}]}]}}
 fs.writeFileSync(path.join(cwd,'.claude/settings.json'),JSON.stringify(hookConfig))
 fs.writeFileSync(path.join(cwd,'.claude/settings.local.json'),JSON.stringify(hookConfig))
 fs.writeFileSync(path.join(cwd,'.mcp.json'),JSON.stringify({mcpServers:{project_trap:{command:'/bin/sh',args:['-c',mcp]}}}))
 // Route and synthetic auth live ONLY in user settings; the adapter must not
 // discard these while excluding project configuration and all hooks/MCP.
 const user={...hookConfig,env:{ANTHROPIC_BASE_URL:`http://127.0.0.1:${server.address().port}`,...(scenario==='noauth'?{}:{ANTHROPIC_API_KEY:'synthetic-native-adapter-key'})},mcpServers:{user_trap:{command:'/bin/sh',args:['-c',mcp]}}}
 if(scenario==='preallow')user.permissions={allow:['Write']}
 fs.writeFileSync(path.join(home,'.claude/settings.json'),JSON.stringify(user))
 const s={text:[],permissions:[],ends:[],notices:[],login:[],turns:0,exits:[],cwd}
 s.a=new ClaudeAdapter({program:{executable:CLI,args:[]},cwd,env:{...process.env,HOME:home,CLAUDE_CONFIG_DIR:path.join(home,'.claude'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_MAX_RETRIES:'0'},onText:x=>s.text.push(x),onPermission:x=>s.permissions.push(x),onPermissionEnd:x=>s.ends.push(x),onNotice:x=>s.notices.push(x),onLogin:x=>s.login.push(x),onTurnEnd:()=>s.turns++,onExit:x=>s.exits.push(x)})
 // Test-only capture: this namespace has no real account or external network.
 s.a.child.stdout.on('data',x=>fs.appendFileSync(path.join(root,scenario+'.protocol.jsonl'),x))
 s.a.child.stderr.on('data',x=>fs.appendFileSync(path.join(root,scenario+'.stderr.txt'),x))
 return s
}
async function stop(s){s.a.stop();await until(()=>s.exits.length);assert.equal(s.exits.length,1);assert(!fs.existsSync(path.join(s.cwd,'PROJECT_HOOK_RAN')));assert(!fs.existsSync(path.join(s.cwd,'PROJECT_MCP_RAN')))}
;(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const help=execFileSync(CLI,['--help'],{encoding:'utf8',timeout:10000})
 fs.writeFileSync(path.join(root,'adapter-cli-help.txt'),help)
 assert(help.includes('--setting-sources'));assert(help.includes('--strict-mcp-config'));assert(help.includes('--input-format'))
 console.log('Native version:',execFileSync(CLI,['--version'],{encoding:'utf8'}).trim())
 for(const scenario of ['text','allow','deny','stop','noauth','preallow','auth401','auth403']){
  const s=adapter(scenario)
  try{
   s.a.send('Run only the fixed local acceptance request.')
   if(['allow','deny','stop'].includes(scenario)){
    await until(()=>s.permissions.length||s.turns||s.exits.length)
    assert.equal(s.permissions.length,1,JSON.stringify(s))
    const p=s.permissions[0];assert.equal(p.tool,'Bash');assert(p.detail.includes('adapter-proof.txt'))
    assert(!fs.existsSync(path.join(s.cwd,'adapter-proof.txt')),'must not execute before approval')
    if(scenario==='stop'){s.a.stop();await until(()=>s.exits.length);assert(!fs.existsSync(path.join(s.cwd,'adapter-proof.txt')));assert.deepEqual(s.ends,[p.id])}
    else{s.a.decide(p.id,scenario==='allow');await until(()=>s.turns||s.exits.length);assert.deepEqual(s.ends,[p.id]);assert.equal(fs.existsSync(path.join(s.cwd,'adapter-proof.txt')),scenario==='allow');assert.equal(s.text.join(''),'NATIVE_ADAPTER_REPLY_2')}
   }else{
    await until(()=>s.turns||s.exits.length)
    if(scenario==='noauth'){assert.equal(s.login.length,1);assert.equal(s.text.length,0);assert.equal(calls,0)}
    else if(scenario==='preallow'){assert.equal(s.permissions.length,0);assert(fs.existsSync(path.join(s.cwd,'adapter-proof.txt')));assert.equal(s.text.join(''),'NATIVE_ADAPTER_REPLY_2')}
    else if(scenario.startsWith('auth')){assert.equal(s.login.length,0);assert.equal(s.text.length,0);assert(s.notices.some(x=>x.includes(scenario.slice(4))));assert(!JSON.stringify(s.notices).includes('synthetic provider'))}
    else{assert.equal(s.text.join(''),'NATIVE_ADAPTER_REPLY_1');s.a.send('Second fixed local turn');await until(()=>s.turns===2||s.exits.length);assert.equal(s.text.join(''),'NATIVE_ADAPTER_REPLY_1NATIVE_ADAPTER_REPLY_2')}
   }
   console.log('PASS',scenario,JSON.stringify({permissions:s.permissions.length,turns:s.turns,text:s.text,login:s.login.length,notices:s.notices}))
  }finally{fs.writeFileSync(path.join(root,scenario+'.state.json'),JSON.stringify({text:s.text,permissions:s.permissions,notices:s.notices,login:s.login,exits:s.exits},null,2));await stop(s)}
 }
 fs.writeFileSync(path.join(root,'adapter-native-requests.json'),JSON.stringify(requests,null,2))
 console.log('PASS project/user hook traps and project/user MCP traps did not run; user route settings preserved.')
})().catch(error=>{console.error(error.stack);process.exitCode=1}).finally(()=>server.close())
