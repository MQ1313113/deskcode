#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
const mode=process.argv[2]||'official';
if(!['cli','official','fixture'].includes(mode))throw new Error('用法：node tests/classic-e2e/run.cjs cli|official|fixture');
const base='/tmp/dc-classic',root=path.resolve(__dirname,'../..');fs.mkdirSync(path.join(base,'runs'),{recursive:true});
if(mode!=='cli'&&!fs.existsSync(path.join(base,'build.ready')))throw new Error('尚无 /tmp/dc-classic/build.ready；禁止测试架构自行构建共享 out');
const cli=process.env.DC_CLASSIC_CLI||'/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude';
const deps=process.env.DC_CLASSIC_DEPS||'/home/ubuntu/deskcode/node_modules';
const product=process.env.DC_CLASSIC_APP||root;
const run=fs.mkdtempSync(path.join(base,'runs',mode+'-'));
for(const d of ['home','work','logs','bin','harness','xdg-config','xdg-cache','xdg-data','xdg-runtime','userData','chromium','runtime-deps','app'])fs.mkdirSync(path.join(run,d));
fs.chmodSync(path.join(run,'xdg-runtime'),0o700);fs.cpSync(__dirname,path.join(run,'harness'),{recursive:true});
const hashTree=(dir,prefix='',out={})=>{for(const e of fs.readdirSync(dir,{withFileTypes:true})){const rel=path.join(prefix,e.name),p=path.join(dir,e.name);if(e.isDirectory())hashTree(p,rel,out);else if(e.isFile())out[rel]=crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}return out};
if(mode!=='cli'){
 for(const name of ['out','package.json','resources'])if(fs.existsSync(path.join(product,name)))fs.cpSync(path.join(product,name),path.join(run,'app',name),{recursive:true});
 if(!fs.existsSync(path.join(run,'app','out','main','index.js')))throw new Error('冻结产品没有 out/main/index.js');
 fs.writeFileSync(path.join(run,'build-sha256.json'),JSON.stringify(hashTree(path.join(run,'app')),null,2)+'\n');
 fs.mkdirSync(path.join(run,'app','node_modules'));
 // 仅新建测试启动包；产品快照 package.json 及 out 保持逐字不变。
 fs.writeFileSync(path.join(run,'harness','package.json'),JSON.stringify({name:'classic-e2e-launcher',version:JSON.parse(fs.readFileSync(path.join(product,'package.json'))).version,main:'electron-probe.cjs'}));
}
fs.writeFileSync(path.join(run,'manifest.json'),JSON.stringify({mode,run,product,created:new Date().toISOString(),cli:mode==='fixture'?'自写合成协议夹具':fs.realpathSync(cli),realCredentials:false,realAuthentication:false,paidApiCalls:false,network:'unshare：仅回环',productSnapshotUnmodified:true},null,2)+'\n');
fs.writeFileSync(path.join(base,'latest-'+mode+'.txt'),run+'\n');
for(const name of ['node',...(mode==='fixture'?[]:['claude'])])fs.closeSync(fs.openSync(path.join(run,'bin',name),'w'));
if(mode==='fixture'){fs.copyFileSync(path.join(run,'harness','fixture-cli.cjs'),path.join(run,'bin','claude'));fs.chmodSync(path.join(run,'bin','claude'),0o755)}
fs.writeFileSync(path.join(run,'bin','clean-shell'),'#!/bin/sh\nprintf "__DESKCODE_ENV_BEGIN__\\n"\nenv\n',{mode:0o755});
const script=`set -eu
mount --make-rprivate /
mount --bind "$NODE" "$RUN/bin/node"; mount -o remount,bind,ro "$RUN/bin/node"
${mode==='fixture'?'':'mount --bind "$CLI" "$RUN/bin/claude"; mount -o remount,bind,ro "$RUN/bin/claude"'}
${mode==='cli'?'':'mount --bind "$DEPS" "$RUN/runtime-deps"; mount -o remount,bind,ro "$RUN/runtime-deps"; mount --bind "$DEPS" "$RUN/app/node_modules"; mount -o remount,bind,ro "$RUN/app/node_modules"'}
mount -t tmpfs -o mode=755 tmpfs /home
mount -t tmpfs -o mode=700 tmpfs /root
for d in /etc/claude-code /run/user; do if [ -d "$d" ]; then mount -t tmpfs -o mode=755 tmpfs "$d"; fi; done
ip link set lo up
cd "$RUN/work"
if [ "$MODE" = cli ]; then exec "$RUN/bin/node" "$RUN/harness/cli-probe.cjs"; fi
exec /bin/bash "$RUN/harness/launch-electron.sh"
`;
fs.writeFileSync(path.join(run,'isolate.sh'),script);
const env={NODE:fs.realpathSync(process.execPath),RUN:run,MODE:mode,CLI:cli,DEPS:fs.realpathSync(deps),HOME:path.join(run,'home'),USER:'classic-e2e',LOGNAME:'classic-e2e',PATH:path.join(run,'bin')+':/usr/bin:/bin',SHELL:path.join(run,'bin','clean-shell'),LANG:'C.UTF-8',LC_ALL:'C.UTF-8',TERM:'xterm-256color',TMPDIR:run,CLAUDE_CONFIG_DIR:path.join(run,'home','.claude'),XDG_CONFIG_HOME:path.join(run,'xdg-config'),XDG_CACHE_HOME:path.join(run,'xdg-cache'),XDG_DATA_HOME:path.join(run,'xdg-data'),XDG_RUNTIME_DIR:path.join(run,'xdg-runtime'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',ELECTRON_DISABLE_SECURITY_WARNINGS:'true'};
console.log('证据目录',run);const log=fs.openSync(path.join(run,'logs','console.txt'),'w');
const p=cp.spawn('/usr/bin/unshare',['-Urnmpf','--mount-proc','/bin/sh',path.join(run,'isolate.sh')],{env,stdio:['ignore','pipe','pipe']});
const watchdog=setTimeout(()=>p.kill('SIGKILL'),mode==='cli'?110000:300000);
for(const s of[p.stdout,p.stderr])s.on('data',b=>{fs.writeSync(log,b);process.stdout.write(b)});
p.on('exit',(code,signal)=>{clearTimeout(watchdog);fs.closeSync(log);let unchanged=true;if(mode!=='cli'){const before=JSON.parse(fs.readFileSync(path.join(run,'build-sha256.json'))),after=hashTree(path.join(run,'app'));unchanged=JSON.stringify(before)===JSON.stringify(after);fs.writeFileSync(path.join(run,'snapshot-integrity.json'),JSON.stringify({unchanged},null,2)+'\n')}fs.writeFileSync(path.join(run,'exit.json'),JSON.stringify({code,signal,snapshotUnchanged:unchanged})+'\n');process.exitCode=unchanged?(code??1):1;console.log('证据完成',run)});
