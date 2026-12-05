# DeskCode 0.4.3 安装与更新

> 本说明随 0.4.3 本地发布候选准备，不表示远端已发布。正式发布后从原客户端更新，或使用已核对来源和 SHA-256 的本版交付文件。0.4.2 原说明保留于仓库 `docs/releases/0.4.2-install.md` 历史档案。

## 从原客户端更新

使用 `0.3.7` 或 `0.4.2` 时不用先卸载、清理数据，也不用先安装 `0.4.0`。打开原 **DeskCode**，点左下角版本号 →「检查更新」，确认目标为 **v0.4.3**。点「下载并更新」，等下载和校验完成，保存工作，再点「重启并更新」。后台自动下载也仍由你决定何时重启；重启会结束正在运行的任务。完成后左下角应显示 **v0.4.3**。

Mac 从「应用程序」里的 `DeskCode.app` 启动，不从 DMG 内运行；安装位置必须可写。Windows x64 个人安装版使用安装器，免安装版使用 ZIP，不自动转换形态。系统级安装、权限不足或安装登记不一致时，请按客户端安全提示从[正式发布列表](https://github.com/MQ1313113/deskcode/releases)选择已正式发布的版本手动处理，不删除个人数据。

## 首次或手动安装

| 设备与形态 | 本版附件 | 使用方法 |
| --- | --- | --- |
| M 系列 Mac | `DeskCode-0.4.3-mac-arm64.dmg` | 打开后把 `DeskCode.app` 拖入「应用程序」 |
| Mac 应用内更新 | `DeskCode-0.4.3-mac-arm64.zip` | 原客户端自动选择，根目录为 `DeskCode.app` |
| Windows x64 个人安装版 | `DeskCode-0.4.3-win-x64-setup.exe` | 按原安装位置覆盖安装 |
| Windows x64 免安装版 | `DeskCode-0.4.3-win-x64.zip` | 手动使用时完整解压到空目录，打开其中 `DeskCode.exe` |

未提供 Intel Mac 安装包或本版 PKG。Mac 使用 ad-hoc 签名，未获得 Apple Developer ID 签名或公证；Windows 安装器没有商业代码签名。系统可能提示未知发布者，请核实来源和校验值，不关闭全局安全保护。本文不声称本版已经完成用户 Mac 或原生 Windows 端到端安装。

## 校验文件

`SHA256SUMS` 与 `SHA256SUMS.txt` 内容相同，均列出四个包的 SHA-256，保留两个名称和标准两空格格式，不替换成预览版名称或另一套 `latest.yml`。

手动下载后，在同目录使用对应命令核对：

```sh
# macOS：与清单中的对应条目比较
shasum -a 256 DeskCode-0.4.3-mac-arm64.dmg
# Linux 或已有 sha256sum 的终端
sha256sum -c SHA256SUMS.txt
```

```powershell
# Windows PowerShell：与清单中的对应条目比较
Get-FileHash .\DeskCode-0.4.3-win-x64-setup.exe -Algorithm SHA256
```

## 数据与权限

正式版继续使用原 `DeskCode` 数据目录；`DeskCodeClassicPreview` 的独立数据不会自动合并。升级不搬移项目文件、不扫描未登记的终端聊天。旧聊天是否可恢复依赖本机仍保存与该任务匹配的记录；未落盘的消息无法补回。已有目录首次继续工作可能需重新确认信任。

新「完全允许（当前任务）」必须显式确认，升级不会给旧任务自动开启。它不是操作系统沙箱，命令仍使用当前账户权限。开启、取消和切回方法见《新功能与使用提示》。不内置 CLI、不代登录、不改变 CC Switch 配置。
