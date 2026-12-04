import assert from 'node:assert/strict'
import test from 'node:test'
import { compareWindowsPayloads, ELEVATE } from './stable-win-payload.mjs'
test('NSIS 只允许固定来源 elevate.exe 差异，拒绝辅助程序、共有文件或文件集合篡改', () => {
  const zip = { 'DeskCode.exe': { bytes: 12, sha256: 'exe' }, 'resources/app.asar': { bytes: 20, sha256: 'asar' } }
  const nsis = { ...zip, 'resources/elevate.exe': { ...ELEVATE } }
  assert.equal(compareWindowsPayloads(zip, nsis).status, 'PASS')
  for (const mutate of [n => n['resources/elevate.exe'].sha256 = 'bad', n => n['DeskCode.exe'].sha256 = 'bad', n => n['extra.exe'] = { bytes: 1, sha256: 'bad' }, n => delete n['resources/app.asar']]) {
    const value = structuredClone(nsis); mutate(value); assert.throws(() => compareWindowsPayloads(zip, value))
  }
})
