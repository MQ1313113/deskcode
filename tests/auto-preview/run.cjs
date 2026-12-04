#!/usr/bin/env node
'use strict';
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto');
const mode=process.argv[2]||'cli';
if(!['cli','electron-official','electron-fixture'].includes(mode))throw new Error('mode: cli | electron-official | electron-fixture');
const base='/tmp/deskcode-auto-qa';fs.mkdirSync(path.join(base,'runs'),{recursive:true});
const run=fs.mkdtempSync(path.join(base,'runs',`${mode}-${Date.now()}-`));
for(const d of ['home','work','logs','bin','harness','xdg-config','xdg-cache','xdg-data','xdg-runtime','userData','chromium','runtime-deps','app'])fs.mkdirSync(path.join(run,d));
fs.chmodSync(path.join(run,'xdg-runtime'),0o700);fs.cpSync(__dirname,path.join(run,'harness'),{recursive:true});
const cli=mode==='electron-fixture'?undefined:process.env.DC_AUTO_CLI;
if(mode!=='electron-fixture'&&!cli)throw new Error('Set DC_AUTO_CLI to official CLI executable');
const electron=process.env.DC_AUTO_ELECTRON,app=process.env.DC_AUTO_APP;
if(mode!=='cli'&&(!electron||!app))throw new Error('Set DC_AUTO_ELECTRON and DC_AUTO_APP (built product root)');
const hashes={};
function hashTree(dir,prefix=''){for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const name=path.join(prefix,entry.name),file=path.join(dir,entry.name);if(entry.isDirectory())hashTree(file,name);else if(entry.isFile())hashes[name]=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')}}
if(mode!=='cli'){
 for(const name of ['out','package.json','resources'])if(fs.existsSync(path.join(app,name)))fs.cpSync(path.join(app,name),path.join(run,'app',name),{recursive:true});
 fs.mkdirSync(path.join(run,'app','node_modules'));hashTree(path.join(run,'app'));fs.writeFileSync(path.join(run,'build-sha256.json'),JSON.stringify(hashes,null,2)+'\n');
 const packageFile=path.join(run,'app','package.json'),metadata=JSON.parse(fs.readFileSync(packageFile));
 fs.writeFileSync(path.join(run,'product-package-original.json'),JSON.stringify(metadata,null,2)+'\n');
 metadata.main='../harness/electron-probe.cjs';fs.writeFileSync(packageFile,JSON.stringify(metadata,null,2)+'\n');
}
const manifest={mode,run,created:new Date().toISOString(),cli:cli?fs.realpathSync(cli):'fixture',electron:electron?fs.realpathSync(electron):null,app:app?fs.realpathSync(app):null,buildSnapshot:true,realCredentials:false,realAuthentication:false};
fs.writeFileSync(path.join(run,'manifest.json'),JSON.stringify(manifest,null,2)+'\n');fs.writeFileSync(path.join(base,'latest-'+mode+'.txt'),run+'\n');
const script=`set -eu
mount --make-rprivate /
mount --bind "$NODE" "$RUN/bin/node"; mount -o remount,bind,ro "$RUN/bin/node"
${cli?'mount --bind "$CLI" "$RUN/bin/claude"; mount -o remount,bind,ro "$RUN/bin/claude"':''}
${mode!=='cli'?'mount --bind "$DEPS" "$RUN/runtime-deps"; mount -o remount,bind,ro "$RUN/runtime-deps"; mount --bind "$DEPS" "$RUN/app/node_modules"; mount -o remount,bind,ro "$RUN/app/node_modules"':''}
mount -t tmpfs -o mode=755 tmpfs /home
mount -t tmpfs -o mode=700 tmpfs /root
for d in /etc/claude-code /run/user; do if [ -d "$d" ]; then mount -t tmpfs -o mode=755 tmpfs "$d"; fi; done
ip link set lo up
cd "$RUN/work"
if [ "$MODE" = cli ]; then exec "$RUN/bin/node" "$RUN/harness/cli-probe.cjs"; fi
exec /bin/bash "$RUN/harness/launch-electron.sh"
`;
fs.writeFileSync(path.join(run,'isolate.sh'),script);fs.closeSync(fs.openSync(path.join(run,'bin','node'),'w'));
if(cli)fs.closeSync(fs.openSync(path.join(run,'bin','claude'),'w'));
if(mode==='electron-fixture'){fs.copyFileSync(path.join(run,'harness','fixture-cli.cjs'),path.join(run,'bin','claude'));fs.chmodSync(path.join(run,'bin','claude'),0o755)}
const env={NODE:fs.realpathSync(process.execPath),RUN:run,MODE:mode,CLI:cli||'',DEPS:electron?path.dirname(path.dirname(path.dirname(fs.realpathSync(electron)))):'',HOME:path.join(run,'home'),USER:'auto-preview',LOGNAME:'auto-preview',PATH:path.join(run,'bin')+':/usr/bin:/bin',LANG:'C.UTF-8',LC_ALL:'C.UTF-8',TERM:'xterm-256color',TMPDIR:run,CLAUDE_CONFIG_DIR:path.join(run,'home','.claude'),XDG_CONFIG_HOME:path.join(run,'xdg-config'),XDG_CACHE_HOME:path.join(run,'xdg-cache'),XDG_DATA_HOME:path.join(run,'xdg-data'),XDG_RUNTIME_DIR:path.join(run,'xdg-runtime'),DC_AUTO_SCENARIO:process.env.DC_AUTO_SCENARIO||'',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',ELECTRON_DISABLE_SECURITY_WARNINGS:'true'};
console.log('RUN',run);const log=fs.openSync(path.join(run,'logs','console.txt'),'w');
const p=cp.spawn('/usr/bin/unshare',['-Urnmpf','--mount-proc','/bin/sh',path.join(run,'isolate.sh')],{env,stdio:['ignore','pipe','pipe']});
for(const stream of[p.stdout,p.stderr])stream.on('data',b=>{fs.writeSync(log,b);process.stdout.write(b)});
p.on('exit',(code,signal)=>{fs.closeSync(log);fs.writeFileSync(path.join(run,'exit.json'),JSON.stringify({code,signal})+'\n');process.exitCode=code??1;console.log('EVIDENCE',run)});
