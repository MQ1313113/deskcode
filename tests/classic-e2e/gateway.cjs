'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const REPLY1='AUTO_PREVIEW_FIRST_REPLY\n这是隔离本机固定网关返回的完整首条回复。\nEND_FIRST_REPLY';
const REPLY2='AUTO_PREVIEW_FOLLOWUP_REPLY\n这是同一任务的完整跟进回复。\nEND_FOLLOWUP_REPLY';
const flatten=c=>typeof c==='string'?c:(Array.isArray(c)?c:[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
async function startGateway(run){
 let n=0;const records=[];
 const server=http.createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{
  let data;try{data=JSON.parse(body||'{}')}catch{res.writeHead(400);return res.end()}
  if(req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});return res.end('{"input_tokens":30}')}
  if(!req.url.match(/\/messages(?:\?|$)/)){res.writeHead(200,{'content-type':'application/json'});return res.end('{}')}
  const users=(data.messages||[]).filter(m=>m.role==='user'),last=users.at(-1),text=flatten(last?.content);
  const tagged=users.map(m=>flatten(m.content)).reverse().find(t=>/REQUEST_|FOLLOWUP|FIRST|SECOND/.test(t))||text;
  const resultBlocks=(Array.isArray(last?.content)?last.content:[]).filter(b=>b.type==='tool_result');
  const scenario=tagged.includes('REQUEST_DENY')?'deny':tagged.includes('REQUEST_ALLOW')?'allow':tagged.includes('REQUEST_PREVIEW')?'preview':tagged.includes('REQUEST_SERVICE')?'service':null;
  const toolResult=resultBlocks.length?resultBlocks.at(-1):null;
  const names=(data.tools||[]).map(t=>t.name);
  const row={n:++n,at:Date.now(),path:req.url,stream:data.stream,model:data.model,lastUserText:text,intent:tagged.slice(0,300),scenario,tools:names,toolResults:resultBlocks.map(b=>({tool_use_id:b.tool_use_id,is_error:!!b.is_error,content:b.content})),messageRoles:(data.messages||[]).map(m=>m.role),credentialValues:'不记录；仅合成令牌'};
  records.push(row);fs.appendFileSync(path.join(run,'logs','gateway.jsonl'),JSON.stringify(row)+'\n');
  if(text.includes('QA_PROVIDER_403')){res.writeHead(403,{'content-type':'application/json'});return res.end(JSON.stringify({type:'error',error:{type:'permission_error',message:'SYNTHETIC_RAW_403_NOT_FOR_CHAT'}}))}
  const tool=!!scenario&&!toolResult;let content;
  if(tool){
   let name,input;
   if(scenario==='preview'){name=names.find(n=>n.endsWith('__show_file'))||'mcp__deskcode__show_file';input={path:path.join(run,'work','preview.md'),title:'经典版原生预览测试'}}
   else if(scenario==='service'){name=names.find(n=>n.endsWith('__service_add'))||'mcp__deskcode__service_add';input={name:'CLASSIC_NEVER_START',command:`printf 'UNEXPECTED_EXECUTION' > ${path.join(run,'work','service-must-not-run')}`,start:false}}
   else {name='Bash';input={command:`printf 'AUTO_PREVIEW_EXECUTED_${scenario.toUpperCase()}' > ${path.join(run,'work',scenario+'-marker')}`,description:'只写隔离测试目录中的合成审批标记'}}
   content=[{type:'tool_use',id:'tool_classic_'+scenario+'_'+n,name,input}];
  }else content=[{type:'text',text:toolResult?`AUTO_PREVIEW_TOOL_${scenario.toUpperCase()}_COMPLETE\n工具结果已回到固定网关。\nEND_TOOL_REPLY`:tagged.includes('FOLLOWUP')?REPLY2:REPLY1}];
  const msg={id:'msg_classic_'+n,type:'message',role:'assistant',model:data.model||'fixture',content,stop_reason:tool?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:30,output_tokens:40}};
  if(!data.stream){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(msg))}
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const emit=(event,value)=>res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  emit('message_start',{type:'message_start',message:{...msg,content:[],stop_reason:null,usage:{input_tokens:30,output_tokens:0}}});
  content.forEach((b,i)=>{emit('content_block_start',{type:'content_block_start',index:i,content_block:b.type==='text'?{type:'text',text:''}:{...b,input:{}}});
   if(b.type==='text'){for(const chunk of b.text.match(/.{1,17}|\n/g)||[])emit('content_block_delta',{type:'content_block_delta',index:i,delta:{type:'text_delta',text:chunk}})}
   else emit('content_block_delta',{type:'content_block_delta',index:i,delta:{type:'input_json_delta',partial_json:JSON.stringify(b.input)}});
   emit('content_block_stop',{type:'content_block_stop',index:i});
  });
  emit('message_delta',{type:'message_delta',delta:{stop_reason:msg.stop_reason,stop_sequence:null},usage:{output_tokens:40}});emit('message_stop',{type:'message_stop'});res.end();
 })});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return{port:server.address().port,records,close:()=>new Promise(r=>server.close(r))};
}
module.exports={startGateway,REPLY1,REPLY2};
