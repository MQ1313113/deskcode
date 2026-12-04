'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const REPLY1='AUTO_PREVIEW_FIRST_REPLY\n这是隔离本机固定网关返回的完整首条回复。\nEND_FIRST_REPLY';
const REPLY2='AUTO_PREVIEW_FOLLOWUP_REPLY\n这是同一任务的完整跟进回复。\nEND_FOLLOWUP_REPLY';
const flatten=c=>typeof c==='string'?c:(c||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
async function startGateway(run){
 const records=[];let n=0;
 const server=http.createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{
  let data;try{data=JSON.parse(body||'{}')}catch{res.writeHead(400);return res.end()}
  if(req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});return res.end('{"input_tokens":30}')}
  if(!req.url.match(/\/messages(?:\?|$)/)){res.writeHead(200,{'content-type':'application/json'});return res.end('{}')}
  const users=(data.messages||[]).filter(m=>m.role==='user'),last=users.at(-1),text=flatten(last?.content);
  const toolResult=(Array.isArray(last?.content)?last.content:[]).find(b=>b.type==='tool_result');
  const allText=users.map(m=>flatten(m.content)).join('\n');
  const scenario=allText.includes('REQUEST_DENY')?'deny':allText.includes('REQUEST_ALLOW')?'allow':null;
  const record={n:++n,at:Date.now(),path:req.url,stream:data.stream,model:data.model,lastUserText:text,toolResult:toolResult?{tool_use_id:toolResult.tool_use_id,is_error:!!toolResult.is_error,content:toolResult.content}:null,messageRoles:(data.messages||[]).map(m=>m.role),credentialValues:'not recorded; synthetic only'};
  records.push(record);fs.appendFileSync(path.join(run,'logs','gateway.jsonl'),JSON.stringify(record)+'\n');
  if(text.includes('QA_PROVIDER_403')){
    res.writeHead(403,{'content-type':'application/json'});
    return res.end(JSON.stringify({type:'error',error:{type:'permission_error',message:'SYNTHETIC_RAW_403_NOT_FOR_CHAT'}}));
  }
  const tool=scenario&&!toolResult;
  const content=tool?[{type:'tool_use',id:'tool_auto_'+scenario,name:'Bash',input:{command:`printf 'AUTO_PREVIEW_EXECUTED_${scenario.toUpperCase()}' > ${path.join(run,'work',scenario+'-marker')}`,description:'Create isolated approval marker'}}]:[{type:'text',text:toolResult?`AUTO_PREVIEW_TOOL_${scenario.toUpperCase()}_COMPLETE\n工具结果已回到固定网关。\nEND_TOOL_REPLY`:allText.includes('FOLLOWUP')?REPLY2:REPLY1}];
  const msg={id:'msg_auto_'+n,type:'message',role:'assistant',model:data.model||'fixture',content,stop_reason:tool?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:30,output_tokens:40}};
  if(!data.stream){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(msg))}
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const emit=(event,value)=>res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  emit('message_start',{type:'message_start',message:{...msg,content:[],stop_reason:null,usage:{input_tokens:30,output_tokens:0}}});
  content.forEach((b,i)=>{
   emit('content_block_start',{type:'content_block_start',index:i,content_block:b.type==='text'?{type:'text',text:''}:{...b,input:{}}});
   if(b.type==='text'){for(const chunk of b.text.match(/.{1,17}|\n/g)||[])emit('content_block_delta',{type:'content_block_delta',index:i,delta:{type:'text_delta',text:chunk}})}
   else emit('content_block_delta',{type:'content_block_delta',index:i,delta:{type:'input_json_delta',partial_json:JSON.stringify(b.input)}});
   emit('content_block_stop',{type:'content_block_stop',index:i});
  });
  emit('message_delta',{type:'message_delta',delta:{stop_reason:msg.stop_reason,stop_sequence:null},usage:{output_tokens:40}});emit('message_stop',{type:'message_stop'});res.end();
 })});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {port:server.address().port,records,close:()=>new Promise(r=>server.close(r))};
}
module.exports={startGateway,REPLY1,REPLY2};
