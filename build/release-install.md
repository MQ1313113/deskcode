---

## 下载哪个文件

| 你的电脑 | 推荐下载 | 怎么装 |
| --- | --- | --- |
| Mac（M 系列芯片） | `DeskCode-{{VERSION}}-mac-arm64.dmg` | 双击打开，把 DeskCode 拖到 Applications |
| Mac（喜欢安装向导） | `DeskCode-{{VERSION}}-mac-arm64.pkg` | 双击 → 继续 → 安装，装好自动打开 |
| Windows 10 / 11（64 位） | `DeskCode-{{VERSION}}-win-x64-setup.exe` | 双击即装，不需要管理员权限 |

`.zip` 是给应用内更新用的，一般不用下载。`SHA256SUMS.txt` 可以用来核对文件是否完整。

## Mac 最省事：一行命令安装（不会出现任何“无法验证”提示）

打开「终端」（启动台 → 其他 → 终端），粘贴下面这行，回车：

```bash
curl -fsSL https://raw.githubusercontent.com/{{REPO}}/main/scripts/install-mac.sh | bash
```

它会自动下载最新版、用 GitHub 官方的 SHA-256 校验、安装到「应用程序」并打开。网络不好时会自动断点续传，直连太慢会自动换加速线路。已经装过的再执行一次就是升级，任务记录和设置都会保留。

## Mac 用 DMG / PKG 安装：第一次打开要放行一次

![Mac 首次安装图解](https://raw.githubusercontent.com/{{REPO}}/main/docs/images/mac-install-guide.png)

DeskCode 是免费开源软件，没有购买 Apple 开发者证书（每年 99 美元）做公证，所以第一次打开时 macOS 会提示 **“Apple 无法验证……是否包含恶意软件”**。这不代表文件损坏或有病毒，按下面做一次就好：

1. 在提示框里点 **「完成」**（不要点“移到废纸篓”）。
2. 打开 **系统设置 → 隐私与安全性**，滚动到页面最下面。
3. 在“已阻止打开 DeskCode”旁边点 **「仍要打开」**，再点「打开」并输入开机密码。

之后双击就能直接打开，应用内更新也不会再提示。用 `.pkg` 时被拦下的是安装程序本身，同样按这 3 步放行 `.pkg`，装好后 DeskCode 会自动打开、不会再提示。

> macOS 14 及更早的系统也可以在访达里 **按住 Control 点按** DeskCode → 打开 → 打开。macOS 15（Sequoia）起苹果取消了这个办法，只能用上面的“系统设置”方式。

## Windows

双击 `-setup.exe`。如果出现“Windows 已保护你的电脑”，点 **更多信息 → 仍要运行**（同样是因为没有购买代码签名证书，只会出现一次）。首次打开的「环境检测」会帮你装好 Git 和 Claude Code。

从 0.3.5 或更早版本升级时，如果反复弹出标题带 `find` 的黑窗口：先保存工作并重启 Windows，不要先启动旧版 DeskCode。直接用上表的 Windows 安装程序覆盖安装即可，不用卸载。免安装版用户可以把 Windows 压缩包解压到一个新的空文件夹，再打开其中的 `DeskCode.exe`。在左下角核对版本号；不要删除任务或应用数据目录。

## 已经装了旧版本

点 DeskCode 左下角的版本号 →「检查更新」即可。如果应用内下载一直失败，直接下载上面的 `.dmg` / `-setup.exe` 覆盖安装（或在 Mac 上执行那行命令），任务记录和设置都会保留。
