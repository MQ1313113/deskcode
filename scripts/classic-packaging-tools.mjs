import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDmgTools } from './macdmg.mjs'
import { VERSION } from './stable-release-config.mjs'
export { VERSION } from './stable-release-config.mjs'
export const PRODUCT = 'DeskCode'
export const APP_ID = 'com.deskcode.app'
export const NSIS_GUID = '449b313d-1c20-4c5e-8cdd-2c697cb3c01e'
export const REFERENCE_CACHE = '/home/ubuntu/deskcode/.cache'
export function identity(pkg) {
  assert.equal(pkg.name, 'deskcode')
  assert.equal(pkg.version, VERSION)
  assert.equal(pkg.productName, PRODUCT)
  assert.equal(pkg.build.appId, APP_ID)
  assert.equal(pkg.build.productName, PRODUCT)
  assert.equal(pkg.build.executableName, PRODUCT)
  assert.equal(pkg.build.directories.output, `release/stable/${VERSION}`)
  assert.equal(pkg.build.mac.bundleVersion, VERSION)
  assert.equal(pkg.build.mac.bundleShortVersion, VERSION)
  assert.equal(pkg.build.nsis.guid, NSIS_GUID)
  assert.equal(pkg.build.nsis.shortcutName, PRODUCT)
  assert.equal(pkg.build.nsis.uninstallDisplayName, PRODUCT)
  assert.equal(pkg.build.nsis.oneClick, true)
  assert.equal(pkg.build.nsis.perMachine, false)
  assert.equal(pkg.build.nsis.allowElevation, false)
  assert.equal(pkg.build.nsis.runAfterFinish, true)
  assert.equal(pkg.build.win.signAndEditExecutable, true)
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false)
  assert.equal(pkg.build.publish, null)
  assert(!Object.keys(pkg.scripts).some(n => /publish/.test(n)))
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['jszip', 'mammoth', 'xlsx'])
}
export function dmgTools() {
  // Assert first: ensureDmgTools must never enter its download/build branch on shared cache.
  const path = join(REFERENCE_CACHE, 'libdmg-hfsplus-d6287b5afc2406b398de42f74eba432f2123b937/build')
  for (const file of ['hfs/hfsplus', 'dmg/dmg']) assert(existsSync(join(path, file)), '只读参考缓存缺少 DMG 工具')
  return ensureDmgTools(REFERENCE_CACHE)
}
export function signer() {
  const dir = join(REFERENCE_CACHE, 'rcodesign-0.29.0')
  const stem = 'apple-codesign-0.29.0-x86_64-unknown-linux-musl'
  const expected = 'dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002'
  assert.equal(createHash('sha256').update(readFileSync(join(dir, stem + '.tar.gz'))).digest('hex'), expected, '签名工具缓存压缩包摘要不符')
  const bin = join(dir, stem, 'rcodesign')
  assert(existsSync(bin), '缺少只读缓存签名工具')
  return bin
}
