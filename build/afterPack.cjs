// electron-builder afterPack hook. Native dependencies are prepared for the TARGET,
// never rebuilt against the host Electron ABI. Existing updater resources stay untouched.
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { packTarget, verifyPackage } = require('./pty-native.cjs')

exports.default = async function afterPack(context) {
  const native = await packTarget(context)
  if (context.electronPlatformName !== 'darwin') return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  if (process.platform !== 'darwin') {
    // Downloaded arm64 binaries already contain verified linker ad-hoc signatures.
    // scripts/release.mjs subsequently signs the entire app with pinned rcodesign
    // and recreates its zip (including symlink and executable modes).
    console.log('  • Mac PTY: helper mode/signature verified; use npm run release for whole-app cross signing')
    return
  }
  // Sign native children before the enclosing app, so changing a child cannot
  // invalidate the parent's resource seal. Fail closed on native/signature errors.
  for (const file of ['pty.node', 'spawn-helper']) {
    const binary = path.join(native.destination, 'prebuilds', 'darwin-arm64', file)
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' })
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', binary], { stdio: 'inherit' })
  }
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
  execFileSync('/usr/bin/xattr', ['-cr', app], { stdio: 'inherit' })
  verifyPackage(native.destination, native.target)
  console.log('  • ad-hoc 签名及验证完成:', app)
}
