#!/usr/bin/env node
// Verify actual decoded HFS+ metadata, then extracted bytes/links/modes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDmgTools } from './macdmg.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export function appTree(app) {
  const tree = {}
  function visit(abs, rel) {
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) tree[rel] = { type: 'link', target: readlinkSync(abs) }
    else if (st.isDirectory()) {
      tree[rel] = { type: 'directory', mode: st.mode & 0o7777 }
      for (const name of readdirSync(abs).sort()) visit(join(abs, name), `${rel}/${name}`)
    } else {
      assert(st.isFile(), `不支持的 app 条目：${rel}`)
      tree[rel] = { type: 'file', mode: st.mode & 0o7777, bytes: st.size, sha256: createHash('sha256').update(readFileSync(abs)).digest('hex') }
    }
  }
  visit(app, basename(app))
  return tree
}
export function verifyDmg({ image, expectedTree, inspect }) {
  const tools = ensureDmgTools('/home/ubuntu/deskcode/.cache')
  const work = mkdtempSync(join(tmpdir(), 'deskcode-preview-dmg-'))
  const run = (cmd, args, cwd = work) => execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  try {
    const fd = openSync(image, 'r'), tail = Buffer.alloc(512)
    try { readSync(fd, tail, 0, 512, statSync(image).size - 512) } finally { closeSync(fd) }
    assert.equal(tail.toString('ascii', 0, 4), 'koly', '缺少 UDIF trailer')
    assert.equal(tail.readUInt32BE(4), 4, '不支持的 UDIF 版本')
    const hfs = join(work, 'partition-0.hfs')
    // The historically verified libdmg tool requires explicit partition 0.
    run(tools.dmg, ['extract', image, hfs, '0'])
    const hfd = openSync(hfs, 'r'), signature = Buffer.alloc(2)
    try { readSync(hfd, signature, 0, 2, 1024) } finally { closeSync(hfd) }
    assert(['H+', 'HX'].includes(signature.toString()), '第 0 分区不是可解码 HFS+')
    assert(tools.fsck, '缺少 fsck.hfsplus，不能跳过最终卷一致性核验')
    run(tools.fsck, ['-f', '-n', hfs])
    const metadata = {}
    function list(path) {
      const text = run(tools.hfsplus, [hfs, 'ls', path])
      assert(!/^(?:No such file|ERROR\b|Path .+ not found)/im.test(text), `HFS 列表失败：${path}`)
      let count = 0
      for (const line of text.split('\n')) {
        const m = /^(\d{6})\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+\/\s*\d+\/\d+\s+\d+:\d+\s+(.+)$/.exec(line)
        if (!m) continue
        const [, modeText, uid, gid, size, name] = m
        assert(!/[\/\x00-\x1f\x7f]/.test(name) && name !== '.' && name !== '..', `危险 HFS 路径：${JSON.stringify(name)}`)
        const rel = path === '/' ? name : `${path.slice(1)}/${name}`
        const mode = parseInt(modeText, 8), kind = mode & 0o170000
        assert([0o040000, 0o100000, 0o120000].includes(kind), `特殊 HFS 文件：${rel}`)
        assert(!(rel in metadata), `重复 HFS 路径：${rel}`)
        assert.equal(Number(uid), 0, `HFS 所有者应为 root：${rel}`)
        assert([0, 80].includes(Number(gid)), `HFS 组不是 wheel/admin：${rel}`)
        metadata[rel] = { type: kind === 0o040000 ? 'directory' : kind === 0o120000 ? 'link' : 'file', mode: mode & 0o7777, bytes: Number(size), uid: Number(uid), gid: Number(gid) }
        if (kind !== 0o120000) {
          assert(!(mode & 0o7022), `HFS 有特殊权限或普通用户可写：${rel}`)
          assert.equal(mode & (kind === 0o040000 ? 0o055 : 0o044), kind === 0o040000 ? 0o055 : 0o044, `HFS 普通用户无法读取/遍历：${rel}`)
          if (mode & 0o111) assert.equal(mode & 0o011, 0o011, `HFS 可执行文件对普通用户不可执行：${rel}`)
        }
        count++
        if (kind === 0o040000) list(`/${rel}`)
      }
      assert(count > 0 || path !== '/', 'HFS 根目录为空或无法解析')
    }
    list('/')
    const app = 'DeskCodeClassicPreview.app'
    assert.deepEqual(Object.keys(metadata).filter(n => n === app || n.startsWith(app + '/')).sort(), Object.keys(expectedTree).sort(), 'DMG app 文件树不等于已签名 app')
    const top = Object.keys(metadata).filter(n => !n.includes('/')).sort()
    assert.deepEqual(top, ['.DS_Store', '.VolumeIcon.icns', 'Applications', app].sort(), 'DMG 根目录不是预期的独立预览布局')
    assert.equal(metadata.Applications.type, 'link', 'Applications 不是符号链接')
    for (const [name, expected] of Object.entries(expectedTree)) {
      const actual = metadata[name]
      assert.equal(actual.type, expected.type, `HFS 类型：${name}`)
      if (expected.type !== 'link') assert.equal(actual.mode, expected.mode, `HFS 模式与已签名 app 不一致：${name}`)
      if (expected.type === 'file') assert.equal(actual.bytes, expected.bytes, `HFS 文件大小：${name}`)
    }
    // Only after the metadata tree is known to be exact do we extract it.
    const extracted = join(work, 'extracted'); mkdirSync(extracted)
    const extraction = run(tools.hfsplus, [hfs, 'extractall', '/', extracted])
    assert(!/^(?:WARNING:|unsupported:|ERROR\b|cannot\b|No such file)/im.test(extraction), 'HFS 实际提取出现警告/失败')
    assert.equal(readlinkSync(join(extracted, 'Applications')), '/Applications', 'Applications 链接目标错误')
    const actualTree = appTree(join(extracted, app))
    assert.deepEqual(actualTree, expectedTree, '最终 DMG 解码的文件字节/链接/权限与已签名 app 不一致')
    assert.deepEqual(readFileSync(join(extracted, '.DS_Store')), readFileSync(join(root, '.cache/classic-dmg/DS_Store')), 'DMG Finder 布局不是预览版素材')
    assert.deepEqual(readFileSync(join(extracted, '.VolumeIcon.icns')), readFileSync(join(extracted, app, 'Contents/Resources/icon.icns')), 'DMG 卷图标与应用图标不符')
    for (const [name, entry] of Object.entries(actualTree)) {
      if (entry.type === 'link') {
        assert(!entry.target.startsWith('/'), `app 内绝对链接：${name}`)
        const target = resolve(extracted, dirname(name), entry.target), appRoot = resolve(extracted, app)
        assert(target.startsWith(appRoot + '/'), `app 链接越界：${name}`)
        assert(statSync(join(extracted, name)), `app 悬挂链接：${name}`)
      }
    }
    const result = { partition: 0, udifVersion: 4, hfsFsck: 'PASS', entries: Object.keys(actualTree).length, links: Object.values(actualTree).filter(e => e.type === 'link').length, treeBytesModesLinks: 'PASS', scope: 'Decoded final DMG; no macOS mounting/Gatekeeper/runtime claim.' }
    if (inspect) inspect(join(extracted, app, 'Contents/Resources'))
    console.log(`DMG 第 0 分区真实解码：${result.entries} 个 app 条目、${result.links} 个链接、字节与权限全部匹配。`)
    return result
  } finally { rmSync(work, { recursive: true, force: true }) }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert(process.argv.length === 4, '用法：node scripts/verify-classic-dmg.mjs final.dmg signed-app-tree.json')
  console.log(JSON.stringify(verifyDmg({ image: resolve(process.argv[2]), expectedTree: JSON.parse(readFileSync(process.argv[3], 'utf8')) }), null, 2))
}
