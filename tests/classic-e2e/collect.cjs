#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path');
const base='/tmp/dc-classic',read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const modes={},errors=[];
for(const mode of ['cli','official','fixture']){
 try{
  const run=fs.readFileSync(path.join(base,'latest-'+mode+'.txt'),'utf8').trim(),summary=read(path.join(run,'summary.json')),exit=read(path.join(run,'exit.json'));
  const row={run,passed:summary.passed===true&&exit.code===0,summary,exit};
  if(mode!=='cli'){
   row.restart=read(path.join(run,'restart-summary.json'));row.integrity=read(path.join(run,'snapshot-integrity.json'));row.passed&&=row.restart.passed===true&&row.integrity.unchanged===true;
   row.screenshots=fs.readdirSync(path.join(run,'logs')).filter(n=>n.endsWith('.png')).map(n=>path.join(run,'logs',n));
   row.trusted={};for(const phase of ['main','restart']){const events=read(path.join(run,'logs','trusted-'+phase+'.json'));row.trusted[phase]={count:events.length,allTrusted:events.every(e=>e.trusted)}}
  }
  modes[mode]=row;if(!row.passed)errors.push(mode+' 未通过');
 }catch(e){errors.push(mode+' 证据缺失或不可读：'+e.message)}
}
const result={passed:errors.length===0,created:new Date().toISOString(),scope:'Linux 真实 Electron 经典 UI＋自写传输＋官方 CLI 2.1.335＋仅回环固定响应；可选夹具单独标识',realAuthentication:false,realCredentials:false,paidApiCalls:false,modes,errors};
fs.writeFileSync(path.join(base,'e2e-results.json'),JSON.stringify(result,null,2)+'\n');
fs.writeFileSync(path.join(base,'e2e.done'),result.passed?'pass\n':'fail\n');
fs.appendFileSync(path.join(base,'e2e-status.md'),`\n## 最终汇总：${result.passed?'通过':'失败'}\n\n官方 UI：${modes.official?.run||'无'}\n独立 CLI：${modes.cli?.run||'无'}\n可选夹具：${modes.fixture?.run||'无'}\n完整证据：/tmp/dc-classic/e2e-results.json\n完成标记：/tmp/dc-classic/e2e.done（${result.passed?'pass':'fail'}）\n${errors.join('\n')}\n`);
console.log(JSON.stringify({passed:result.passed,runs:Object.fromEntries(Object.entries(modes).map(([k,v])=>[k,{run:v.run,passed:v.passed,trusted:v.trusted,screenshots:v.screenshots?.length}])),errors},null,2));
process.exitCode=result.passed?0:1;
