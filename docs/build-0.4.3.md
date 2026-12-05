# 0.4.3 本地构建交接

本文是构建准备，不是已完成发布报告。本次准备没有执行生产 build、四附件大型打包、目录清理、Git 提交或联网发布；既有 0.3.7/0.4.0/0.4.2 附件和测试证据均为历史材料。

## 版本与正式身份

唯一版本来源为 `package.json`（0.4.3）；锁文件两个根版本、Mac ShortVersion/BundleVersion、输出目录同步为 0.4.3。`scripts/stable-release-config.mjs` 从包版本派生 PE 数值版本 `0.4.3.0`、许可目录 `/tmp/dc043`、暂存目录 `release/stable/0.4.3` 和交付目录 `/home/ubuntu/deskcode-0.4.3`。旧 `/tmp/dc042/build.ready` 不能授权本版构建或桌面验收。

正式身份继续为 `name=deskcode`、`productName=DeskCode`、`appId=com.deskcode.app`、原 NSIS GUID `449b313d-1c20-4c5e-8cdd-2c697cb3c01e`。ZIP 根布局及两个 SHA 清单兼容名称不变。运行时显示版本取 `app.getVersion()`；`src/main/stableMigration.ts` 的 `pre-0.4.2-*` 是历史迁移备份命名，不应机械改成 0.4.3，也不需要本子任务改 src。

## 磁盘与工具

冷缓存时完整四附件流程保守要求 **8 GiB 可用空间**，不是已测得的 0.4.3 峰值。预算包含 Electron 平台解包、Mac app、Windows staging、HFS+ 临时映像、四附件暂存与交付副本，以及串行最终回验。旧 0.4.2 四附件合计约 464 MiB，仅能作为体量参考，不是本版包大小承诺。单独最终解包回验建议至少 **3 GiB 可用空间**。

2026-12-05 本次只读预检实际约 3.5 GiB 可用：元数据、锁文件、工具和历史缓存通过，完整打包磁盘项未通过。经核对上一版 staging（272/370 MiB）、四包合计、同版平台缓存与逐项解包流程，仅当前热缓存组合可使用 3.75 GiB 起步预算；冷缓存仍需 8 GiB。旧安装包及支持附件保留，不清理用户数据。 脚本在创建打包目录、重建 staging 前检查余量。

当前 Linux 环境已有：支持 `stripTypeScriptTypes` 的 Node 22.23.4、Python 3、zip/unzip、7z、Wine、MinGW gcc/objdump、HFS+ 工具、只读 libdmg/rcodesign 缓存、`/tmp/dmgpy/bin/python` 的 ds_store/mac_alias。桌面升级另需 Xvfb、unshare 与 `/tmp/deskcode-cli-compat/cli/node_modules/@anthropic-ai/claude-code-linux-x64/claude`（既有 2.1.335 夹具）；不要混淆本次功能独立验证用的 CLI 2.1.332。

## 轻量检查（不打包）

```bash
cd /home/ubuntu/deskcode-classic
export PATH=/home/ubuntu/.nvm/versions/node/v22.23.4/bin:$PATH
mkdir -p /tmp/dc043
set -o pipefail
npm run prepare:stable 2>&1 | tee /tmp/dc043/preflight.log
# 上一命令若磁盘不足会退出 1；先处理空间，不继续大型打包。
npm run typecheck 2>&1 | tee /tmp/dc043/typecheck.log
npm run test:packaging 2>&1 | tee /tmp/dc043/packaging-tests.log
xvfb-run -a npm run test:stable-updates 2>&1 | tee /tmp/dc043/stable-updates.log
node --experimental-vm-modules tests/legacy-update-042/run.mjs \
  --report /tmp/dc042-legacy/fixture-043-report.json
node --experimental-vm-modules tests/legacy-update-042/run-042.mjs \
  --report /tmp/dc042-legacy/fixture-source-042-to-043-report.json
node scripts/verify-legacy-helper-contract.mjs \
  --report=/tmp/dc043/legacy-helper-contract.json
```

