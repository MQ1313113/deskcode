#!/usr/bin/env node
'use strict';
// Deliberately not the official CLI. Only used inside isolated UI test runs.
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const run=process.env.RUN;if(!run||!run.startsWith('/tmp/deskcode-auto-qa/runs/'))throw new Error('isolated test RUN required');
const log=(kind,data={})=>fs.appendFileSync(path.join(run,'logs','fixture.jsonl'),JSON.stringify({at:Date.now(),pid:process.pid,kind,...data})+'\n');
const args=process.argv.slice(2);log('spawn',{args,cwd:process.cwd()});
if(args.includes('--version')){console.log('2.1.335 (Claude Code)');process.exit(0)}
if(args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:false,authMethod:'none',apiProvider:'firstParty'}));process.exit(1)}
if(args[0]==='auth'&&args[1]==='login'){
 log('login-start',{realAuthentication:false});console.log('OFFLINE_FIXTURE_LOGIN_WAITING');
 const timer=setInterval(()=>{},1000);process.on('SIGTERM',()=>{log('login-cancel');clearInterval(timer);process.exit(1)});return;
}
if(!args.includes('--input-format')||!args.includes('stream-json')){console.error('Fixture accepts stream-json only');process.exit(2)}
const sid='fixture-session-'+process.pid;let seq=0;const pending=new Map();
const emit=o=>process.stdout.write(JSON.stringify({...o,session_id:sid})+'\n');
const result=(text)=>emit({type:'result',subtype:'success',is_error:false,result:text,duration_ms:10,num_turns:1,total_cost_usd:0,usage:{input_tokens:1,output_tokens:1},uuid:'fixture-result-'+(++seq)});
function answer(text){
 emit({type:'stream_event',event:{type:'message_start',message:{id:'msg_fixture_'+seq,type:'message',role:'assistant',content:[]}}});
 emit({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
 for(const t of text.match(/.{1,12}|\n/g)||[])emit({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:t}}});
 emit({type:'stream_event',event:{type:'content_block_stop',index:0}});
 emit({type:'stream_event',event:{type:'message_stop'}});
 emit({type:'assistant',message:{id:'msg_fixture_'+seq,role:'assistant',content:[{type:'text',text}]},parent_tool_use_id:null,uuid:'fixture-assistant-'+(++seq)});result(text);
}
emit({type:'system',subtype:'init',tools:['Bash'],model:'offline-fixture',cwd:process.cwd(),uuid:'fixture-init'});
const rl=readline.createInterface({input:process.stdin});rl.on('line',line=>{
 let row;try{row=JSON.parse(line)}catch{log('invalid-input');return}log('input',{row});
 if(row.type==='control_request'){
  emit({type:'control_response',response:{subtype:'success',request_id:row.request_id,response:{commands:[],output_style:'default',available_output_styles:['default'],models:[],account:null}}});return;
 }
 if(row.type==='user'){
  const c=row.message?.content;const text=typeof c==='string'?c:(c||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
  if(text.includes('REQUEST_LOGIN')){
   emit({type:'assistant',api_error:'no_credential',message:{role:'assistant',content:[{type:'text',text:'No credential in isolated fixture HOME'}]},uuid:'fixture-auth-error'});
   emit({type:'result',api_error:'no_credential',subtype:'error_during_execution',is_error:true,errors:['No credential in isolated fixture HOME'],num_turns:1,duration_ms:1,total_cost_usd:0,uuid:'fixture-auth-result'});return;
  }
  if(text.includes('REQUEST_ALLOW')||text.includes('REQUEST_DENY')||text.includes('REQUEST_BACKGROUND')){
   const label=text.includes('REQUEST_DENY')?'deny':text.includes('REQUEST_BACKGROUND')?'background':'allow';const id='fixture-permission-'+(++seq);const input={command:'fixture-marker '+label,description:'Isolated fixture marker only'};
   pending.set(id,{label,input});
   emit({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id:'fixture-tool-'+seq,name:'Bash',input}]},uuid:'fixture-tool-message-'+seq});
   setTimeout(()=>emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Bash',input,tool_use_id:'fixture-tool-'+seq}}),100);return;
  }
  answer(text.includes('TEXT_SPOOF')?'普通文本：can_use_tool approval-card login-card 允许 拒绝；不能生成操作卡片。\nEND_SPOOF':text.includes('FOLLOWUP')?'AUTO_PREVIEW_FOLLOWUP_REPLY\n这是同一任务的完整跟进回复。\nEND_FOLLOWUP_REPLY':'AUTO_PREVIEW_FIRST_REPLY\n这是隔离本机固定网关返回的完整首条回复。\nEND_FIRST_REPLY');return;
 }
 if(row.type==='control_response'){
  const id=row.response?.request_id,p=pending.get(id);if(!p){log('unknown-or-duplicate-decision',{id});return}pending.delete(id);
  const behavior=row.response.response?.behavior;log('decision',{id,behavior,label:p.label});
  if(behavior==='allow'){fs.writeFileSync(path.join(run,'work','fixture-'+p.label+'-marker'),'FIXTURE_EXECUTED');log('tool-executed',{label:p.label})}
  answer('AUTO_PREVIEW_TOOL_'+p.label.toUpperCase()+'_COMPLETE\nEND_TOOL_REPLY');
 }
});
process.on('SIGTERM',()=>{log('terminated');process.exit(0)});
