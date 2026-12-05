// Packaging-only build provenance. Never writes src or out.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { BUILD_MARKER } from './stable-release-config.mjs'
export { BUILD_MARKER } from './stable-release-config.mjs'
// The ready marker is integration-only. Only the coordinating build owner's
// final marker (with every out file's sha256sum) authorizes delivery packaging.
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
export function filesUnder(root, relative) {
  const files = []
  function visit(name) {
    const abs = join(root, name), st = lstatSync(abs)
    assert(!st.isSymbolicLink(), `构建输入/输出不允许链接：${name} -> ${st.isSymbolicLink() ? readlinkSync(abs) : ''}`)
    if (st.isDirectory()) for (const child of readdirSync(abs).sort()) visit(`${name}/${child}`)
    else { assert(st.isFile(), `不支持的构建文件：${name}`); files.push(name) }
  }
  visit(relative)
  return files
}
export function snapshot(root) {
  const inputs = ['package.json', 'package-lock.json', 'electron.vite.config.ts', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json', 'start.bat', 'start.command', ...filesUnder(root, 'src'), ...filesUnder(root, 'resources'), ...filesUnder(root, 'build').filter(n => !n.startsWith('build/dmg/'))].sort()
  const outputs = filesUnder(root, 'out').sort()
  for (const required of ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html']) assert(outputs.includes(required), `缺少构建产物：${required}`)
  const record = names => Object.fromEntries(names.map(name => [name, { sha256: sha(readFileSync(join(root, name))), bytes: statSync(join(root, name)).size }]))
  return { schema: 1, version: JSON.parse(readFileSync(join(root, 'package.json'))).version, inputs: record(inputs), outputs: record(outputs) }
}
export function assertFrozen(root, state) {
  assert.deepEqual(snapshot(root), state, '打包期间源码、构建输入或 out 已变化。请协调唯一构建者，重新成功 build、写标记并重建所有安装器。')
}
export function requireFreshBuild(root, markerPath = BUILD_MARKER) {
  const BUILD_MARKER = markerPath
  assert(existsSync(BUILD_MARKER), `--use-built 要求唯一构建者成功 npm run build 后写 ${BUILD_MARKER}；打包者不会同步写 out。`)
  assert(lstatSync(BUILD_MARKER).isFile() && !lstatSync(BUILD_MARKER).isSymbolicLink(), '构建标记必须为普通文件')
  const state = snapshot(root)
  const markerBytes = readFileSync(BUILD_MARKER), fingerprints = new Map()
  for (const line of markerBytes.toString('utf8').split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(out\/.+)$/.exec(line)
    if (!match) continue
    assert(!fingerprints.has(match[2]), `最终标记有重复指纹：${match[2]}`)
    fingerprints.set(match[2], match[1])
  }
  assert.deepEqual([...fingerprints.keys()].sort(), Object.keys(state.outputs).sort(), `最终标记必须包含完整 out 文件集合；请由唯一构建者运行 npm run build:stable 写 ${BUILD_MARKER}`)
  for (const [name, fingerprint] of fingerprints) assert.equal(fingerprint, state.outputs[name].sha256, `最终标记与 out 字节不同：${name}`)
  const latestInput = Math.max(...Object.keys(state.inputs).map(n => statSync(join(root, n)).mtimeMs))
  const compiled = Object.keys(state.outputs).filter(n => /\.(?:[cm]?js|html|css)$/.test(n))
  assert(compiled.length >= 3, '构建输出不完整')
  const oldestOutput = Math.min(...compiled.map(n => statSync(join(root, n)).mtimeMs))
  const latestOutput = Math.max(...compiled.map(n => statSync(join(root, n)).mtimeMs))
  const markerTime = statSync(BUILD_MARKER).mtimeMs
  assert(oldestOutput >= latestInput, 'out 早于最新源码/版本/构建输入，必须由唯一构建者重新 build。')
  assert(markerTime >= latestOutput, '成功标记早于 out；不能确认该 build 已成功完成。')
  assert(markerTime >= latestInput && Date.now() - markerTime <= 4 * 3600_000, '构建标记已过期，请在本次成功 build 后重新写标记。')
  return { ...state, provenance: { marker: resolve(BUILD_MARKER), markerSha256: sha(markerBytes), markerTime: new Date(markerTime).toISOString(), latestInput: new Date(latestInput).toISOString(), oldestOutput: new Date(oldestOutput).toISOString(), latestOutput: new Date(latestOutput).toISOString() } }
}
export function contentState(state) {
  const { provenance, ...content } = state
  return content
}
