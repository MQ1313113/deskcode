// electron-builder afterPack 钩子
// Apple Silicon 要求应用至少带有效的 ad-hoc 签名，否则会提示「已损坏」或直接被系统终止。
// 在 Mac 上执行 `npm run dist:mac` 时，这里会自动做 ad-hoc 签名并清除隔离标记；
// 在 Linux / Windows 上交叉构建时没有 codesign，自动跳过（见 README 里的补签命令）。
const { execFileSync } = require('node:child_process')
const path = require('node:path')

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  try {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
    execFileSync('xattr', ['-cr', app], { stdio: 'inherit' })
    console.log('  • ad-hoc 签名完成:', app)
  } catch (e) {
    console.warn('  • ad-hoc 签名失败（可稍后手动执行 codesign --force --deep --sign - DeskCode.app）:', e.message)
  }
}
