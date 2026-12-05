#!/usr/bin/env node
// 只读准备检查：不创建目录、不 build、不下载、不清理、不发布。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { identity, dmgTools, signer } from './classic-packaging-tools.mjs'
import { ROOT, PACKAGE, VERSION, RELEASE_WORK, DELIVERY, PACKAGING_FREE_BYTES } from './stable-release-config.mjs'
const failures = []
const check = (name, action) => { try { action(); console.log(`PASS ${name}`) } catch (e) { failures.push(name); console.error(`FAIL ${name}: ${e.message}`) } }
assert.equal(process.argv.length, 2, 'prepare-stable 不接受打包或发布参数')
check('稳定版身份与锁文件根版本', () => {
  identity(PACKAGE)
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'))
  assert.equal(lock.version, VERSION); assert.equal(lock.packages[''].version, VERSION)
  assert.deepEqual(lock.packages[''].dependencies, PACKAGE.dependencies)
  assert.deepEqual(lock.packages[''].devDependencies, PACKAGE.devDependencies)
})
check('Node 原生 TypeScript 转换供旧版验收使用', () => assert.equal(typeof stripTypeScriptTypes, 'function', '请使用 Node 22.23.4 或支持 stripTypeScriptTypes 的 Node'))
check('本工作树构建依赖', () => { for (const name of ['electron-builder/cli.js', 'electron/dist/electron', 'typescript/bin/tsc', '@electron/asar/package.json', 'resedit/package.json', '@babel/parser/package.json']) assert(existsSync(join(ROOT, 'node_modules', name)), `缺少 ${name}`) })
const bins = process.platform === 'linux' ? ['git', 'python3', 'zip', 'unzip', '7z', 'wine', 'x86_64-w64-mingw32-gcc', 'x86_64-w64-mingw32-objdump'] : ['git', 'python3', 'zip', 'unzip', '7z']
for (const bin of bins) check(`工具 ${bin}`, () => assert.equal(spawnSync('sh', ['-c', 'command -v "$1"', 'sh', bin], { encoding: 'utf8' }).status, 0))
check('历史源码引用', () => { for (const ref of ['v0.3.7', 'v0.4.0', '5064634']) assert.equal(spawnSync('git', ['cat-file', '-e', `${ref}:package.json`], { cwd: ROOT }).status, 0, `缺少 ${ref}`) })
check('旧正式版只读附件', () => { for (const version of ['0.3.7', '0.4.0', '0.4.2']) assert(existsSync(join(ROOT, '..', `deskcode-${version}`, `DeskCode-${version}-win-x64.zip`)), `缺少 ${version} 历史 ZIP`) })
if (process.platform === 'linux') {
  check('只读 Linux DMG 与签名缓存', () => { dmgTools(); signer() })
  check('DMG 布局 Python 模块', () => {
    const python = process.env.DESKCODE_LAYOUT_PYTHON || (existsSync('/tmp/dmgpy/bin/python') ? '/tmp/dmgpy/bin/python' : 'python3')
    assert.equal(spawnSync(python, ['-c', 'import ds_store, mac_alias']).status, 0, '布局解释器必须可导入 ds_store、mac_alias')
  })
}
check(`完整串行打包可用磁盘（至少 ${PACKAGING_FREE_BYTES / 1024 ** 3} GiB）`, () => {
  for (const path of [ROOT, '/tmp']) { const s = statfsSync(path); const free = s.bavail * s.bsize; console.log(`${path}: ${(free / 1024 ** 3).toFixed(2)} GiB 可用`); assert(free >= PACKAGING_FREE_BYTES, '空间不足；请由主代理获授权后扩容或选择足够空间的构建环境，不自动清理') }
})
console.log(`版本 ${VERSION}；许可目录 ${RELEASE_WORK}；本地交付 ${DELIVERY}；未执行生产构建或打包。`)
process.exitCode = failures.length ? 1 : 0
