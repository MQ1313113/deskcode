---

## 下载与升级

- **Windows 64 位**：下载 `DeskCode-{{VERSION}}-win-x64-setup.exe` 安装；免安装版用 `DeskCode-{{VERSION}}-win-x64.zip`，须先完整解压。
- **M 系列 Mac**：建议用安装向导 `DeskCode-{{VERSION}}-mac-arm64.pkg`。也可打开 `.dmg`，把 DeskCode 拖到「应用程序」。不支持 Intel Mac。Mac 包采用本地签名，未经 Apple 公证；请核对下载来源。如系统拦截，可参照[首次打开图解](https://github.com/{{REPO}}/blob/main/docs/images/mac-install-guide.png)。
- 在[本仓库发布页](https://github.com/{{REPO}}/releases/tag/v{{VERSION}})下载。`SHA256SUMS.txt` 列出每个包的 SHA-256。Windows 若提示未知发布者，请先核对来源和校验值，再决定是否继续。

**从 0.3.x 升级是工作方式的改变。** 请先保存正在进行的工作并正常退出；如果旧版仍有常驻服务，请在旧版先妥善停止。新版不会替你恢复旧模型会话，也不删除旧记录、凭据或工作文件。不需要卸载旧版，更不要清理用户数据。如果你仍需要原来的聊天、审批卡片或对话全文搜索，可以暂留在 [0.3.7](https://github.com/{{REPO}}/releases/tag/v0.3.7)。

0.3.5 或更早的 Windows 版若反复弹出带 `find` 的黑窗口，先保存工作并重启电脑，不要先启动旧版，直接覆盖安装新版。免安装版可解压到一个新的空文件夹。
