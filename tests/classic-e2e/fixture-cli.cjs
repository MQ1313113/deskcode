#!/usr/bin/env node
'use strict';
// 明确不是官方 CLI；只在 unshare 隔离运行中补充可控审批与重启测试。
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const run=process.env.RUN;if(!run?.startsWith('/tmp/dc-classic/runs/'))throw new Error('只允许隔离测试 RUN');
const args=process.argv.slice(2),pick=k=>args[args.indexOf(k)+1];
const log=(kind,data={})=>fs.appendFileSync(path.join(run,'logs','fixture.jsonl'),JSON.stringify({at:Date.now(),pid:process.pid,kind,...data})+'\n');
log('spawn',{args,cwd:process.cwd()});
if(args.includes('--version')){console.log('2.1.335-classic-fixture (Claude Code)');process.exit(0)}
if(args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:false,authMethod:'none',apiProvider:'fixture'}));process.exit(1)}
if(!args.includes('--input-format')||!args.includes('stream-json')){console.error('夹具仅支持 stream-json');process.exit(2)}
const sid=args.includes('--session-id')?pick('--session-id'):args.includes('--resume')?pick('--resume'):'fixture-probe-'+process.pid;
let seq=0,initialized=false;const pending=new Map();
const emit=o=>process.stdout.write(JSON.stringify({...o,session_id:sid})+'\n');
const result=text=>emit({type:'result',subtype:'success',is_error:false,result:text,duration_ms:10,num_turns:1,total_cost_usd:0,usage:{input_tokens:1,output_tokens:1},uuid:'fixture-result-'+process.pid+'-'+(++seq)});
function answer(text){
 emit({type:'stream_event',event:{type:'message_start',message:{id:'msg_fixture_'+seq,type:'message',role:'assistant',content:[]}}});
 emit({type:'stream_event',event:{type:'content_block_start',index:0,content_block:{type:'text',text:''}}});
 for(const t of text.match(/.{1,12}|\n/g)||[])emit({type:'stream_event',event:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:t}}});
 emit({type:'stream_event',event:{type:'content_block_stop',index:0}});emit({type:'stream_event',event:{type:'message_stop'}});
 emit({type:'assistant',message:{id:'msg_fixture_'+seq,role:'assistant',content:[{type:'text',text}]},parent_tool_use_id:null,uuid:'fixture-assistant-'+process.pid+'-'+(++seq)});result(text);
}
readline.createInterface({input:process.stdin}).on('line',line=>{
 let row;try{row=JSON.parse(line)}catch{log('invalid-input');return}log('input',{row});
 if(row.type==='control_request'){
  const req=row.request||{};const response=req.subtype==='initialize'?{commands:[],models:[{value:'fixture-model',displayName:'离线合成夹具',description:'非真实模型'}],hook_on_failure_supported:true,hooks_applied:true,output_style:'default',available_output_styles:['default'],account:null}:req.subtype==='get_hooks_listing'?{policy:{allDisabled:false,disabledByPolicy:false,managedOnly:false},hooks:[]}:{};
  emit({type:'control_response',response:{subtype:'success',request_id:row.request_id,response}});
  if(req.subtype==='initialize'&&!initialized){initialized=true;const names=req.sdkMcpServers||[];log('synthetic-bridge-metadata',{nativeToolsExecuted:false,names});emit({type:'system',subtype:'init',tools:['Bash',...names.flatMap(n=>['show_file','service_list','service_logs','service_add','service_start','service_stop','service_restart'].map(t=>'mcp__'+n+'__'+t))],mcp_servers:names.map(name=>({name,status:'connected'})),model:'offline-fixture',cwd:process.cwd(),permissionMode:'default',uuid:'fixture-init-'+process.pid})}return;
 }
 if(row.type==='user'){
  const c=row.message?.content,text=typeof c==='string'?c:(c||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
  if(text.includes('REQUEST_ALLOW')||text.includes('REQUEST_DENY')){const label=text.includes('REQUEST_DENY')?'deny':'allow',id='fixture-permission-'+(++seq),tool='fixture-tool-'+seq,input={command:'fixture-marker '+label,description:'自写夹具仅落盘合成标记，不运行 shell 命令'};pending.set(id,{label,input,tool});emit({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id:tool,name:'Bash',input}]},uuid:'fixture-tool-message-'+process.pid+'-'+seq});setTimeout(()=>emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Bash',input,tool_use_id:tool}}),100);return}
  answer(text.includes('FOLLOWUP')?'AUTO_PREVIEW_FOLLOWUP_REPLY\n这是同一任务的完整跟进回复。\nEND_FOLLOWUP_REPLY':'AUTO_PREVIEW_FIRST_REPLY\n这是隔离本机固定网关返回的完整首条回复。\nEND_FIRST_REPLY');return;
 }
 if(row.type==='control_response'){
  const id=row.response?.request_id,p=pending.get(id);if(!p){log('unknown-decision',{id});return}pending.delete(id);const behavior=row.response.response?.behavior;log('decision',{id,behavior,label:p.label});
  if(behavior==='allow')fs.writeFileSync(path.join(run,'work','fixture-'+p.label+'-marker'),'FIXTURE_EXECUTED');
  emit({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:p.tool,content:behavior==='allow'?'夹具写入完成':'夹具已拒绝',is_error:behavior!=='allow'}]},parent_tool_use_id:null,uuid:'fixture-tool-result-'+process.pid+'-'+seq});answer('AUTO_PREVIEW_TOOL_'+p.label.toUpperCase()+'_COMPLETE\nEND_TOOL_REPLY');
 }
});
process.on('SIGTERM',()=>{log('terminated');process.exit(0)});
