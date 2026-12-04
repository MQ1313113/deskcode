'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '../..')
const compiled = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-quick-compile-'))
execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2022', '--module', 'Node16', '--moduleResolution', 'Node16', '--skipLibCheck', '--strict', '--types', 'node', '--outDir', compiled, 'src/main/workbenchStore.ts'], {cwd: root})
const compiledStore = fs.readFileSync(path.join(compiled, 'main/workbenchStore.js'), 'utf8')
fs.rmSync(compiled, {recursive:true, force:true})
function fixture(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-quick-home-'))
  try {
    const userData = path.join(home, '测试数据')
    const mod = {exports:{}}
    vm.runInNewContext(compiledStore, {exports: mod.exports, Buffer, require(id) {
      if (id === 'electron') return {app:{getPath: () => userData, getVersion: () => 'test'}}
      if (id === 'node:os') return {...os, homedir: () => home}
      return require(id)
    }})
    const open = () => new mod.exports.WorkbenchStore()
    fn(open(), open, home)
  } finally { fs.rmSync(home, {recursive:true, force:true}) }
}
test('打开首页不创建目录；明确发送才建任务，各自独立，重开记录仍在', () => fixture((s, open, home) => {
  const dir = path.join(home, 'DeskCode 工作区'); assert.equal(fs.existsSync(dir), false)
  s.quickTask('测试首轮'); s.quickTask('独立的另一条任务'); const data=s.list()
  assert.equal(data.projects.length,1);assert.equal(data.projects[0].path,dir);assert.equal(data.tasks.length,2)
  const [a,b]=data.tasks.map(t=>s.taskDirectory(t.id));assert.notEqual(a,b);assert.equal(path.dirname(a),dir);assert.equal(path.dirname(b),dir)
  fs.writeFileSync(path.join(a,'记录.md'),'样例');assert.equal(fs.existsSync(path.join(b,'记录.md')),false)
  assert.equal(JSON.stringify(open().list()),JSON.stringify(data))
}))
test('默认目录为链接时不写到链接目标，包括非预览项目', () => fixture((s,_,home) => {
  const target=path.join(home, '原项目');fs.mkdirSync(target)
  fs.symlinkSync(target,path.join(home,'DeskCode 工作区'),'dir')
  assert.throws(()=>s.quickTask('禁止误写'), /普通目录/);assert.deepEqual(fs.readdirSync(target),[]);assert.equal(s.list().tasks.length,0)
}))
test('既有项目不被选为默认目录，非法名称也不会产生任务', () => fixture((s,_,home) => {
  const other=path.join(home,'旧项目');fs.mkdirSync(other);s.addProject(other)
  assert.throws(()=>s.quickTask('a\nb'), /名称/);assert.equal(fs.existsSync(path.join(home,'DeskCode 工作区')),false)
  const {id}=s.quickTask('无需配置');assert.notEqual(s.getTask(id).projectId,s.list().projects[0].id);assert.deepEqual(fs.readdirSync(other),[])
}))
