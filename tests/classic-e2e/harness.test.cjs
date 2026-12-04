'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const {startGateway,REPLY1,REPLY2}=require('./gateway.cjs');
const base='/tmp/dc-classic/runs';fs.mkdirSync(base,{recursive:true});
const temp=()=>{const r=fs.mkdtempSync(path.join(base,'harness-self-'));fs.mkdirSync(path.join(r,'logs'));fs.mkdirSync(path.join(r,'work'));return r};
test('回环网关正确区分最近用户意图且不会沿用上一轮审批',async()=>{
 const run=temp(),g=await startGateway(run);try{
  const ask=async messages=>(await fetch('http://127.0.0.1:'+g.port+'/v1/messages',{method:'POST',body:JSON.stringify({messages,stream:false})})).json();
  assert.equal((await ask([{role:'user',content:'FIRST'}])).content[0].text,REPLY1);
  const denial=await ask([{role:'user',content:'REQUEST_DENY'}]);assert.equal(denial.content[0].name,'Bash');
  const results=[{type:'tool_result',tool_use_id:denial.content[0].id,is_error:true,content:'拒绝'}];
  const complete=await ask([{role:'user',content:'REQUEST_DENY'},{role:'assistant',content:denial.content},{role:'user',content:results}]);assert.ok(complete.content[0].text.includes('AUTO_PREVIEW_TOOL_DENY_COMPLETE'));
  const follow=await ask([{role:'user',content:'REQUEST_DENY'},{role:'assistant',content:denial.content},{role:'user',content:results},{role:'user',content:'FOLLOWUP'}]);assert.equal(follow.content[0].text,REPLY2);
  assert.equal(fs.existsSync(path.join(run,'work','deny-marker')),false,'网关本身不执行任何工具');
 }finally{await g.close()}
});
test('合成 CLI 初始化、完整回复及审批 allow/deny 仅写合成文件',async()=>{
 const run=temp(),sid='e20f07ea-c5d9-484e-bd4d-ffbbdf1f7baf',rows=[];let pending='';
 const p=cp.spawn(process.execPath,[path.join(__dirname,'fixture-cli.cjs'),'--input-format','stream-json','--session-id',sid],{env:{RUN:run,PATH:'/usr/bin:/bin'},stdio:['pipe','pipe','inherit']});
 p.stdout.on('data',b=>{pending+=b;let i;while((i=pending.indexOf('\n'))>=0){const line=pending.slice(0,i);pending=pending.slice(i+1);if(line)rows.push(JSON.parse(line))}});
 const send=o=>p.stdin.write(JSON.stringify(o)+'\n'),sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const until=async f=>{for(let n=0;n<200;n++){const r=f();if(r)return r;await sleep(10)}throw new Error('夹具自检超时')};
 try{
  send({type:'control_request',request_id:'init',request:{subtype:'initialize',hooks:{}}});await until(()=>rows.some(r=>r.type==='system'));assert.equal(rows.find(r=>r.type==='control_response').response.response.hook_on_failure_supported,true);
  send({type:'user',message:{role:'user',content:'FIRST'}});await until(()=>rows.some(r=>r.type==='result'));assert.equal(rows.find(r=>r.type==='assistant').message.content[0].text,REPLY1);
  for(const allow of [false,true]){const label=allow?'allow':'deny';send({type:'user',message:{role:'user',content:'REQUEST_'+label.toUpperCase()}});const req=await until(()=>rows.find(r=>r.type==='control_request'&&r.request.input.command==='fixture-marker '+label));const marker=path.join(run,'work','fixture-'+label+'-marker');assert.equal(fs.existsSync(marker),false);const count=rows.filter(r=>r.type==='result').length;
   send({type:'control_response',response:{subtype:'success',request_id:req.request_id,response:{behavior:label}}});await until(()=>rows.filter(r=>r.type==='result').length>count);assert.equal(fs.existsSync(marker),allow);
  }
  assert.ok(rows.every(r=>r.session_id===sid));
 }finally{p.kill('SIGTERM');await new Promise(r=>p.once('exit',r))}
});
test('驱动选择器来自经典生产 UI，不依赖新版 data-testid',()=>{
 const root=path.resolve(__dirname,'../..');
 for(const [file,fragments]of [['NewTask.tsx',['new-view','想让 Claude 做点什么']],['Composer.tsx',['aria-label="任务消息"','className="send"']],['Cards.tsx',['ask-card perm','允许一次','确认拒绝','只添加，不启动']],['TaskView.tsx',['复制终端续聊命令','打开服务面板']]]){
  const text=fs.readFileSync(path.join(root,'src/renderer/src/components',file),'utf8');for(const fragment of fragments)assert.ok(text.includes(fragment),file+' 缺少 '+fragment);
 }
});
