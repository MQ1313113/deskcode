import assert from 'node:assert/strict'
import { VERSION, PE_VERSION } from './stable-release-config.mjs'

export function peVersionWords(version = VERSION) {
  assert(/^\d+\.\d+\.\d+$/.test(version), 'PE 正式版本必须为三段整数')
  const [major, minor, patch] = version.split('.').map(Number)
  assert([major, minor, patch].every(n => Number.isInteger(n) && n >= 0 && n <= 65535), 'PE 版本每段必须在 0..65535')
  return { ms: (major * 65536 + minor) >>> 0, ls: (patch * 65536) >>> 0 }
}
export function assertPeVersion(info, strings) {
  const { ms, ls } = peVersionWords()
  assert.equal(info.fileVersionMS >>> 0, ms, 'PE FileVersion MS 错误')
  assert.equal(info.fileVersionLS >>> 0, ls, 'PE FileVersion LS 错误')
  assert.equal(info.productVersionMS >>> 0, ms, 'PE ProductVersion MS 错误')
  assert.equal(info.productVersionLS >>> 0, ls, 'PE ProductVersion LS 错误')
  assert([VERSION, PE_VERSION].includes(strings.FileVersion), 'PE FileVersion 字符串错误')
  assert([VERSION, PE_VERSION].includes(strings.ProductVersion), 'PE ProductVersion 字符串错误')
}
