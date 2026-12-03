'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { packTarget, verifyPackage, verifyMachO } = require('../../build/pty-native.cjs')

test('actual win32-x64 and darwin-arm64 native packages are target-correct and live outside ASAR', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'deskcode-pty-pack-'))
  for (const [platform, arch, target] of [['win32', 1, 'win32-x64'], ['darwin', 3, 'darwin-arm64']]) {
    const appOutDir = path.join(work, target)
    const native = await packTarget({ electronPlatformName: platform, arch, appOutDir, packager: { appInfo: { productFilename: 'DeskCode' } } })
    assert.ok(!native.destination.includes('.asar'))
    assert.equal(native.target, target)
    const report = verifyPackage(native.destination, target)
    if (platform === 'darwin') {
      const helper = path.join(native.destination, 'prebuilds', target, 'spawn-helper')
      assert.equal(fs.statSync(helper).mode & 0o777, 0o755)
      assert.ok(report['spawn-helper'].signedPages > 0)
      assert.ok(report['pty.node'].signedPages > 0)
      const original = fs.readFileSync(helper)
      const changed = Buffer.from(original); changed[4096] ^= 1
      fs.writeFileSync(helper, changed)
      assert.throws(() => verifyMachO(helper), /invalid signed page/)
      fs.writeFileSync(helper, original)
    } else {
      assert.equal(report['conpty.node'].type, 'PE x64')
      assert.equal(report['conpty_console_list.node'].type, 'PE x64')
      assert.equal(report['conpty/conpty.dll'].type, 'PE x64')
      assert.equal(report['conpty/OpenConsole.exe'].type, 'PE x64')
      assert.ok(fs.existsSync(path.join(native.destination, 'lib', 'worker', 'conoutSocketWorker.js')))
      assert.equal(fs.existsSync(path.join(native.destination, 'prebuilds', target, 'conpty.pdb')), false)
    }
  }
})
test('unsupported release targets fail rather than silently packing host binaries', async () => {
  await assert.rejects(packTarget({ electronPlatformName: 'darwin', arch: 1 }), /unsupported release target/)
})
