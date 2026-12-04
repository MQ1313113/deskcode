#!/usr/bin/env node
// 历史合同证据：从只读旧最终 ZIP 提取实际 ASAR，核对 helper 和确定性历史源码重编译。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile } from '@electron/asar'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), work = mkdtempSync(join(tmpdir(), 'dc042-helper-contract-'))
const sha = b => createHash('sha256').update(b).digest('hex')
const expected = '78f65e800aafd4ef1c950be5b8b88fe09881baf0f07a346c9245edb9e373833e'
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
const historical = []
try {
  let source
  for (const v of ['0.3.7', '0.4.0']) {
    const tag = `v${v}`, c = git('show', `${tag}:src/main/windows-updater/helper.c`)
    if (source) assert.equal(c, source, '旧两个标签 helper 源码不同'); else source = c
    const resource = git('show', `${tag}:src/main/windows-updater/helper-resource.ts`)
    const embedded = Buffer.from(resource.match(/WINDOWS_HELPER_BASE64 = '([^']+)'/)[1], 'base64')
    assert.equal(sha(embedded), expected)
    const archive = `/home/ubuntu/deskcode-${v}/DeskCode-${v}-win-x64.zip`, asar = join(work, `${v}.asar`)
    execFileSync('python3', ['-c', 'import zipfile,sys;open(sys.argv[2],"wb").write(zipfile.ZipFile(sys.argv[1]).read("resources/app.asar"))', archive, asar])
    const main = extractFile(asar, 'out/main/index.js').toString()
    const actual = Buffer.from(main.match(/["'](TVq[A-Za-z0-9+/=]{1000,})["']/)[1], 'base64')
    assert.deepEqual(actual, embedded, '历史最终附件的实际 helper 不同于标签合同')
    historical.push({ tag, commit: git('rev-parse', `${tag}^{commit}`).trim(), sourceSha256: sha(c), archive, archiveAppAsarSha256: sha(readFileSync(asar)), helperBytes: actual.length, helperSha256: sha(actual), actualFinalAssetMatchesTag: 'PASS' })
    rmSync(asar)
  }
  const cfile = join(work, 'helper.c'), exe = join(work, 'helper.exe')
  writeFileSync(cfile, source)
  const args = ['-std=c11', '-Os', '-s', '-Wall', '-Wextra', '-Werror', '-Wno-misleading-indentation', '-municode', '-mwindows', '-static', '-Wl,--no-insert-timestamp', cfile, '-o', exe, '-lbcrypt', '-lshell32', '-ladvapi32']
  execFileSync('x86_64-w64-mingw32-gcc', args)
  const rebuilt = readFileSync(exe); assert.equal(sha(rebuilt), expected, '历史 helper 源码不能重编译出相同实际二进制')
  const imports = execFileSync('x86_64-w64-mingw32-objdump', ['-p', exe], { encoding: 'utf8' })
  assert(!/GetFileVersionInfo|VerQueryValue|VERSION\.dll/i.test(imports), '旧 helper 额外读取 EXE 版本 API，须重新核对合同')
  for (const key of ['REGKEY L"Software\\\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e"', 'strcmp(name,"deskcode")', 'L"DisplayVersion"', 'L"InstallLocation"', 'L"Uninstall DeskCode.exe"']) assert(source.includes(key), `历史合同缺失：${key}`)
  const report = { status: 'PASS', historical, deterministicRebuild: { status: 'PASS', helperSha256: sha(rebuilt), bytes: rebuilt.length, compiler: execFileSync('x86_64-w64-mingw32-gcc', ['--version'], { encoding: 'utf8' }).split('\n')[0], flags: args.filter(a => !a.startsWith(work)) }, contract: { product: 'DeskCode', exe: 'DeskCode.exe', uninstaller: 'Uninstall DeskCode.exe', registry: { installLocation: 'HKCU\\Software\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e\\InstallLocation', displayVersion: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\449b313d-1c20-4c5e-8cdd-2c697cb3c01e\\DisplayVersion' }, package: { path: 'resources/app.asar 根 package.json', name: 'deskcode', version: '必须精确等于目标版本' }, installedPayload: '旧更新器验证完整 setup.exe SHA256，然后旧 helper 固定句柄再次验证同一 SHA256，运行 NSIS /S /D=target，校验注册位置、DisplayVersion、ASAR name/version。', portablePayload: '旧 helper 校验 DeskCode.exe 和 resources/app.asar 各自 SHA256 及 ASAR name/version。', checksumAsset: 'SHA256SUMS 或 SHA256SUMS.txt；标准两空格行与精确附件文件名。', additionalVersionSidecar: '不需要；该结论来自与实际发布二进制逐字节相同的历史源码。', exeVersionApiRequiredByOldHelper: false, releaseStillEnforcesPeFixedVersion: '0.4.2.0', assetNames: ['DeskCode-0.4.2-mac-arm64.zip', 'DeskCode-0.4.2-win-x64.zip', 'DeskCode-0.4.2-win-x64-setup.exe'] }, limitation: '静态合同与确定性重编译证明；不声称原生 Windows 安装/运行测试。' }
  const output = process.argv.find(a => a.startsWith('--report='))?.slice(9)
  if (output) writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
} finally { rmSync(work, { recursive: true, force: true }) }
