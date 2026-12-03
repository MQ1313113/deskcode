import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import JSZip from 'jszip'
import { validateZip } from '../../src/main/safeZip.ts'
const limits = { entries: 20000, total: 2 * 1024 * 1024 * 1024, entry: 512 * 1024 * 1024, symlinks: true }
async function archive(entries) {
  const zip = new JSZip()
  for (const [name, contents, mode] of entries) zip.file(name, contents, { unixPermissions: mode || 0o100644 })
  return zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX', compression: 'DEFLATE' })
}
const good = await archive([['DeskCode.app/Contents/Resources/app.asar', 'safe'], ['DeskCode.app/Contents/MacOS/DeskCode', 'safe', 0o100755]])
await validateZip(good, limits)
console.log('PASS valid regular app archive')
await assert.rejects(() => validateZip(good, { ...limits, total: 1 }), /安全预算/)
console.log('PASS expansion budget')
const traversal = await archive([['../escape', 'unsafe']])
await assert.rejects(() => validateZip(traversal, limits), /不安全/)
console.log('PASS path traversal')
const mismatch = Buffer.from(good)
mismatch[mismatch.indexOf(Buffer.from('DeskCode.app'))] = 0x58
await assert.rejects(() => validateZip(mismatch, limits), /本地头与目录不一致/)
console.log('PASS local-header / central-directory mismatch')
const outLink = await archive([['link', '../escape', 0o120777]])
await assert.rejects(() => validateZip(outLink, limits), /越过/)
console.log('PASS symlink escape')
const ancestorLink = await archive([['link', 'safe', 0o120777], ['link/child', 'unsafe']])
await assert.rejects(() => validateZip(ancestorLink, limits), /重复|符号链接目录/)
console.log('PASS file through symlink parent')
const loop = await archive([['a', 'b', 0o120777], ['b', 'a', 0o120777]])
await assert.rejects(() => validateZip(loop, limits), /循环/)
console.log('PASS symlink cycle')
const macLinks = await archive([['Framework/Versions/A/file', 'safe'], ['Framework/Versions/Current', 'A', 0o120777], ['Framework/file', 'Versions/Current/file', 0o120777]])
await validateZip(macLinks, limits)
console.log('PASS normal macOS Framework aliases')
for (const file of process.argv.slice(2)) {
  await validateZip(readFileSync(resolve(file)), limits)
  console.log('PASS compatible release archive: ' + file)
}
