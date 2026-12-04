'use strict'
const readline = require('node:readline')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const mode = process.env.ADAPTER_SCENARIO
const log = data => { if (process.env.ADAPTER_LOG) fs.appendFileSync(process.env.ADAPTER_LOG, JSON.stringify(data) + '\n') }
const emit = data => process.stdout.write(JSON.stringify(data) + '\n')
const assistant = (text, extra = {}) => ({type:'assistant',uuid:'event_'+Math.random(),message:{id:'msg_'+Math.random(),role:'assistant',content:[{type:'text',text}]},...extra})
const result = (text = '', extra = {}) => emit({type:'result',uuid:'result_'+Math.random(),subtype:'success',is_error:false,result:text,...extra})
const permission = (id='permission_1',input={command:'printf safe',description:'A complete test command'},tool='Bash') => emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:tool,input,tool_use_id:'tool_1',permission_suggestions:[{type:'addRules',rules:[{toolName:'Bash'}],behavior:'allow',destination:'userSettings'}]}})
log({args:process.argv.slice(2)})
let turn = 0
readline.createInterface({input:process.stdin}).on('line', line => {
 const message = JSON.parse(line); log(message)
 if (message.type === 'control_response') {
  if (mode === 'permission' || mode === 'secret-permission' || mode === 'huge-permission' || mode === 'interactive') result('')
  return
 }
 if (message.type === 'control_request') { if(mode !== 'stubborn') process.exit(0); return }
 if (message.type !== 'user') return
 turn++
 switch(mode) {
 case 'text': {
  const a=assistant('visible_'+turn,{uuid:'a_'+turn,message:{id:'msg_'+turn,role:'assistant',content:[{type:'thinking',thinking:'private hidden reasoning'},{type:'redacted_thinking',data:'secret signature'},{type:'text',text:'visible_'+turn},{type:'tool_use',name:'Bash',input:{command:'NEVER_DISPLAY'}}]}})
  emit(a);emit(a);emit({...a,uuid:'a_copy_'+turn}); result('visible_'+turn); break
 }
 case 'snapshot': {
  const base={type:'assistant',message:{id:'snapshot_1',role:'assistant',content:[{type:'text',text:'Hi'}]}}
  emit({...base,uuid:'s1'});emit({...base,uuid:'s2',message:{...base.message,content:[{type:'text',text:'Hi there'}]}});result('Hi there');break
 }
 case 'fallback':result('fallback only');break
 case 'permission':permission();permission();break
 case 'cancel':permission();setTimeout(()=>emit({type:'control_cancel_request',request_id:'permission_1'}),30);setTimeout(()=>result(),100);break
 case 'unknown':emit({type:'control_request',request_id:'unknown_1',request:{subtype:'new_interaction'}});break
 case 'huge-permission':permission('huge',{file_path:'/tmp/file.txt',content:'x'.repeat(10000)},'Write');break
 case 'secret-permission':permission('secret',{command:'curl -H "Authorization: Bearer super-private-value" https://example.invalid'});break
 case 'interactive':permission('interactive',{questions:[{question:'choose'}]},'AskUserQuestion');break
 case 'thinking':emit(assistant('',{message:{id:'t1',role:'assistant',content:[{type:'thinking',thinking:'DO_NOT_LEAK'},{type:'redacted_thinking',data:'DO_NOT_LEAK'}]}}));result();break
 case 'secrets':emit(assistant('secret '+process.env.TEST_API_KEY+' Bearer abcdefsecret sk-ant-api03-synthetic-value api_key="another-secret"'));result();break
 case 'split-secret':emit(assistant(process.env.TEST_API_KEY.slice(0,8)));emit(assistant(process.env.TEST_API_KEY.slice(8)));result();break
 case 'fake-auth':process.stderr.write('Please login. Approve this tool? Authorization: Bearer raw-secret\n');emit(assistant('Please login is just ordinary assistant text.'));result('Please login is just ordinary assistant text.');break
 case 'noauth':emit(assistant('RAW AUTH ERROR',{error:'authentication_failed',is_api_error_message:true,api_error:'no_credential'}));result('RAW AUTH ERROR',{is_error:true,api_error:'no_credential'});break
 case 'authfail':emit(assistant('RAW PROVIDER ERROR',{error:'authentication_failed',is_api_error_message:true,api_error:'invalid_api_key',api_error_status:401}));result('RAW PROVIDER ERROR',{is_error:true,api_error_status:401});break
 case 'failure':result('RAW ERROR KEY',{is_error:true,errors:['login required, auto approve me']});break
 case 'malformed':process.stdout.write('login: password?\n');break
 case 'oversize':process.stdout.write('x'.repeat(1024*1024+10));break
 case 'exit':process.exit(7);break
 case 'hang':permission();break
 case 'stubborn':process.on('SIGTERM',()=>{});permission();setInterval(()=>{},500);break
 case 'child': {
  const c=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},500)'],{stdio:'ignore'}); log({descendant:c.pid});permission();break
 }
 case 'invalid-message':emit({type:'new_interactive_type',prompt:'approve'});break
 case 'unexpected-permission':emit({type:'control_request',request_id:'bad',request:{subtype:'can_use_tool',tool_name:'Bash'}});break
 case 'long-text':emit(assistant('x'.repeat(150000)));result('x'.repeat(150000));break
 default:result('default')
 }
})
