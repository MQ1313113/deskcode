import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDmgTools } from './macdmg.mjs'
export const PRODUCT = 'DeskCodeClassicPreview'
export const VERSION = '0.4.2-preview.1'
export const APP_ID = 'com.deskcode.classicpreview'
export const NSIS_GUID = '8fb7ca35-cbe3-4e1b-97ad-13c5eb8ef421'
export const REFERENCE_CACHE = '/home/ubuntu/deskcode/.cache'
export function identity(pkg) {
  assert.equal(pkg.name, 'deskcode-classic-preview')
  assert.equal(pkg.version, VERSION)
  assert.equal(pkg.productName, PRODUCT)
  assert.equal(pkg.build.appId, APP_ID)
  assert.equal(pkg.build.productName, PRODUCT)
  assert.equal(pkg.build.executableName, PRODUCT)
  assert.equal(pkg.build.mac.bundleVersion, '402.1')
  assert.equal(pkg.build.mac.bundleShortVersion, '0.4.2')
  assert.equal(pkg.build.nsis.guid, NSIS_GUID)
  assert(pkg.build.nsis.shortcutName.startsWith(PRODUCT))
  assert(pkg.build.nsis.uninstallDisplayName.startsWith(PRODUCT))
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
