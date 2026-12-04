'use strict'
const http = require('node:http')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const root = process.env.TMPDIR
const cli = '/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude'
let calls = 0
const mode = process.argv[2] || 'permission'
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', b => raw += b)
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    if (!req.url.includes('/messages') || req.url.includes('count_tokens')) { res.writeHead(200, {'content-type':'application/json'}); res.end('{"input_tokens":20}'); return }
    if (mode === 'auth') { res.writeHead(401, {'content-type':'application/json'}); res.end(JSON.stringify({ type:'error',error:{type:'authentication_error',message:'synthetic invalid key'},request_id:'test_auth'})); return }
    calls++
    const tool = calls === 1 && mode !== 'text'
    const content = tool ? [{type:'tool_use',id:'tool_local_test',name:'Bash',input:{command:'printf adapter-permitted > permission-proof.txt',description:'Write a synthetic test marker'}}] : [{type:'text',text:`NATIVE_FIXED_REPLY_${calls}`}]
    const msg = {id:'msg_native_'+calls,type:'message',role:'assistant',model:body.model,content,stop_reason:tool?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:20,output_tokens:20}}
    if (!body.stream) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify(msg)); return }
    res.writeHead(200, {'content-type':'text/event-stream'})
    const emit = (type,data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    emit('message_start',{type:'message_start',message:{...msg,content:[],stop_reason:null}})
    content.forEach((block,index) => {
      emit('content_block_start',{type:'content_block_start',index,content_block:block.type==='text'?{type:'text',text:''}:{...block,input:{}}})
      emit('content_block_delta',{type:'content_block_delta',index,delta:block.type==='text'?{type:'text_delta',text:block.text}:{type:'input_json_delta',partial_json:JSON.stringify(block.input)}})
      emit('content_block_stop',{type:'content_block_stop',index})
    })
    emit('message_delta',{type:'message_delta',delta:{stop_reason:msg.stop_reason,stop_sequence:null},usage:{output_tokens:20}})
    emit('message_stop',{type:'message_stop'}); res.end()
  })
})
server.listen(0, '127.0.0.1', () => {
 const env = {...process.env, ANTHROPIC_BASE_URL:`http://127.0.0.1:${server.address().port}`,ANTHROPIC_API_KEY:'synthetic-adapter-key',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}
 if (mode === 'noauth') delete env.ANTHROPIC_API_KEY
 const args = ['--print','--input-format','stream-json','--output-format','stream-json','--verbose','--permission-prompt-tool','stdio','--permission-mode','manual','--setting-sources','user','--strict-mcp-config','--settings','{"disableAllHooks":true}','--no-session-persistence']
 fs.writeFileSync(root+'/probe.args.json',JSON.stringify(args))
 const child=spawn(cli,args,{cwd:root+'/work',env,stdio:['pipe','pipe','pipe']})
 let data=''
 child.stdout.on('data', b=>{process.stdout.write(b);data+=b;let i;while((i=data.indexOf('\n'))>=0){const line=data.slice(0,i);data=data.slice(i+1);let m;try{m=JSON.parse(line)}catch{continue}
 if(m.type==='control_request'){const answer={type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{behavior:'deny',message:'Synthetic test denial'}}};process.stdout.write('HOST_RESPONSE '+JSON.stringify(answer)+'\n');child.stdin.write(JSON.stringify(answer)+'\n')}
 if(m.type==='result'){if(mode==='text' && calls===1)child.stdin.write(JSON.stringify({type:'user',message:{role:'user',content:'second'}})+'\n');else child.stdin.end()}
 }})
 child.stderr.on('data',b=>process.stderr.write(b))
 child.on('close',code=>{console.log('CLI_EXIT',code,'CALLS',calls);server.close()})
 child.stdin.write(JSON.stringify({type:'user',message:{role:'user',content:'Please run the requested local test.'}})+'\n')
 setTimeout(()=>child.kill('SIGKILL'),20000).unref()
})
