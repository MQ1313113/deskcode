'use strict'
const { createHash, timingSafeEqual } = require('node:crypto')
const { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const tar = require('tar')

const ROOT = path.resolve(__dirname, '..')
const SUPPORTED = new Set(['linux-x64', 'darwin-arm64', 'win32-x64'])
function check(condition, message) { if (!condition) throw new Error(`PTY: ${message}`) }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }

function verifyMachO(file) {
  const bytes = readFileSync(file)
  check(bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === 0x100000c, `${file}: not arm64 Mach-O`)
  let offset = 32
  let signature
  for (let i = 0; i < bytes.readUInt32LE(16); i++) {
    const command = bytes.readUInt32LE(offset)
    const size = bytes.readUInt32LE(offset + 4)
    check(size >= 8 && offset + size <= bytes.length, 'invalid Mach-O load command')
    if (command === 0x1d) {
      const start = bytes.readUInt32LE(offset + 8)
      const length = bytes.readUInt32LE(offset + 12)
      check(start + length <= bytes.length, 'invalid Mach-O signature range')
      signature = bytes.subarray(start, start + length)
    }
    offset += size
  }
  check(signature && signature.readUInt32BE(0) === 0xfade0cc0, `${file}: missing embedded signature`)
  let directory
  for (let i = 0; i < signature.readUInt32BE(8); i++) {
    const index = 12 + 8 * i
    if (signature.readUInt32BE(index) === 0) {
      directory = signature.subarray(signature.readUInt32BE(index + 4))
      break
    }
  }
  check(directory && directory.readUInt32BE(0) === 0xfade0c02, 'missing CodeDirectory')
  const hashOffset = directory.readUInt32BE(16)
  const count = directory.readUInt32BE(28)
  const codeLimit = directory.readUInt32BE(32)
  const hashSize = directory[36]
  const pageSize = 2 ** directory[39]
  check(hashSize === 32 && directory[37] === 2, 'expected SHA256 CodeDirectory')
  check(pageSize > 0 && pageSize <= 65536 && codeLimit <= bytes.length && count === Math.ceil(codeLimit / pageSize), 'invalid CodeDirectory pages')
  for (let page = 0; page < count; page++) {
    const digest = createHash('sha256').update(bytes.subarray(page * pageSize, Math.min((page + 1) * pageSize, codeLimit))).digest()
    const recorded = directory.subarray(hashOffset + page * hashSize, hashOffset + (page + 1) * hashSize)
    check(recorded.length === digest.length && timingSafeEqual(digest, recorded), `${file}: invalid signed page ${page}`)
  }
  return { type: 'Mach-O arm64', signedPages: count, sha256: sha256(bytes) }
}
function verifyBinary(file, target) {
  const bytes = readFileSync(file)
  if (target === 'darwin-arm64') return verifyMachO(file)
  if (target === 'linux-x64') {
    check(bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && bytes[4] === 2 && bytes.readUInt16LE(18) === 62, `${file}: not ELF x64`)
  } else {
    check(bytes.subarray(0, 2).toString() === 'MZ', `${file}: not PE`)
    const offset = bytes.readUInt32LE(0x3c)
    check(bytes.readUInt32LE(offset) === 0x4550 && bytes.readUInt16LE(offset + 4) === 0x8664, `${file}: not PE x64`)
  }
  return { type: target === 'linux-x64' ? 'ELF x64' : 'PE x64', sha256: sha256(bytes) }
}
function verifyPackage(directory, target) {
  const prebuild = path.join(directory, 'prebuilds', target)
  const files = target === 'win32-x64'
    ? ['conpty.node', 'conpty_console_list.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe']
    : target === 'darwin-arm64' ? ['pty.node', 'spawn-helper'] : ['pty.node']
  const report = {}
  for (const name of files) {
    const file = path.join(prebuild, name)
    report[name] = verifyBinary(file, target)
    if (name.endsWith('.node')) check(readFileSync(file).includes(Buffer.from('napi_register_module_v1')), `${file}: not a Node-API addon`)
    if (name === 'spawn-helper' && process.platform !== 'win32') check((lstatSync(file).mode & 0o7777) === 0o755, `spawn-helper 权限须为 0755：${file}`)
  }
  return report
}
async function lockedPackage(name) {
  const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'))
  const entry = lock.packages[`node_modules/${name}`]
  check(entry && entry.resolved && entry.integrity, `${name} is missing from package-lock.json; run npm ci with optional dependencies`)
  check(new URL(entry.resolved).origin === 'https://registry.npmjs.org', 'native packages must come from the locked npm registry URL')
  const match = /^sha512-([A-Za-z0-9+/=]+)$/.exec(entry.integrity)
  check(match, `${name}: expected SHA512 package integrity`)
  const cache = path.join(ROOT, '.cache', 'pty-native', entry.version)
  mkdirSync(cache, { recursive: true })
  const archive = path.join(cache, `${name.split('/').pop()}.tgz`)
  let bytes
  if (existsSync(archive)) bytes = readFileSync(archive)
  else {
    const response = await fetch(entry.resolved, { signal: AbortSignal.timeout(60000) })
    check(response.ok, `${name}: download failed (${response.status})`)
    bytes = Buffer.from(await response.arrayBuffer())
  }
  const digest = createHash('sha512').update(bytes).digest()
  const expected = Buffer.from(match[1], 'base64')
  check(expected.length === digest.length && timingSafeEqual(digest, expected), `${name}: package integrity mismatch`)
  const temporaryArchive = `${archive}.${process.pid}.${createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 12)}.tmp`
  writeFileSync(temporaryArchive, bytes)
  renameSync(temporaryArchive, archive)
  // Parallel target builds get private extraction directories; never replace
  // an extraction another afterPack call could still be copying.
  const directory = mkdtempSync(path.join(cache, `${name.split('/').pop()}-`))
  await tar.x({ file: archive, cwd: directory, strip: 1, strict: true, filter: (name, entry) => {
    check(name.startsWith('package/') && !name.split('/').includes('..'), 'unsafe native archive path')
    check(['File', 'Directory'].includes(entry.type), 'native archive links are not allowed')
    return true
  } })
  check(JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')).version === entry.version, `${name}: package version mismatch`)
  return directory
}
async function prepareTarget(target) {
  check(SUPPORTED.has(target), `unsupported release target ${target}`)
  const name = `@lydell/node-pty-${target}`
  const wrapper = await lockedPackage('@lydell/node-pty')
  const platform = await lockedPackage(name)
  if (target === 'darwin-arm64') chmodSync(path.join(platform, 'prebuilds', target, 'spawn-helper'), 0o755)
  const report = verifyPackage(platform, target)
  check(JSON.parse(readFileSync(path.join(wrapper, 'package.json'), 'utf8')).optionalDependencies[name] === JSON.parse(readFileSync(path.join(platform, 'package.json'), 'utf8')).version, 'wrapper and native versions differ')
  return { target, wrapper, platform, report }
}
async function packTarget(context) {
  // electron-builder's Arch enum: ia32=0, x64=1, armv7l=2, arm64=3, universal=4.
  const arch = { 1: 'x64', 3: 'arm64', x64: 'x64', arm64: 'arm64' }[context.arch]
  const target = `${context.electronPlatformName}-${arch}`
  const native = await prepareTarget(target)
  const resources = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources')
  // Deliberately outside ASAR: native dlopen, the Unix helper and the ConPTY worker
  // must all be real files. Node resolution from app.asar/out/main reaches resources/node_modules.
  const scope = path.join(resources, 'node_modules', '@lydell')
  mkdirSync(scope, { recursive: true })
  cpSync(native.wrapper, path.join(scope, 'node-pty'), { recursive: true })
  const destination = path.join(scope, `node-pty-${target}`)
  cpSync(native.platform, destination, { recursive: true, filter: (file) => !file.endsWith('.pdb') })
  if (target === 'darwin-arm64') {
    // mkdtemp 的 0700 只属于构建缓存。cpSync 会复制根目录模式，不能让其进入签名应用。
    // 只处理已验证且不含链接的运行时包；不放宽缓存、用户数据或项目的权限。
    const helper = path.join(destination, 'prebuilds', target, 'spawn-helper')
    const normalize = (file) => {
      const st = lstatSync(file)
      if (st.isDirectory()) {
        chmodSync(file, 0o755)
        for (const name of readdirSync(file)) normalize(path.join(file, name))
      } else {
        check(st.isFile(), `不支持的运行时条目：${file}`)
        chmodSync(file, file === helper ? 0o755 : 0o644)
      }
    }
    normalize(path.join(scope, 'node-pty')); normalize(destination)
  }
  const report = verifyPackage(destination, target)
  rmSync(native.wrapper, { recursive: true, force: true })
  rmSync(native.platform, { recursive: true, force: true })
  console.log(`  • PTY ${target}: locked Node-API binaries verified outside ASAR`)
  return { target, destination, report }
}
module.exports = { ROOT, SUPPORTED, prepareTarget, packTarget, verifyPackage, verifyMachO }