本次已执行：`npm run typecheck` 通过，打包单元 **9/9**、稳定更新与旧身份 **15/15**、精确 0.3.7 更新器夹具 **23/23**、精确 0.4.2 更新器夹具 **6/6**，均 0 失败；三个旧实际 ZIP 的 helper 与历史源码、确定性重编译相同。轻量夹具通过不等于当前真实四包通过。旧更新器的测试只清除自身隔离用例，不修改真实用户或历史附件。

## 主代理批准后，唯一构建者执行

先完成源码与功能验收，所有源码、版本、构建文件及 `build/release-install.md` 定稿后才批准。下列命令是交接指令，本次准备未执行：

```bash
cd /home/ubuntu/deskcode-classic
export PATH=/home/ubuntu/.nvm/versions/node/v22.23.4/bin:$PATH
mkdir -p /tmp/dc043
set -euo pipefail
npm run prepare:stable
npm run typecheck
npm run test:packaging 2>&1 | tee /tmp/dc043/packaging-tests.log
# 仅由主代理在源码与功能验收通过后创建本版许可：
printf '0.4.3 source accepted by coordinating agent\n' > /tmp/dc043/source.ready
npm run build:stable 2>&1 | tee /tmp/dc043/build.log
npm run release -- --use-built --check-only
# 完整四附件一次串行打包，不联网发布：
npm run release -- --use-built 2>&1 | tee /tmp/dc043/packaging.log
```

`build:stable` 拒绝缺少本版 `source.ready`；成功后才写完整 out SHA-256 的 `build.ready`。打包只消费冻结 out，不重新编译。源码或构建输入变化、out 变旧、指纹不全或标志超过四小时均拒绝；请由唯一构建者重新 build，而不是手工伪造标志。

不要分别跑 `--only=mac`/`--only=win` 再当成四包发布；单平台流程会重写自己的校验清单。完整交付需要一次完整流程，四包共享同一 ASAR，并独立核对 PE、NSIS、Mac 签名、权限与链接。

## 最终附件与旧更新通道验收

```bash
cd /home/ubuntu/deskcode-classic
set -euo pipefail
node scripts/verify-classic-preview.mjs --out=/home/ubuntu/deskcode-0.4.3 \
  2>&1 | tee /tmp/dc043/final-verification.log
node --experimental-vm-modules tests/legacy-update-042/run.mjs \
  --real-only --assets /home/ubuntu/deskcode-0.4.3 \
  --report /tmp/dc042-legacy/real-043-report.json
node --experimental-vm-modules tests/legacy-update-042/run-042.mjs \
  --real-only --assets /home/ubuntu/deskcode-0.4.3 \
  --report /tmp/dc042-legacy/real-source-042-to-043-report.json
node scripts/write-packaging-report.mjs
node tests/stable-desktop-upgrade/run.cjs official
```

最终预期：0.3.7 真包入口 **8 passed / 0 failed**（含 0.4.0 ZIP 合同），0.4.2 真包入口 **6 passed / 0 failed**（三形态 × API/429 回退）。0.4.2 使用固定已发布源码 commit，不伪造不存在的本地 v0.4.2 tag；生产 GitHub URL 仅在 Electron 网络传输边界映射到本机 HTTP，旧业务算法和 packaged=true 语义不改。测试不联网、不启动 Windows EXE，真包只到 ready，不声称原生安装。

当前桌面升级输出写 `/tmp/dc043/desktop-upgrade.result.json`；只接受 0.4.3 冻结构建。`tests/stable-desktop-upgrade/REPORT.md` 与 evidence 是 0.4.2 历史记录，不得改数字冒充本版。新权限模式的桌面功能测试由主代理另行验收；上述历史续聊测试不能替代新模式测试。

报告生成器拒绝其他版本/非 PASS/缺少四附件的报告，当前文件数、大小、共有 Windows 负载数量及测试通过数均读取本次结果，不再写死旧「72 文件/8 项测试」。它重新核对附件 SHA 后才生成《打包验收.md》。

## 发布纪律

本任务仅准备本地交付：四包、`SHA256SUMS`、`SHA256SUMS.txt`、发布说明、新功能与使用提示及验证证据。不得执行旧联网发布入口、Git 提交/标签/推送，或据静态验收声称 Gatekeeper、公证、原生 Windows 安装、用户 Mac 端到端、真实鉴权或所有工具已测试。
