#!/usr/bin/env node
// 只接受当前版本 PASS 证据；不沿用历史附件数量、文件数或测试数。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertFrozen, contentState } from './classic-build-state.mjs'
import { ROOT as root, DELIVERY as out, VERSION, PE_VERSION, RELEASE_WORK } from './stable-release-config.mjs'
const r = JSON.parse(readFileSync(join(out, 'verification.json')))
const legacy = JSON.parse(readFileSync(join(out, 'legacy-helper-contract.json')))
const sig = JSON.parse(readFileSync(join(out, 'mac-signatures.json')))
const provenance = JSON.parse(readFileSync(join(out, 'build-provenance.json')))
assert.equal(r.status, 'PASS'); assert.equal(r.version, VERSION)
assert.equal(legacy.status, 'PASS'); assert.equal(legacy.targetVersion, VERSION)
assert.equal(sig.status, 'PASS'); assert.equal(provenance.version, VERSION)
assertFrozen(root, contentState(provenance))
const expected = [`DeskCode-${VERSION}-mac-arm64.zip`, `DeskCode-${VERSION}-mac-arm64.dmg`, `DeskCode-${VERSION}-win-x64.zip`, `DeskCode-${VERSION}-win-x64-setup.exe`].sort()
assert.deepEqual(r.artifacts.map(a => a.name).sort(), expected)
const asar = r.checks.filter(c => c.appAsarSha256)
const dmg = r.checks.find(c => c.dmg)?.dmg
const nsis = r.checks.find(c => c.archiveMetadata?.uninstallKey)?.archiveMetadata
const comparison = r.checks.find(c => c.portableNsisPayloadComparison?.status === 'PASS')?.portableNsisPayloadComparison
assert(dmg && nsis && comparison && asar.length === 4, '缺少四包完整验证数据')
assert.equal(nsis.displayVersion, VERSION)
const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8')
assert.equal(sums, readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8'))
for (const a of r.artifacts) {
  assert.equal(createHash('sha256').update(readFileSync(join(out, a.name))).digest('hex'), a.sha256, `验证后附件变化：${a.name}`)
  assert(sums.includes(`${a.sha256}  ${a.name}\n`))
}
const log = readFileSync(join(RELEASE_WORK, 'packaging-tests.log'), 'utf8')
assert.match(log, /# fail 0(?:\r?\n|$)/, '打包测试日志必须含 0 失败')
const count = log.match(/# pass (\d+)/)?.[1]
assert(count, '无法从当前日志取得实测通过数')
const hashes = {}
for (const name of readdirSync(join(root, 'scripts')).filter(n => /(?:stable|classic|macdmg|legacy-helper|packaging-report|prepare-stable)/.test(n) && /\.(?:mjs|py)$/.test(n))) hashes[`scripts/${name}`] = createHash('sha256').update(readFileSync(join(root, 'scripts', name))).digest('hex')
for (const name of ['package.json', 'package-lock.json', 'build/afterPack.cjs']) hashes[name] = createHash('sha256').update(readFileSync(join(root, name))).digest('hex')
writeFileSync(join(out, 'packaging-code-sha256.json'), JSON.stringify(hashes, null, 2) + '\n')
copyFileSync(join(RELEASE_WORK, 'packaging-tests.log'), join(out, '打包测试记录.txt'))
const rows = r.artifacts.map(a => `| ${a.name} | ${(a.bytes / 1048576).toFixed(2)} MiB | \`${a.sha256}\` |`).join('\n')
const extra = Object.entries(comparison.installerOnlyFiles).map(([path, v]) => `- \`${path}\`：${v.bytes} 字节，SHA-256 \`${v.sha256}\`；${v.origin}。`).join('\n')
const text = `# DeskCode v${VERSION} 打包验收

本地交付，未发布、未打标签、未提交推送。本说明仅在当前四附件验证 PASS 且字节仍匹配时生成，不把 0.4.2 的历史报告当作本版结论。

## 附件与摘要

| 附件 | 大小 | SHA-256 |
| --- | ---: | --- |
${rows}

\`SHA256SUMS\` 与 \`SHA256SUMS.txt\` 内容一致，覆盖四个包；两个名称均保留。Mac 更新 ZIP 根为 \`DeskCode.app\`，Windows 免安装 ZIP 根为 \`DeskCode.exe\`。

## 正式身份与历史合同

产品名 \`DeskCode\`、包名 \`deskcode\`、版本 \`${VERSION}\`；Mac Bundle ID \`com.deskcode.app\`，ShortVersion/BundleVersion 都是 \`${VERSION}\`。Windows 应用与 NSIS 的 PE 数值 FileVersion/ProductVersion 均为 \`${PE_VERSION}\`，字符串版本分别读取核验。

NSIS 真实脚本头核对 GUID \`${nsis.guid}\`、安装位置键 \`${nsis.installLocationKey}\\InstallLocation\`、卸载键 \`${nsis.uninstallKey}\`、DisplayVersion \`${nsis.displayVersion}\`。沿用当前用户 one-click 安装、不提权、不删除个人数据的配置。

历史 helper 合同实际读取 ${legacy.historical.map(h => h.version).join('、')} 旧最终 ZIP 及对应历史源码，记录 commit 和摘要，再按历史参数确定性重编译。不要求额外版本侧文件或 EXE 版本 API；本版仍独立强制核验 PE 版本资源。这不等于旧客户端原生安装已通过。

## 本版最终附件验证

四个附件 ASAR SHA-256 相同：\`${r.sharedAppAsarSha256}\`。每个 ASAR 的 ${asar[0].outFilesByteIdentical} 个生产 out 文件与本次冻结指纹及工作树逐字节一致；根 manifest、生产依赖锁定、导入 AST 与禁止 SDK/捆绑 CLI/原生绑定规则均经过检查。

Mac ZIP 的字节、权限、链接目标与签名基线一致；DMG 实际解码 HFS+、只读 fsck 通过，${dmg.entries} 条目、${dmg.links} 链接匹配。${sig.machOCount} 个 arm64 Mach-O 代码页和 ${sig.codeResourceSeals} 个资源封印复验通过。Mac 为 ad-hoc 签名，不是 Developer ID 或公证。

Windows portable ZIP 和 NSIS app-64.7z 的 ${comparison.commonFileCount} 个共有负载文件逐字节一致。安装器唯一专用文件严格核对：

${extra}

应用为 x64；NSIS 为 x86 引导程序与 x64 内部负载。Windows 无商业 Authenticode 签名。

## 证据与边界

\`verification.json\`、\`build-provenance.json\`、\`signed-app-tree.json\`、\`mac-signatures.json\`、\`legacy-helper-contract.json\` 保存本次最终字节和历史合同证据；\`packaging-code-sha256.json\` 与 \`打包测试记录.txt\` 保存工具指纹及本次 ${count} 项通过、0 失败记录。

上述是 Linux 的真实归档和静态合同验收，不冒充原生 macOS 挂载、Gatekeeper、Windows 注册表安装、GUI 运行、用户 Mac 端到端、真实鉴权或外部模型质量测试。更新通道与桌面对话验收必须查看本次独立报告；未执行的项目不得从本报告推断已通过。
`
writeFileSync(join(out, '打包验收.md'), text)
console.log(join(out, '打包验收.md'))
