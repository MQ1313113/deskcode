// 经典预览版专用；不读取 SDK、不修改用户配置，禁止旧产品身份。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')

exports.default = async function afterPack(context) {
  assert.equal(context.packager.appInfo.id, 'com.deskcode.classicpreview')
  assert.equal(context.packager.appInfo.productFilename, 'DeskCodeClassicPreview')
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(context.appOutDir, 'DeskCodeClassicPreview.app')
  if (process.platform !== 'darwin') {
    console.log('  • 必须由 classic-preview.mjs 对完整 Mac app 交叉 ad-hoc 签名并验证最终归档')
    return
  }
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}
