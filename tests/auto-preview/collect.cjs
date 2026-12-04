#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const pkg=require('../../package.json');
const arg=process.argv[2];if(!arg||!path.isAbsolute(arg))throw new Error('Pass an absolute verification output directory');
const output=path.resolve(arg),roots=['/tmp/deskcode-auto-qa',path.resolve(__dirname,'../../..',`deskcode-${pkg.version}`)];
if(!roots.some(root=>output===root||output.startsWith(root+path.sep)))throw new Error('Output outside authorized verification roots');
fs.mkdirSync(output,{recursive:true});
const sourceRoot='/tmp/deskcode-auto-qa',modes=['cli','electron-official','electron-fixture'],results={};
for(const mode of modes){
 const run=process.env['DC_AUTO_EVIDENCE_'+mode.toUpperCase().replaceAll('-','_')]||fs.readFileSync(path.join(sourceRoot,'latest-'+mode+'.txt'),'utf8').trim();
 const dest=path.join(output,mode);fs.mkdirSync(dest,{recursive:true});
 for(const file of ['summary.json','manifest.json','isolation.json','build-sha256.json','version.json','dialogue.json','tool-allow.json','tool-deny.json','gateway.json','ipc-audit.json','exit.json','product-package-original.json'])if(fs.existsSync(path.join(run,file)))fs.copyFileSync(path.join(run,file),path.join(dest,file));
 fs.cpSync(path.join(run,'logs'),path.join(dest,'logs'),{recursive:true});
 results[mode]={source:run,...JSON.parse(fs.readFileSync(path.join(run,'summary.json')))};
}
const success=modes.every(m=>results[m].passed);
fs.writeFileSync(path.join(output,'matrix.json'),JSON.stringify({passed:success,created:new Date().toISOString(),results},null,2)+'\n');
const rows=[['独立官方 CLI 协议','cli','完整首条、同会话跟进、增量事件、真实 can_use_tool 允许/拒绝与实际文件副作用'],['真实产品 Electron + 官方 CLI','electron-official','空配置首页一键、完整 DOM 回复与跟进、聊天审批批准/拒绝、真实工具仅批准时执行'],['真实产品 Electron + 离线 fixture','electron-fixture','文本不可伪造卡片、跨任务及折叠项目强提醒、登录卡片显式开始/取消且不重放']];
const text=`# DeskCode 自动预览分层验证\n\n结果：**${success?'PASS':'存在失败，请查看矩阵'}**。生成时间：${new Date().toISOString()}。\n\n| 层级 | 结果 | 验证范围 |\n|---|---|---|\n${rows.map(([label,key,scope])=>`| ${label} | ${results[key].passed?'PASS':'FAIL'} | ${scope} |`).join('\n')}\n\n## 安全隔离\n\n每次运行独立空 HOME、XDG、userData、工作区。mount namespace 遮蔽真实 /home 和 /root，network namespace 仅启用 loopback，无外网路由；外网探针结果 ENETUNREACH。固定 SSE 网关仅绑定 127.0.0.1。认证标记仅为合成测试值，不读取真实账户、用户项目或凭证。\n\n## 证据与边界\n\n- 独立 CLI 版本见 cli/version.json；真实 UI 过程使用实际产品 out 的快照，主进程、preload、renderer 哈希见各 build-sha256.json。测试引导包装产品主入口，不代表 Mac/Windows 安装包已在其原生平台完成安装测试。\n- 两套 Electron 分别使用官方 CLI 和可控 fixture；不能将 fixture 结果冒充官方认证或实际模型能力。真实登录/OAuth/收费服务从未发生，本验证不证明真实登录成功。\n- UI 的输入、点击来自 Electron sendInputEvent，全部事件 isTrusted；未用 DOM click、伪 renderer 或注入回复。完整正文既检查 ChatState，又等待真实 React DOM 完整显示。\n- 官方真实工具命令只写本次临时工作目录的标记文件。批准前无文件；批准后有，拒绝无。网关请求、审批前/后状态、IPC 与截图均在分层 logs/。\n- 不复制任何 HOME/userData 凭证目录，不打包官方 CLI/Electron 执行文件。\n\n## 回放入口\n\n\`tests/auto-preview/run.cjs cli|electron-official|electron-fixture\`，以 DC_AUTO_CLI、DC_AUTO_ELECTRON、DC_AUTO_APP 传入绝对路径；测试脚本无固定安装版本路径或用户凭据。\n\n## 证据来源\n\n${modes.map(m=>`- ${m}: ${results[m].source}`).join('\n')}\n`;
fs.writeFileSync(path.join(output,'REPORT.md'),text);
const hashes=[];function hashTree(dir){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const f=path.join(dir,e.name);if(e.isDirectory())hashTree(f);else if(e.isFile()&&e.name!=='SHA256SUMS')hashes.push(crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')+'  '+path.relative(output,f))}}hashTree(output);fs.writeFileSync(path.join(output,'SHA256SUMS'),hashes.sort().join('\n')+'\n');console.log(output);if(!success)process.exitCode=1;
