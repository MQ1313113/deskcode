// 只读合成会话和临时主目录，不读取本机终端数据、配置或网络。
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), Module = require('node:module')
let ts = require('typescript')
if (!ts.transpileModule) ts = require(require.resolve('typescript', { paths: [require('node:child_process').execFileSync('npm',['root','-g'],{encoding:'utf8'}).trim()] }))
const root = path.resolve(__dirname, '../..'), home = fs.mkdtempSync(path.join(os.tmpdir(), 'classic-integration-'))
const entries = new Map(), reads = []
const stubs = { 'electron': {}, './oplog': {}, './folders': {mapMoved: x=>x}, './classicHistory': { listDeskSessions:()=>Array.from(entries.values(),e=>e.info), getDeskSessionMessages:(id,scope)=>{const e=entries.get(id);assert.equal(scope.dir,e.info.cwd); reads.push(id);return e.messages} } }
const cache = Object.create(null)
function load(file) {
  if (cache[file]) return cache[file].exports
  const mod = new Module(file); cache[file] = mod
  mod.require = name => Object.hasOwn(stubs,name) ? stubs[name] : name.startsWith('@shared/') ? load(path.join(root,'src/shared',name.slice(8)+'.ts')) : name.startsWith('.') ? load(path.join(path.dirname(file),name+'.ts')) : require(name)
  mod._compile(ts.transpileModule(fs.readFileSync(file,'utf8'), {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,file)
  return mod.exports
}
const main = name=>load(path.join(root,'src/main',name+'.ts'))
after(()=>fs.rmSync(home,{recursive:true,force:true}))
test('工作区只在请求时创建；先前已有的普通目录不获得自动信任标记',()=>{
 const {ensureClassicWorkspace}=main('classicWorkspace'); const dir=path.join(home,'新用户');fs.mkdirSync(dir)
 assert.deepEqual(fs.readdirSync(dir),[]);const a=ensureClassicWorkspace(dir);assert.equal(a.created,true);assert.deepEqual(fs.readdirSync(a.path),[])
 fs.writeFileSync(path.join(a.path,'保留'),'原文');assert.deepEqual(ensureClassicWorkspace(dir),{path:a.path,created:false});assert.equal(fs.readFileSync(path.join(a.path,'保留'),'utf8'),'原文')
})
test('同名文件或链接不会被当作默认工作区',()=>{
 const {ensureClassicWorkspace}=main('classicWorkspace');const dir=path.join(home,'链接用户');fs.mkdirSync(dir);const p=path.join(dir,'DeskCode 经典工作区');fs.writeFileSync(p,'');assert.throws(()=>ensureClassicWorkspace(dir));fs.unlinkSync(p);fs.symlinkSync(home,p,'dir');assert.throws(()=>ensureClassicWorkspace(dir))
})
test('手动检查只接受带本版真实名称附件的公开经典预览，按语义版本排序',()=>{
 const {classicUpdates}=main('classicUpdates');const r=(v,changes={})=>({tag_name:'v'+v,prerelease:true,draft:false,html_url:'https://example.invalid',assets:[{name:`DeskCodeClassicPreview-${v}-mac-arm64.dmg`,state:'uploaded'}],...changes});const rows=[r('0.4.2-preview.2'),r('0.4.2-preview.10'),r('0.5.0-preview.1',{draft:true}),r('0.9.0-preview.1',{assets:[{name:'DeskCodePreview.dmg',state:'uploaded'}]}),r('0.9.0',{prerelease:false}),r('0.9.1-preview.2',{assets:[]})]; const got=classicUpdates(rows,'0.4.2-preview.1');assert.equal(got.version,'0.4.2-preview.10');assert.equal(got.pageUrl,'https://github.com/MQ1313113/deskcode/releases/tag/v0.4.2-preview.10');assert.equal(classicUpdates(rows,got.version),undefined)
})
test('搜索只取本应用登记且 cwd 对应的记录；删除、重命名和新消息均使缓存更新',async()=>{
 const {search}=main('search');const id='a';const e={info:{sessionId:id,cwd:home,lastModified:10,messageCount:1},messages:[{type:'user',uuid:'u',message:{content:'蓝色纸箱'}}]};entries.set(id,e);const q=text=>search({q:text,kind:'all'});assert.equal((await q('蓝色纸箱')).counts.u,1);assert.deepEqual(reads,[id]);await q('不存在');assert.deepEqual(reads,[id]);e.messages.push({type:'assistant',uuid:'a',message:{content:[{type:'text',text:'纸箱已登记'}]}});e.info.lastModified++;e.info.messageCount++;assert.equal((await q('已登记')).counts.a,1);e.info.lastModified++;e.info.customTitle='手动标题';assert.equal((await q('手动标题')).counts.task,1);entries.delete(id);assert.deepEqual((await q('纸箱')).hits,[])
})
