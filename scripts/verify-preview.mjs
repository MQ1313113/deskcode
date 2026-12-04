#!/usr/bin/env node
// 在 Linux 构建机从最终两个安装器解包，再核对资源、架构、预览身份和依赖。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'), req=createRequire(join(root,'package.json'))
const {listPackage,extractFile}=req('@electron/asar'), {verifyPackage}=req('./build/pty-native.cjs')
const pkg=req('./package.json'), out=join(root,'release/preview'), work=mkdtempSync(join(tmpdir(),'deskcode-verify-preview-'))
const stem=`DeskCodePreview-${pkg.version}`, mac=`${stem}-mac-arm64.pkg`, win=`${stem}-win-x64-setup.exe`
const only=process.argv.slice(2)
if(only.length>1 || (only.length && !['--only=mac','--only=win'].includes(only[0])))throw new Error('仅支持 --only=mac 或 --only=win；不传则核验两个平台。')
const selected=only[0]==='--only=mac'?[mac]:only[0]==='--only=win'?[win]:[mac,win]
const run=(cmd,args,cwd=work)=>execFileSync(cmd,args,{cwd,encoding:'utf8',maxBuffer:4*1024*1024})
const forbidden=/@anthropic-ai\/|@modelcontextprotocol\/sdk|claude-agent-sdk|claude-code\/cli\.js|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|pathToClaudeCodeExecutable|CLAUDE_AGENT_SDK_CLIENT_APP|@openai\/agents|@ai-sdk\/|node_modules\/openai\//i
const digest=async path=>{const h=createHash('sha256');for await(const b of createReadStream(path)) h.update(b);return h.digest('hex')}
function inspectFiles(path,fn,prefix='') {for(const d of readdirSync(path,{withFileTypes:true})){const n=prefix+d.name;fn(n);if(d.isDirectory())inspectFiles(join(path,d.name),fn,n+'/')}}
function audit(dir,target){
  const asar=join(dir,'app.asar'); const entries=listPackage(asar).map(n=>n.replace(/^[/\\]/,''))
  assert(!entries.some(n=>forbidden.test(n)),'归档里发现不应存在的模型 SDK 或客户端')
  inspectFiles(dir,n=>assert(!forbidden.test(n),n))
  const manifest=JSON.parse(extractFile(asar,'package.json'));assert.equal(manifest.name,'deskcode-preview');assert.equal(manifest.version,pkg.version)
  assert.deepEqual(Object.keys(manifest.dependencies??{}).sort(),Object.keys(pkg.dependencies??{}).sort());assert(!forbidden.test(JSON.stringify(manifest.dependencies)))
  const built=entries.filter(n=>n.startsWith('out/')&&/\.(?:js|cjs|html|css)$/.test(n));assert(built.includes('out/main/index.js')&&built.includes('out/preload/index.js')&&built.includes('out/renderer/index.html'))
  for(const n of built){const bytes=extractFile(asar,n);assert.deepEqual(bytes,readFileSync(join(root,n)),`成品和本次构建不一致：${n}`);assert(!forbidden.test(bytes.toString()),`残留专用集成：${n}`)}
  assert(extractFile(asar,'out/main/index.js').toString().includes('desk:chat:send'),'缺少图形聊天桥接')
  assert(extractFile(asar,'out/main/index.js').toString().includes('DeskCodePreview'),'缺少预览数据标识')
  const native=join(dir,'node_modules/@lydell/node-pty-'+target);if(target==='darwin-arm64')assert(statSync(join(native,'prebuilds/darwin-arm64/spawn-helper')).mode & 0o111)
  verifyPackage(native,target);console.log(`${target}：最终安装负载含已验目标 PTY，应用与本次构建一致，未发现模型 SDK 或旧专用引擎。`)
}
function auditMac(){
  const md=join(work,'mac');mkdirSync(md);run('bsdtar',['-xf',join(out,mac)],md)
  const info=readFileSync(join(md,'DeskCode.pkg/PackageInfo'),'utf8');assert(info.includes('com.deskcode.preview.pkg')&&info.includes('./DeskCodePreview.app')&&!info.includes('com.deskcode.app'))
  assert(info.includes(`version="${pkg.build.mac.bundleVersion}"`));assert(info.includes(`CFBundleVersion="${pkg.build.mac.bundleVersion}"`));assert(info.includes('overwrite-permissions="true"'))
  const sc=join(md,'scripts');mkdirSync(sc);run('bsdtar',['-xf',join(md,'DeskCode.pkg/Scripts')],sc)
  const shell=['preinstall','postinstall'].map(s=>readFileSync(join(sc,s),'utf8')).join('\n');assert(!/com\.deskcode\.app|\/DeskCode\.app|pkill|rm -rf/.test(shell));assert(shell.includes('/Applications/DeskCodePreview.app'))
  run('bsdtar',['-xf',join(md,'DeskCode.pkg/Payload')],md);const app=join(md,'DeskCodePreview.app/Contents');assert(existsSync(join(app,'_CodeSignature/CodeResources')));assert(!existsSync(join(md,'DeskCode.app')));assert(readFileSync(join(app,'Info.plist'),'utf8').includes('<string>com.deskcode.preview</string>'));audit(join(app,'Resources'),'darwin-arm64')
}
function auditWin(){
  const wd=join(work,'win');mkdirSync(wd);run('7z',['e','-y',`-o${wd}`,join(out,win),'$PLUGINSDIR/app-64.7z']);run('7z',['x','-y',`-o${wd}`,join(wd,'app-64.7z')]);assert(existsSync(join(wd,'DeskCodePreview.exe'))&&!existsSync(join(wd,'DeskCode.exe')));audit(join(wd,'resources'),'win32-x64')
}
try{
  const sums=readFileSync(join(out,'SHA256SUMS.txt'),'utf8').trim().split('\n').map(l=>l.trim().split(/\s+/));assert(sums.every(s=>s.length===2&&[mac,win].includes(s[1])));if(!only.length)assert.deepEqual(sums.map(s=>s[1]).sort(),[mac,win].sort())
  for(const file of selected){const rows=sums.filter(s=>s[1]===file);assert.equal(rows.length,1);assert.equal(await digest(join(out,file)),rows[0][0]);if(file===mac)auditMac();else auditWin()}
  console.log('所选安装器的独立标识、目标文件名及 SHA-256 摘要通过；未发布。')
}finally{rmSync(work,{recursive:true,force:true})}
