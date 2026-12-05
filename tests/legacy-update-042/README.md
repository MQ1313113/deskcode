# 旧稳定客户端更新路径独立验收

保留目录名 `legacy-update-042` 和隔离路径 `/tmp/dc042-legacy`，兼容既有验收命令。当前默认目标从 `package.json` 读取（0.4.3）；历史 0.4.2 附件必须显式 `--target-version 0.4.2`。原 `正式包验收.json` 是历史记录，不重写为本版结果。

测试不 build、不发布、不访问账号或秘密、不写真实安装目录。所有源码来自本地 git 历史，网络只在回环 HTTP。默认逐例移除自己的下载和解包副本，不改真实原附件。

## 当前四附件：精确 0.3.7 更新器

```bash
cd /home/ubuntu/deskcode-classic
node --experimental-vm-modules tests/legacy-update-042/run.mjs \
  --real-only --assets /home/ubuntu/deskcode-0.4.3 \
  --report /tmp/dc042-legacy/real-043-report.json
```

最终预期 **8 passed / 0 failed**：精确 `v0.4.0` 的 safeZip 合同检查两个 ZIP；精确 `v0.3.7` 的 updater/download 经 API 与 API 429 网页回退，分别让 Mac arm64、Windows portable、Windows installed 到 ready。

四包与清单必须为：

```text
DeskCode-0.4.3-mac-arm64.zip
DeskCode-0.4.3-mac-arm64.dmg
DeskCode-0.4.3-win-x64.zip
DeskCode-0.4.3-win-x64-setup.exe
SHA256SUMS.txt
```

先流式核对实际 SHA-256，再原样提供官方校验清单给模拟发布端。DMG 必须存在并匹配清单，但原更新器不应下载它。最多三级查找目录，不进入 node_modules、out 或已解包应用。

## 当前四附件：精确 0.4.2 更新器

```bash
node --experimental-vm-modules tests/legacy-update-042/run-042.mjs \
  --real-only --assets /home/ubuntu/deskcode-0.4.3 \
  --report /tmp/dc042-legacy/real-source-042-to-043-report.json
```

预期 **6 passed / 0 failed**，三个形态分别覆盖 API 与 429 回退。精确来源为已发布代码固定 commit `50646345c78edbe7f24b7d503f739ba925018b3a`；本地无 v0.4.2 tag，不虚构标签。保留 `app.isPackaged=true` 与原正式渠道约束，只在 Electron 网络边界把原请求的 GitHub 固定 origin 映射为本机 HTTP，映射记录写入报告。旧版本选包、校验、ZIP 预算与下载逻辑均用原源码执行，不手写替代。

`run-042.mjs` 的真实附件目录必须直接包含四包与清单。不安装、不启动 Windows helper/EXE。旧安装身份由独立 `scripts/verify-legacy-helper-contract.mjs` 的真实历史 ZIP/helper 与最终 NSIS/PE 验证补充，不能由 ready 结果推断原生安装已通过。

## 不需要真实产物的轻量矩阵

```bash
node --experimental-vm-modules tests/legacy-update-042/run.mjs \
  --report /tmp/dc042-legacy/fixture-043-report.json
node --experimental-vm-modules tests/legacy-update-042/run-042.mjs \
  --report /tmp/dc042-legacy/fixture-source-042-to-043-report.json
```

本次准备实际分别通过 **23/23** 与 **6/6**。0.3.7 夹具覆盖形态选包、DMG/错误架构诱饵、官方 SHA 与 digest、镜像坏内容重下、官方坏哈希拒绝、429/503 回退、旧 0.4.0 ready 手动重查当前版本、Mac 布局拒绝，以及原 macScript 的等待/备份/替换/不可执行回滚和原 afterRestartCheck。0.4.2 夹具只覆盖三形态 × 两通道到 ready，不扩张成完整原生安装验收。

## 历史 0.4.2 的重跑命令

```bash
node --experimental-vm-modules tests/legacy-update-042/run.mjs \
  --target-version 0.4.2 --real-only --assets /home/ubuntu/deskcode-0.4.2 \
  --report /tmp/dc042-legacy/historical-042-recheck.json
```

勿用当前默认目标检查旧包，再把版本不匹配当成产品缺陷；历史原报告与截图保持不变。

## 忠实执行与边界

`harness.mjs` 用 Node 原生 TypeScript transform 与 VM ESM linker 加载精确 git-show 源码，不以正则改写产品业务算法。Electron/store、OS/arch/execPath、Windows helper 探测、Mac open/xattr/ditto 只替换外部安全边界。Windows 探测是受控返回，ZIP 解包是 Linux unzip，Mac 更新脚本仅在自身目录用 cp -a 复制和可审计安全桩，不是真实 macOS/Windows。

不使用 Windows DRYRUN，因为旧 DRYRUN 会强制 ZIP 而跳过安装器形态。精确 0.3.7 的已知差异仍忠实记录：Windows 缺官方 SHA 拒绝下载；旧 Mac 缺 SHA 时允许直连且跳过校验、禁用镜像，不能假称旧版本更安全。所有正式交付必须提供官方清单。

真实附件只读；HTTP Range 流式传输，ZIP 按序解包，磁盘保护在解包前失败。0.4.0 ZIP 预算为 20000 entries、2 GiB 总计、512 MiB 单条，Mac 允许链接/Windows 不允许。不要在空间紧张时给 0.3.7 入口加 `--keep`。

依赖已有 Node 22.23.4（stripTypeScriptTypes/VM modules）、jszip、git 历史引用、Python 3、unzip、bash/cp，无须安装或下载工具。夹具通过不等于真包通过；只有真包命令成功、报告记录本版真实四包 SHA 与预期通过数后，才能声称当前附件完成通道验收。静态解包不代替 Gatekeeper、Windows ACL/注册表、用户 Mac 安装、真实网络和账号鉴权。
