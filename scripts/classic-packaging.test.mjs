import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { snapshot, assertFrozen, requireFreshBuild, contentState } from './classic-build-state.mjs'
import { identity, PRODUCT, APP_ID, NSIS_GUID, VERSION } from './classic-packaging-tools.mjs'
import { peVersionWords, assertPeVersion } from './stable-pe-version.mjs'
import { appTree } from './verify-classic-dmg.mjs'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json')))
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'classic-package-unit-'))
  for (const name of ['package-lock.json', 'electron.vite.config.ts', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json', 'start.bat', 'start.command', 'src/main.ts', 'resources/icon.png', 'build/afterPack.cjs']) put(join(dir, name), name)
  put(join(dir, 'package.json'), JSON.stringify(pkg))
  for (const name of ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html', 'out/renderer/assets/test.css']) put(join(dir, name), name)
  const old = Date.now() - 60_000, compiled = Date.now() - 30_000
  const state = snapshot(dir)
  for (const name of Object.keys(state.inputs)) utimesSync(join(dir, name), old / 1000, old / 1000)
  for (const name of Object.keys(state.outputs)) utimesSync(join(dir, name), compiled / 1000, compiled / 1000)
  const marker = join(dir, 'ready')
  writeFileSync(marker, Object.entries(state.outputs).map(([name, item]) => `${item.sha256}  ${name}`).join('\n') + '\n')
  return { dir, marker, state }
}
test('正式产品身份严格匹配，预览身份/发布配置全部拒绝', () => {
  identity(pkg)
  for (const change of [p => p.version = '0.4.2', p => p.build.mac.bundleVersion = '0.4.2', p => p.build.mac.bundleShortVersion = '0.4.2', p => p.build.directories.output = 'release/stable/0.4.2', p => p.build.appId = 'com.deskcode.classicpreview', p => p.build.productName = 'DeskCodePreview', p => p.build.nsis.guid = 'ad7f3dad-3ce5-4621-91ab-0be12fbce2e6', p => p.build.publish = { provider: 'github' }, p => p.dependencies.zod = '*']) {
    const p = structuredClone(pkg); change(p); assert.throws(() => identity(p))
  }
})
test('PE 数值版本随当前版本计算，旧 0.4.2 和伪造字符串均拒绝', () => {
  assert.deepEqual(peVersionWords('0.4.3'), { ms: 4, ls: 3 * 65536 })
  assert.deepEqual(peVersionWords('12.30.4'), { ms: 12 * 65536 + 30, ls: 4 * 65536 })
  assert.throws(() => peVersionWords('65536.1.1'))
  const { ms, ls } = peVersionWords()
  const info = { fileVersionMS: ms, fileVersionLS: ls, productVersionMS: ms, productVersionLS: ls }
  const strings = { FileVersion: VERSION, ProductVersion: `${VERSION}.0` }
  assertPeVersion(info, strings)
  assert.throws(() => assertPeVersion({ ...info, fileVersionLS: 2 * 65536 }, strings))
  assert.throws(() => assertPeVersion(info, { ...strings, FileVersion: '0.4.2' }))
})
test('完整构建指纹通过；篡改字节、遗漏输出和源码过新均失败', () => {
  const f = fixture()
  try {
    assert.deepEqual(contentState(requireFreshBuild(f.dir, f.marker)), f.state)
    assertFrozen(f.dir, f.state)
    put(join(f.dir, 'out/main/index.js'), 'tampered')
    assert.throws(() => assertFrozen(f.dir, f.state))
    assert.throws(() => requireFreshBuild(f.dir, f.marker))
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
  const g = fixture()
  try {
    writeFileSync(g.marker, readFileSync(g.marker, 'utf8').split('\n').slice(1).join('\n'))
    assert.throws(() => requireFreshBuild(g.dir, g.marker))
  } finally { rmSync(g.dir, { recursive: true, force: true }) }
  const h = fixture()
  try { utimesSync(join(h.dir, 'src/main.ts'), new Date(), new Date()); assert.throws(() => requireFreshBuild(h.dir, h.marker)) }
  finally { rmSync(h.dir, { recursive: true, force: true }) }
})
test('输入输出符号链接禁止；已签名 app 树包含权限/字节/链接目标', () => {
  const f = fixture()
  try {
    symlinkSync('main.ts', join(f.dir, 'src/link.ts'))
    assert.throws(() => snapshot(f.dir))
    const app = join(f.dir, PRODUCT + '.app'), file = join(app, 'Contents/MacOS', PRODUCT)
    put(file, 'binary'); chmodSync(file, 0o755)
    symlinkSync(PRODUCT, join(app, 'Contents/MacOS/link'))
    const tree = appTree(app)
    assert.equal(tree[`${PRODUCT}.app/Contents/MacOS/${PRODUCT}`].mode, 0o755)
    assert.equal(tree[`${PRODUCT}.app/Contents/MacOS/link`].target, PRODUCT)
    chmodSync(file, 0o700)
    assert.notDeepEqual(appTree(app), tree)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
test('真实 NSIS 头解码检查 GUID/快捷方式；旧身份和损坏压缩拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'classic-nsis-unit-'))
  try {
    function installer(extra = '', executable = PRODUCT + '.exe') {
      const header = Buffer.from([PRODUCT, APP_ID, NSIS_GUID, executable, 'Uninstall DeskCode.exe', 'Software\\' + NSIS_GUID, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + NSIS_GUID, 'InstallLocation', 'DisplayVersion', VERSION, extra].join('\0'), 'utf16le')
      const zipped = deflateRawSync(header), first = Buffer.alloc(28)
      first.writeUInt32LE(0xdeadbeef, 4); first.write('NullsoftInst', 8); first.writeUInt32LE(header.length, 20)
      const block = Buffer.alloc(4); block.writeUInt32LE((zipped.length | 0x80000000) >>> 0)
      return Buffer.concat([Buffer.alloc(512), first, block, zipped])
    }
    const path = join(dir, 'installer.exe'), script = join(root, 'scripts/verify-classic-nsis.py')
    writeFileSync(path, installer())
    assert.equal(JSON.parse(execFileSync('python3', [script, path], { encoding: 'utf8' })).status, 'PASS')
    writeFileSync(path, installer('', '\u0003\u8095\\DeskCode.exe'))
    assert.equal(JSON.parse(execFileSync('python3', [script, path], { encoding: 'utf8' })).status, 'PASS')
    writeFileSync(path, installer('', 'NotDeskCode.exe'))
    assert.notEqual(spawnSync('python3', [script, path]).status, 0)
    writeFileSync(path, installer('com.deskcode.classicpreview'))
    assert.notEqual(spawnSync('python3', [script, path]).status, 0)
    writeFileSync(path, Buffer.from('bad NSIS'))
    assert.notEqual(spawnSync('python3', [script, path]).status, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('锁文件和当前安装没有 SDK、MCP SDK 或 zod；旧 publish 入口硬失败', () => {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')))
  assert(!/(?:@anthropic-ai|@modelcontextprotocol|(?:^|\/)zod(?:\/|$))/m.test(Object.keys(lock.packages).join('\n')))
  const result = spawnSync(process.execPath, [join(root, 'scripts/release.mjs'), 'publish'])
  assert.equal(result.status, 2)
  const denied = spawnSync(process.execPath, [join(root, 'scripts/classic-preview.mjs'), '--publish'])
  assert.notEqual(denied.status, 0)
})
test('独立 ad-hoc CodeDirectory 校验接受正确代码页并拒绝实际字节篡改', () => {
  const dir = mkdtempSync(join(tmpdir(), 'classic-codehash-unit-'))
  try {
    const code = Buffer.alloc(4096), cd = Buffer.alloc(128), sig = Buffer.alloc(148)
    code.writeUInt32LE(0xfeedfacf, 0); code.writeUInt32LE(0x0100000c, 4)
    code.writeUInt32LE(6, 12); code.writeUInt32LE(1, 16); code.writeUInt32LE(16, 20)
    code.writeUInt32LE(0x1d, 32); code.writeUInt32LE(16, 36); code.writeUInt32LE(4096, 40); code.writeUInt32LE(sig.length, 44)
    const fields = [0xfade0c02, 128, 0x20400, 2, 96, 88, 0, 1, 4096]
    fields.forEach((n, i) => cd.writeUInt32BE(n, i * 4))
    cd[36] = 32; cd[37] = 2; cd[39] = 12
    cd.write('fixture\0', 88)
    createHash('sha256').update(code).digest().copy(cd, 96)
    sig.writeUInt32BE(0xfade0cc0, 0); sig.writeUInt32BE(sig.length, 4); sig.writeUInt32BE(1, 8)
    sig.writeUInt32BE(0, 12); sig.writeUInt32BE(20, 16); cd.copy(sig, 20)
    const path = join(dir, 'fixture.dylib'), binary = Buffer.concat([code, sig])
    const argv = ['-c', `import sys; sys.path.insert(0,${JSON.stringify(join(root, 'scripts'))}); from classic_macho import verify_file; assert verify_file(sys.argv[1])`, path]
    writeFileSync(path, binary)
    assert.equal(spawnSync('python3', argv).status, 0)
    binary[200] = 1; writeFileSync(path, binary)
    assert.notEqual(spawnSync('python3', argv).status, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
