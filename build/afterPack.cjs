// 正式版身份与旧安装兼容；不读取 SDK，不改用户配置。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { version } = require('../package.json')
exports.default = async function afterPack(context) {
  assert.equal(context.packager.appInfo.id, 'com.deskcode.app')
  assert.equal(context.packager.appInfo.productFilename, 'DeskCode')
  assert(/^\d+\.\d+\.\d+$/.test(version), '正式包不允许预发布版本')
  assert.equal(context.packager.appInfo.version, version)
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(context.appOutDir, 'DeskCode.app')
  if (process.platform !== 'darwin') {
    console.log('  • 由正式打包脚本对完整 Mac app 交叉 ad-hoc 签名，再生成 ZIP/DMG')
    return
  }
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
