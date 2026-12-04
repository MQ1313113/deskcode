import assert from 'node:assert/strict'
export const ELEVATE = { bytes: 107520, sha256: '9b1fbf0c11c520ae714af8aa9af12cfd48503eedecd7398d8992ee94d1b4dc37' }
export function compareWindowsPayloads(portable, installed) {
  const only = Object.keys(installed).filter(n => !(n in portable)).sort()
  assert.deepEqual(only, ['resources/elevate.exe'], 'NSIS 只允许 electron-builder 的固定 elevate.exe 安装辅助程序差异')
  assert.deepEqual(installed['resources/elevate.exe'], ELEVATE, 'NSIS 安装辅助程序与固定 electron-builder 来源字节不符')
  const common = { ...installed }; delete common['resources/elevate.exe']
  assert.deepEqual(common, portable, 'NSIS 和 portable ZIP 的共有文件集合或字节不同')
  return { status: 'PASS', commonFileCount: Object.keys(common).length, commonFilesByteIdentical: 'PASS', installerOnlyFiles: { 'resources/elevate.exe': { ...ELEVATE, origin: 'electron-builder 固定 nsis-3.0.4.1/elevate.exe；不是模型 SDK 或内置 CLI' } } }
}
