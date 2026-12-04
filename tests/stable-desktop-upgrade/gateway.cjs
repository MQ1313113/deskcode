'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const FIRST='FIRST UPGRADE_037_OLD_QUESTION 请记住合成口令 amber-cobalt-335，回复旧答案。';
const FOLLOWUP='FOLLOWUP UPGRADE_042_FOLLOWUP 请依据本任务旧问题和旧答案继续。';
const REPLY1='UPGRADE_037_OLD_ANSWER\n合成旧回答：amber-cobalt-335 已记录。\nEND_OLD_REPLY';
const REPLY2='UPGRADE_042_CONTINUED_ANSWER\n已经在原会话上下文中收到旧问题、旧答案以及新跟进。\nEND_CONTINUED_REPLY';
const flat=c=>typeof c==='string'?c:(Array.isArray(c)?c:[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');
async function startGateway(run,phase){const records=[];let seq=0;const server=http.createServer((req,res)=>{let body='';req.on('data',b=>body+=b);req.on('end',()=>{let data;try{data=JSON.parse(body||'{}')}catch{res.writeHead(400);return res.end()}
 if(req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});return res.end('{"input_tokens":60}')}
 if(!req.url.match(/\/messages(?:\?|$)/)){res.writeHead(200,{'content-type':'application/json'});return res.end('{}')}
 const messages=(data.messages||[]).map(m=>({role:m.role,content:m.content}));const row={n:++seq,at:Date.now(),phase,path:req.url,model:data.model,messages,stream:data.stream,syntheticOnly:true};records.push(row);fs.appendFileSync(path.join(run,'logs','gateway-'+phase+'.jsonl'),JSON.stringify(row)+'\n');
 const last=[...messages].reverse().find(m=>m.role==='user'),followup=flat(last?.content).includes(FOLLOWUP);const text=followup?REPLY2:REPLY1;const message={id:'msg_upgrade_'+phase+'_'+seq,type:'message',role:'assistant',model:data.model||'claude-sonnet-4-5',content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:60,output_tokens:45}};
 if(!data.stream){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(message))}
 res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});const emit=(ev,val)=>res.write(`event: ${ev}\ndata: ${JSON.stringify(val)}\n\n`);emit('message_start',{type:'message_start',message:{...message,content:[],stop_reason:null,usage:{input_tokens:60,output_tokens:0}}});emit('content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}});for(const chunk of text.match(/.{1,17}|\n/g)||[])emit('content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:chunk}});emit('content_block_stop',{type:'content_block_stop',index:0});emit('message_delta',{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:45}});emit('message_stop',{type:'message_stop'});res.end();
 })});await new Promise(r=>server.listen(0,'127.0.0.1',r));return{port:server.address().port,records,close:()=>new Promise(r=>server.close(r))}}
module.exports={startGateway,FIRST,FOLLOWUP,REPLY1,REPLY2,flat};
