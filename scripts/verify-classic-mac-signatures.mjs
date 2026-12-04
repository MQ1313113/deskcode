#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRODUCT } from './classic-packaging-tools.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const app = resolve(process.argv[2] || '')
assert(app.endsWith(`/${PRODUCT}.app`), '只能检查正式 DeskCode.app')
const reportFile = process.argv.find(a => a.startsWith('--report='))?.slice(9)
const files = [], seals = []
const run = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
function visit(abs, rel = '') {
  const st = lstatSync(abs)
  if (st.isSymbolicLink()) return
  assert(!(st.mode & 0o7022), `特殊权限或普通用户可写：${rel}`)
  if (st.isDirectory()) {
    assert.equal(st.mode & 0o055, 0o055, `目录不可遍历：${rel}`)
    for (const name of readdirSync(abs).sort()) visit(join(abs, name), rel ? rel + '/' + name : name)
    return
  }
  assert(st.isFile() && (st.mode & 0o044) === 0o044, `不可读文件：${rel}`)
  if (rel.endsWith('/_CodeSignature/CodeResources')) seals.push(rel)
  const bytes = readFileSync(abs)
  if (bytes.length < 8) return
  const magic = bytes.readUInt32BE(0)
  if (![0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcafebabf].includes(magic)) return
  const arches = []
  if (magic === 0xcffaedfe) arches.push(bytes.readUInt32LE(4))
  else if (magic === 0xfeedfacf) arches.push(bytes.readUInt32BE(4))
  else {
    const n = bytes.readUInt32BE(4), stride = magic === 0xcafebabf ? 32 : 20
    assert(n > 0 && n <= 8, `无效 Fat Mach-O：${rel}`)
    for (let i = 0; i < n; i++) arches.push(bytes.readUInt32BE(8 + i * stride))
  }
  assert(arches.every(n => n === 0x0100000c), `混入非 arm64 架构：${rel}`)
  if (rel.includes('/MacOS/')) assert.equal(st.mode & 0o111, 0o111, `Mac 主程序/Helper 不可执行：${rel}`)
  if (process.platform === 'darwin') run('/usr/bin/codesign', ['--verify', '--strict', abs])
  files.push({ path: rel, architectures: ['arm64'], signature: 'PASS', mode: (st.mode & 0o7777).toString(8) })
}
visit(app)
assert(files.length >= 10, 'Electron Mach-O 文件集合不完整')
assert(seals.includes('Contents/_CodeSignature/CodeResources'), '缺少主 app 资源封印')
// rcodesign 0.29 verify 将 ad-hoc 的空 CMS 误报为错误；不屏蔽该错误，改为独立逐页/槽位证明。
const codeReport = JSON.parse(run('python3', [join(root, 'scripts/classic_macho.py'), app]))
assert.equal(codeReport.machO.length, files.length)
const sealReport = JSON.parse(run('python3', [join(root, 'scripts/verify-classic-mac-seals.py'), app]))
if (process.platform === 'darwin') run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
const report = { status: 'PASS', product: PRODUCT, signing: 'ad-hoc（非 Developer ID、公证）', machOCount: files.length, codeResourceSeals: seals.length, permissions: '所有普通文件只读可读、目录可遍历、MachOS 主程序可执行，无组/其他用户写权限', files, codeDirectories: codeReport, resourceSeals: sealReport, limitation: 'Linux 独立验证所有 Mach-O 的 CodeDirectory 页面/特殊槽及资源封印；不是 Apple trust policy，不代表实际 macOS Gatekeeper、挂载或启动通过。' }
if (reportFile) writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n')
console.log(`PASS：${files.length} 个 arm64 Mach-O 签名、${seals.length} 个资源封印与完整权限。`)
