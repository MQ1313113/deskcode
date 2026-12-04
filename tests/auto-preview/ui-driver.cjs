'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
function createUi(win,run){
 const wc=win.webContents,sleep=ms=>new Promise(r=>setTimeout(r,ms));
 async function evaluate(fn,...args){const result=await wc.executeJavaScript(`(async()=>{try{return{ok:true,value:await (${fn.toString()})(...${JSON.stringify(args)})}}catch(e){return{ok:false,error:e.stack||String(e)}}})()`,true);if(!result.ok)throw new Error(result.error);return result.value}
 async function until(fn,label,timeout=18000){const end=Date.now()+timeout;let last;while(Date.now()<end){last=await fn();if(last)return last;await sleep(50)}throw new Error(`Timeout ${label}; last=${JSON.stringify(last)}`)}
 const chat=(method,...args)=>evaluate((method,args)=>window.desk.chat[method](...args),method,args);
 const byId=id=>`[data-testid="${id}"]`;
 const exists=sel=>evaluate(sel=>{const e=document.querySelector(sel);if(!e)return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0},sel);
 async function click(sel){await until(()=>exists(sel),'visible '+sel);await until(()=>evaluate(sel=>!document.querySelector(sel)?.disabled,sel),'enabled '+sel);const p=await evaluate(sel=>{const e=document.querySelector(sel);e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),hit=document.elementFromPoint(x,y);if(!hit||!e.contains(hit))throw new Error('covered '+sel+' by '+hit?.outerHTML.slice(0,200));return{x,y}},sel);wc.sendInputEvent({type:'mouseMove',...p});wc.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...p});wc.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...p});await sleep(50)}
 const key=(keyCode,modifiers=[])=>{wc.sendInputEvent({type:'keyDown',keyCode,modifiers});wc.sendInputEvent({type:'keyUp',keyCode,modifiers})};
 async function type(sel,text){await click(sel);await until(()=>evaluate(sel=>document.activeElement===document.querySelector(sel),sel),'focus');for(const char of text)wc.sendInputEvent({type:'char',keyCode:char});await until(()=>evaluate((sel,text)=>document.querySelector(sel)?.value===text,sel,text),'controlled input')}
 async function send(text){await type(byId('chat-input'),text);await click(byId('chat-send'))}
 async function state(id,label){const s=await chat('state',id);if(label)fs.writeFileSync(path.join(run,'logs',label+'.state.json'),JSON.stringify(s,null,2)+'\n');return s}
 async function reply(id,text,label){
  const s=await until(async()=>{const s=await state(id);const outputs=s.entries.filter(e=>e.kind==='output');return outputs.some(e=>e.text.includes(text))&&s.adapter?.phase==='ready'?s:null},label+' stored result',25000);
  assert.equal(s.entries.filter(e=>e.kind==='output').map(e=>e.text).join('\n').split(text).length-1,1,'complete output exactly once');
  await until(()=>evaluate((id,text)=>{const norm=s=>s.replace(/\s+/g,' ').trim();const pane=document.querySelector('[data-testid="chat-pane"]');if(pane?.getAttribute('data-task-id')!==id)return false;const rendered=[...document.querySelectorAll('[data-testid="chat-entry-output"] .chat-entry-body')].some(e=>norm(e.innerText).includes(norm(text)));return rendered&&document.querySelector('[data-testid="chat-status"]')?.textContent==='准备就绪'},id,text),label+' actual rendered complete text',10000);
  await state(id,label);return s;
 }
 async function screenshot(name){fs.writeFileSync(path.join(run,'logs',name+'.png'),(await wc.capturePage()).toPNG())}
 async function observe(){await evaluate(()=>{window.__autoTrusted=[];for(const kind of ['click','input','keypress'])document.addEventListener(kind,e=>window.__autoTrusted.push({kind,trusted:e.isTrusted,target:e.target?.getAttribute?.('data-testid')}),true)})}
 async function trusted(){const rows=await evaluate(()=>window.__autoTrusted||[]);assert.ok(rows.length);assert.ok(rows.every(r=>r.trusted),'only trusted native input events');fs.writeFileSync(path.join(run,'logs','trusted-input.json'),JSON.stringify(rows,null,2)+'\n');return rows.length}
 return{evaluate,until,chat,byId,exists,click,key,type,send,state,reply,screenshot,observe,trusted,sleep};
}
module.exports={createUi};
