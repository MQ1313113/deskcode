# DeskCodeClassicPreview 0.4.2-preview.1 本地预览安装说明

本版保留经典对话布局，仅复用自行安装的本机 Claude CLI，不附带 Anthropic、MCP 或其他模型 SDK，也不捆绑官方 CLI。请自行在原生终端完成 Claude 登录；安装包不会代为登录或接管账号。

## 独立安装身份

产品名 `DeskCodeClassicPreview`，应用标识 `com.deskcode.classicpreview`。Mac 应用为 `DeskCodeClassicPreview.app`，短版本 `0.4.2`、构建号 `402.1`。Windows 使用全新 NSIS GUID `8fb7ca35-cbe3-4e1b-97ad-13c5eb8ef421`，快捷方式和卸载项均为“DeskCodeClassicPreview（经典预览版）”。不得重命名为 DeskCode 或 DeskCodePreview，不得覆盖这两个产品的安装目录。

## Apple 芯片 Mac

下载 `DeskCodeClassicPreview-0.4.2-preview.1-mac-arm64.dmg`，先校验 SHA256，再打开映像，将 `DeskCodeClassicPreview.app` 拖入 Applications。仅支持 M 系列 arm64，不支持 Intel Mac。采用本地 ad-hoc 签名，**不是** Apple Developer ID 签名或公证。首次打开可能被系统安全策略拦截；请先核对来源和摘要，再按 macOS“隐私与安全性”中的明确提示允许打开。不要给其他版本执行全局清理或移除隔离。

只交付 DMG，不生成含旧产品路径风险的 PKG。Linux 上的真实 HFS+ 解包校验不等同于实际 Mac 挂载、Gatekeeper 放行或运行验收。

## Windows x64

下载 `DeskCodeClassicPreview-0.4.2-preview.1-win-x64-setup.exe`，先校验 SHA256，再运行安装器。本预览版按当前用户安装，不要求系统级提权；卸载时不清理已有应用数据。安装器未做商业代码签名，SmartScreen 可能给出未知发布者提示；仅在来源和摘要均确认后继续。Linux 上的 NSIS 解包、PE 架构和身份校验不等同于真实 Windows 安装运行验收。

## 校验与本地重打包

交付包含 `SHA256SUMS`、`SHA256SUMS.txt`、构建指纹、完整已签名 Mac app 文件树和验证报告。Linux 可执行 `sha256sum -c SHA256SUMS`，macOS 用 `shasum -a 256` 对照，Windows 用 `Get-FileHash -Algorithm SHA256 <文件>` 对照。

开发依赖按当前 worktree 的独立 `package-lock.json` 执行 `npm ci --offline --no-audit --no-fund`。无缓存时可去掉 `--offline`，不得复用其他分支的 lock 或装回 SDK。

打包者**不会编译源码**。唯一构建者完成构建后，用 `find out -type f -print0 | sort -z | xargs -0 sha256sum > /tmp/dc-classic/build.ready` 写完整指纹，再执行 `npm run release`。脚本核对全部 out 字节，生成 M 系列 DMG 和 Windows x64 NSIS，从最终安装器真实解包复核。`--only=mac` 或 `--only=win` 可单独打包，`--check-only` 只检查冻结输入与身份。

本地打包不创建 Release、不打标签、不推送、不上传、不生成正式更新清单。旧 `release publish`、在线安装脚本和稳定版 GitHub Actions 发布模板均已停用。正式版和旧预览版更新通道不属于本工具的允许范围。验收只用隔离临时目录，不使用真实用户目录或支付信息。
