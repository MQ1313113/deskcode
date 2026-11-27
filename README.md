# DeskCode

Claude Code 的桌面客户端。**免登录**：直接复用你电脑上已经装好、已经登录的 `claude`，不用再开终端敲命令。

- 左侧是任务列表，按项目（工作目录）分组；终端里以前聊过的会话会自动出现在这里，点开就能接着聊。
- 中间是对话，右侧是本次任务改了哪些文件、产出了哪些文件、任务进度和操作记录。
- Claude 生成的图片、文档、表格、网页、音视频可以直接在应用里预览，并一键另存、分享到微信 / 飞书。
- `Cmd/Ctrl + K` 搜索所有历史任务和对话内容。
- 支持 macOS（仅 Apple 芯片 M 系列）和 Windows 10/11。

> DeskCode 不内置、也不替代 Claude Code。它调用的是你本机的 `claude`，账号、登录状态、`~/.claude` 里的配置和 `CLAUDE.md`、MCP、技能等都和终端里完全一致。

---

## 一、安装

### 方式 A：下载安装程序（推荐，不需要装 Node）

到 [Releases 发布页](https://github.com/MQ1313113/deskcode/releases/latest) 下载对应系统的安装程序。

#### macOS（M 系列）

**安装程序（推荐）**：下载 `DeskCode-<版本号>-mac-arm64.pkg`，双击 → 继续 → 安装（会要求输入一次开机密码）。装好后 DeskCode 会自动打开，以后从「应用程序」或启动台打开即可。不需要手动拖动，也不需要执行任何命令。

> 因为没有购买 Apple 开发者证书，第一次双击 `.pkg` 时系统可能提示“无法验证开发者”或“Apple 无法检查其是否包含恶意软件”：点「完成」/「好」，然后打开 **系统设置 → 隐私与安全性**，滚到底部，在 “已阻止打开 DeskCode-….pkg” 旁边点 **仍要打开**，输入密码后安装程序就会出现。也可以在访达里 **按住 Control 点按** `.pkg` → 打开 → 打开。这一步只需要做一次。
>
> 安装程序会：退出正在运行的旧版 DeskCode → 安装到「应用程序」（覆盖旧版本）→ 清除“来自网络”的隔离标记 → 以你的身份自动打开。你的任务记录和设置不受影响，以后的版本可以直接在应用内更新。

**一行命令安装 / 升级**（喜欢用终端的话）：在「终端」里粘贴回车，会自动下载最新版本、校验 SHA-256、安装到「应用程序」并打开。用终端下载的文件不带隔离标记，所以不会出现任何“已损坏”“无法验证”的提示：

```bash
curl -fsSL https://raw.githubusercontent.com/MQ1313113/deskcode/main/scripts/install-mac.sh | bash
```

**zip 包（备用）**：`DeskCode-<版本号>-mac-arm64.zip` 主要给应用内更新使用。如果手动用 zip 安装：解压后把 `DeskCode.app` 拖进「应用程序」，再在「终端」执行一次 `xattr -cr /Applications/DeskCode.app`，否则首次打开会提示“已损坏”。

> 仍然打不开？再执行 `codesign --force --deep --sign - /Applications/DeskCode.app` 重新补签后重试（需要 Xcode 命令行工具，终端会提示安装）。

#### Windows

- **安装程序（推荐）**：下载 `DeskCode-<版本号>-win-x64-setup.exe`，双击即装。不需要管理员权限（装在当前用户的 `%LOCALAPPDATA%\Programs\DeskCode`），自动创建桌面和开始菜单快捷方式，装好后自动打开。卸载：设置 → 应用 → DeskCode → 卸载（不会删除任务记录和设置）。
- 如果出现 “Windows 已保护你的电脑”（SmartScreen）：点 **更多信息 → 仍要运行**。这是因为安装程序没有购买代码签名证书，只会出现一次。
- **免安装（备用）**：解压 `DeskCode-<版本号>-win-x64.zip` 到任意位置（比如 `D:\DeskCode`），双击里面的 `DeskCode.exe`。
- 需要先安装 **Git for Windows**（Claude Code 在 Windows 上依赖它）。没装也没关系，首次打开的「环境检测」会帮你装。

### 方式 B：从源码运行

需要 Node.js 20 或更高版本。

- macOS：双击 `start.command`（首次运行系统可能拦截，右键 → 打开）。
- Windows：双击 `start.bat`。
- 或者手动：

  ```bash
  npm install
  npm run dev        # 开发模式（热更新）
  # 或
  npm run build && npm run start
  ```

> 国内网络下载 Electron 慢的话，先设置镜像：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`（`start.command` / `start.bat` 已默认带上）。

### 自己打包

```bash
npm run dist:mac       # 在 Mac 上执行：生成 release/ 下的 .zip 和 .dmg（arm64），并自动做 ad-hoc 签名
npm run dist:win       # 在 Windows 上执行：生成 release/ 下的安装程序 -setup.exe 和 .zip（x64）
npm run dist:mac-zip   # 只打 mac 的 zip，可在 Linux 上交叉构建（Linux 上没有 codesign，需另用 rcodesign 补 ad-hoc 签名，或按上文在 Mac 上补签）
npm run dist:win-zip   # 只打 Windows 的 zip，可在 Linux 上交叉构建（安装程序 .exe 需要在 Windows 上打）
npm run release        # 一条龙：类型检查 → 打 mac 的 .pkg + .zip（自动 ad-hoc 签名）→ 打 Windows 的 -setup.exe + .zip → 生成 SHA256SUMS.txt（见「七、发布新版本」）
```

`npm run release` 在 Mac、Linux 上都能生成 mac 的 `.pkg`（不依赖 Mac 自带的 pkgbuild，Linux 上会自动下载并编译 bomutils 到项目的 `.cache/`）；在 Linux 上生成 Windows 的 `-setup.exe` 需要装 wine（含 32 位支持：`sudo dpkg --add-architecture i386 && sudo apt install wine wine32:i386`），没有 wine 时只出 zip。

---

## 二、第一次打开：一键环境检测

首次启动会自动弹出「环境检测」，依次检查：

| 项目 | 说明 | 缺失时 |
| --- | --- | --- |
| 操作系统 | 仅支持 Apple 芯片 Mac 与 Windows | 给出提示 |
| Claude Code 引擎 | 本机是否有 `claude` | **一键安装**（官方脚本 → Homebrew / winget → npm → npmmirror 镜像，依次尝试） |
| 账号 / 密钥 | `claude` 是否已登录，或是否配置了 API Key | **一键登录**：点按钮会在浏览器里完成授权，授权后自动重新检测 |
| Git | Windows 必需，Mac 建议 | 一键安装 |
| 网络连通 | 能否访问 `api.anthropic.com` | 提示设置代理（设置里可填代理、自定义 API 地址） |

全部通过后点「开始使用」。以后可以随时从左下角「环境检测」再打开。装不上时有「在终端中安装」兜底按钮，会把命令放进系统终端里让你亲眼看着跑。

---

## 三、怎么用

**新建任务**：左上角「新任务」→ 选择项目目录（最近用过的会列出来，包括你在终端里用过的目录）→ 输入需求 → Enter 发送。

- `@` 引用项目里的文件；`/` 选择斜杠命令；可直接粘贴或拖入图片。
- 中文输入法选字时按 Enter 不会误发送；`Shift+Enter` 换行。
- `Cmd/Ctrl + N` 新任务，`Cmd/Ctrl + K` 搜索历史，`Cmd/Ctrl + F` 在当前对话里查找，`Cmd/Ctrl + ,` 打开设置。

**接着终端里的会话聊**：你以前在终端里用 `claude` 聊过的会话会自动出现在侧栏里（按项目分组），点开就能看到完整历史，在下方输入框继续发送即可，沿用同一份历史（和 `claude --resume` 是同一个会话）。想回到终端继续，点右上角「在终端中继续这个会话」。

**同时跑多个任务**：每个任务是独立的 `claude` 进程，可以在后台并行。侧栏上能一眼看到谁在运行、谁在等你确认；顶部筛选「进行中」「待我处理」。

**同时有多个待确认事项**（比如 Claude 并行派出了几个子任务，各自要跑命令）：它们会叠成一摞，一次只显示一张，顶部显示“第 2 / 4 项”。用左右箭头、圆点，或键盘 `←` `→`（光标不在输入框里时）切换；处理完一张会自动看下一张；切走再切回来，填了一半的内容还在。命令 / 文件操作类还可以点「全部允许一次」（要再点一次确认）或「全部拒绝」；Claude 的提问和执行计划必须逐个回答，不参与批量。

**确认内容很长时**：卡片高度有上限，标题和底部的“允许 / 拒绝”按钮始终固定可见，只有中间内容滚动；内容没看完时底部会提示“还有内容，向下查看”，点一下直接跳到末尾。

**在应用里预览文件**：图片、PDF、网页、Markdown、代码、文本、CSV、Excel、Word、PowerPoint、音频、视频都能在右侧直接打开，不用跳到别的应用。

- 右上角可以刷新、全屏（`Esc` 退出）、关闭；底部「上一个 / 下一个」在这一轮的文件之间切换；左上角「文件」回到文件列表。
- 网页在隔离环境里运行（脚本能跑，但只能读取同一文件夹里的文件），可以在「网页 / 源码」之间切换。CSV 会自动识别 GBK 等中文编码；Excel 按工作表分页；PowerPoint 显示首页缩略图和每一页的文字。
- Claude 想用 `open` / `start` / `xdg-open` 打开文件给你看时（比如画完图想打开看效果），DeskCode 会改成在应用内预览，对话里显示为「在应用内预览」，不会再弹出外部应用。你也可以直接对 Claude 说“把文件展示给我看”。
- 回复里的图片和指向本地文件的链接，点一下就在右侧预览。

**输出文件：查看、另存、分享**：每一轮对话结束后，下方会列出这一轮生成、修改或展示过的文件——图片显示成卡片，其他文件显示成带类型标记的小标签。点一下预览；卡片上的「另存为」和「…」菜单，或者在文件上右键，可以：

| 操作 | 说明 |
| --- | --- |
| 预览 / 用默认应用打开 / 在访达（资源管理器）中显示 | |
| 另存为… | 选个位置保存一份副本 |
| 复制文件 | 复制文件本身，可以直接粘贴到微信、飞书、访达、桌面 |
| 分享 → 发到微信 / 发到飞书 | 把文件复制好并打开微信 / 飞书，在聊天窗口里 `Cmd/Ctrl + V` 粘贴即可发送；多个文件会先自动打包成一个 zip |
| 分享 → 系统分享…（仅 Mac） | 隔空投送、邮件、信息等 |
| 分享 → 复制文件路径 | |

右上角的回形针按钮打开「文件」页：这个任务里所有产出和改过的文件都在这里，可以多选后一起另存、打包成 zip 或分享。

**搜索历史**：`Cmd/Ctrl + K`（或在侧栏搜索框输入后按 Enter）打开全局搜索，一次搜遍所有任务的标题、你发过的消息、Claude 的回复和执行过的命令。可以按类型筛选，空格分隔多个关键词表示同时满足；选中结果按 Enter，会打开那个任务并跳到那条消息、高亮关键词。只想在当前对话里找，用 `Cmd/Ctrl + F`，Enter / Shift+Enter 上下跳。

**权限模式**（输入框下方的下拉）：

| 模式 | 行为 |
| --- | --- |
| 每次询问（默认） | 改文件、跑命令前先弹卡片，看清 diff 再选「允许一次 / 本会话内始终允许 / 拒绝」 |
| 自动接受编辑 | 文件修改自动通过，命令仍然询问 |
| 计划模式 | 只读分析，先给出计划，你批准后再动手 |
| 完全放行 | 不再询问任何操作。选择时会弹红色确认；**每次新建任务都会回到默认模式**，不会被带到下一个任务 |

**信任目录**：和终端里 `claude` 第一次进入某个目录时的 “trust this folder” 一致。第一次在一个新目录里工作会先问你是否信任；在终端里已经信任过的目录（记录在 `~/.claude.json`）不会再问。选了用户主目录、磁盘根目录（如 `C:\`）这类范围很大的目录会额外警告。

**站内信与操作记录**：

- 任何需要你出场的时刻（需要确认、Claude 向你提问、计划待批准、任务完成、任务出错）都会：在应用内产生一条站内信、弹出系统通知、让 Dock / 任务栏图标跳动并显示未读角标，窗口里还会出现醒目的横幅，可选提示音。需要你处理的消息会一直标为“待处理”，直到你处理完。
- 所有操作（你发了什么、Claude 调用了什么工具、你批准/拒绝了什么、任务怎么结束的）都会写入操作记录，可以按来源（我的操作 / Claude / 系统）筛选、关键字搜索，并**导出 CSV**。

**其他**：置顶、重命名、归档、搜索（右键任务）；右侧面板「改动」汇总本次任务改了哪些文件及 diff；「进度」显示 Claude 的待办清单；深色/浅色跟随系统。

---

## 四、版本检查与更新

当前版本号一直显示在**侧栏左下角**，点开可以检查更新、查看更新内容、跳到更新设置；有新版本时它会变色，并显示“新版本 vX”“下载中 xx%”“重启更新”等状态。

客户端启动约 8 秒后，以及之后每隔 6 小时，会到 GitHub 仓库的 **Releases** 里查看最新版本，和当前版本比较；发现更高的版本就提醒你。也可以随时点「检查更新」（左下角版本号或 设置 → 关于与更新）。

**落后好几个版本也是一步到位**：检查更新拿的是发布页上标记为 *Latest* 的那个版本，直接下载它的完整安装包，中间的版本会被跳过，不需要一个个升级；“更新内容”会把中间每个版本的改动都列出来。

**两种方式**（设置 → 关于与更新 → 发现新版本后）：

| 方式 | 发现新版本后 |
| --- | --- |
| 自动下载（默认） | 在后台下载并校验安装包，下载好后在站内信、顶部横幅和侧栏左下角给你**强提醒**，由你点「重启并更新」（不会擅自重启，更不会打断正在跑的任务） |
| 手动 | 只提醒（强提醒），由你点「下载并更新」才开始下载；也可以「跳过此版本」或打开发布页自己下载 |

**更新过程是否安全**

- 安装包必须通过 SHA-256 校验（对照 GitHub 给出的校验值或发布里的 `SHA256SUMS.txt`），不通过就丢弃，不会安装。
- 替换文件前会先把旧版本备份成 `DeskCode.app.old`（Windows 不需要）；新版本没有成功就地回滚；重新打开后，成功会提示「已更新到 vX」，失败会留下一条强提醒和日志（`updates/install.log`）。
- 你的任务、历史、设置、登录状态都在应用之外（见下一章），更新不会动它们。
- 应用自己下载的安装包不带“来自网络”的隔离标记，所以**第一次手动装好之后**，以后的更新不会再出现「已损坏」。
- 所有步骤（检查、发现、下载、校验、安装、跳过）都写进「操作记录」。

用 `.pkg` 或 `-setup.exe` 安装的版本同样支持应用内更新（`.pkg` 安装时已经把应用交给当前用户，所以更新时不用再输密码）。

**什么时候只能手动更新**（界面会直接告诉你原因）：从源码运行（`git pull` 后重启即可）；macOS 上应用还在“下载”文件夹或磁盘映像里运行（先拖进「应用程序」再打开）；Windows 装在没有写入权限的位置（如 Program Files）。

**网络不好 / 私有仓库**（设置 → 关于与更新 → 高级）：

- 提示“GitHub 访问过于频繁”：GitHub 接口对未登录的访问按**网络出口**限制每小时 60 次，共用的代理 / VPN 节点、公司或学校网络很容易被别人用完。从 0.1.3 起，额度用完会自动改走备用通道（github.com 的发布页和下载地址，不占这个额度），一般感觉不到；两条路都不通时会告诉你大约几点恢复。
- 访问 GitHub 要走代理：直接用「设置 → 网络代理」，更新也会走它。
- 下载太慢：可以填「下载加速前缀」（你信任的下载加速地址）。为了安全，**用了加速前缀时必须能从 GitHub 拿到校验值，否则拒绝安装**。
- 仓库是私有的（公开仓库一般不用填）：填一个只读 Token（GitHub → Settings → Developer settings → Fine-grained token，仓库权限只给 *Contents: Read-only*）。Token 用系统钥匙串加密保存。
- 想让客户端跟着你自己的仓库更新：把「更新源」填成 `用户名/仓库名`。**如果你拿到的安装包还没写死仓库地址（`package.json` 没有 `repository`），第一次要在这里填一次**；之后用你自己发布的安装包（见「七、发布新版本」）就不用再填了。

> 0.1.0 还没有更新功能，所以从 0.1.0 升到 0.1.1 需要像第一次安装那样手动装一次；从 0.1.1 起都可以在应用内更新。

---

## 五、数据放在哪

| 内容 | 位置 |
| --- | --- |
| 对话历史 | 直接读取 Claude Code 自己的 `~/.claude/projects/…`（DeskCode 不复制、不另存） |
| 置顶/重命名/归档、站内信、操作记录、设置 | macOS：`~/Library/Application Support/DeskCode/data/`<br>Windows：`%APPDATA%\DeskCode\data\` |
| 自定义 API Key | 用系统钥匙串/凭据管理器加密后保存（Electron safeStorage） |

卸载应用不会删除 `~/.claude`。

---

## 六、常见问题

- **提示“未找到 Claude Code”**：打开「环境检测」点一键安装；或在「设置 → claude 路径」里手动指定。
- **终端里 `claude` 能用，客户端提示没登录**：从桌面图标启动的应用拿不到你终端里的环境变量。DeskCode 已经会读取登录 shell 的环境；如果你的 API Key 是在非常规位置设置的，到「设置 → 额外环境变量」里再填一遍。
- **需要代理**：「设置 → 网络代理」。
- **检查更新提示“没有找到已发布的版本”**：仓库名不对、还没发布 Release，或仓库是私有的（需要在「设置 → 关于与更新 → 高级」填只读 Token）。
- **检查更新提示“GitHub 访问过于频繁”**：你所在网络的 GitHub 接口匿名额度（每小时 60 次，按网络出口计算）被用完了，通常是共用代理 / VPN 节点或公司网络里别人用的。0.1.3 起会自动走备用通道；0.1.1、0.1.2 遇到时可以等一会儿、换个代理节点，或直接点「发布页」下载最新安装包手动装一次。
- **想看底层日志**：「操作记录」页；或在终端里用 `DeskCode.app/Contents/MacOS/DeskCode` 启动查看输出。

---

## 七、开发者说明

```
src/main/       主进程：引擎（claude-agent-sdk）、环境检测与安装、存储、通知、操作记录
src/preload/    contextBridge
src/renderer/   React 界面
src/shared/     主/渲染共享的类型与时间线构建器
scripts/        fake-anthropic.mjs（模拟 Claude API）、fake-github.mjs（模拟 GitHub Releases）、
                e2e-start.sh（xvfb 里启动并开放 CDP 端口）、release.mjs（发布工具）
```

不需要账号的端到端测试：

```bash
node scripts/fake-anthropic.mjs &          # 模拟 Anthropic API（端口 8787）
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 ANTHROPIC_API_KEY=sk-ant-fake npm run dev
```

提示词里带「重构 / 问我 / 计划 / 写文件 / 慢」可分别触发读改文件+审批、向用户提问、计划确认、写文件审批、长输出（可点停止）。

更新功能的测试（不需要真实的 GitHub）：

```bash
node scripts/fake-github.mjs 8790 &        # 模拟 GitHub Releases；用 /tmp/fakegh.json 切换场景（版本、校验值、私有、被篡改……）
DESKCODE_UPDATE_API=http://127.0.0.1:8790 \
DESKCODE_UPDATE_DRYRUN=1 \                 # 走完整流程，但不真的替换/退出
DESKCODE_UPDATE_TARGET=/tmp/x/DeskCode.app \
DESKCODE_UPDATE_DELAY_MS=1500 \
npm run dev                                # 然后在设置里把更新源填成 fake/deskcode
```

### 发布新版本

**第一次：把代码放到 GitHub，并让客户端知道去哪检查更新**（在项目目录执行；仓库名可改；建议建成公开仓库，这样所有人的客户端不用填 Token 就能检查更新）：

```bash
git init -b main && git add -A && git commit -m "DeskCode 0.1.1"
gh repo create deskcode --public --source . --remote origin --push      # 没有 gh：先在网页上建一个空仓库，再 git remote add origin <地址> && git push -u origin main
npm pkg set repository="https://github.com/你的用户名/deskcode.git"      # 客户端默认到这个仓库检查更新（打包时写进安装包，所以要在打包之前设置）
git commit -am "chore: 设置更新源" && git push
npm run release:publish                                                  # 构建并创建 v0.1.1 的 Release
```

“交给 GitHub 构建”用的工作流放在 `scripts/github-actions-release.yml.example`（没有放进 `.github/workflows/`，因为推送工作流文件需要 GitHub 授权里有 `workflow` 权限，容易被拒）。想用的时候：在自己电脑上执行 `gh auth refresh -s workflow`，把它复制成 `.github/workflows/release.yml` 再提交即可。

以后每次发版：

1. 修改 `package.json` 的 `version`（例如 0.1.2），并在 `CHANGELOG.md` 里写好同名小节——这段文字会原样显示在客户端的「更新内容」里。
2. 提交并推送代码，然后二选一：
   - **在本机发布**：`npm run release:publish`（构建 mac + Windows 的 zip，mac 包自动签名，生成 `SHA256SUMS.txt`，并用 `gh` 创建 Release 上传；需要已执行过 `gh auth login`）。只想先构建不发布：`npm run release`。
   - **交给 GitHub 构建**（先按上面的说明启用工作流）：`git tag v0.1.2 && git push --tags`，会在 GitHub 的 Mac 和 Windows 机器上构建并创建 Release（这个工作流尚未在真实环境跑过，首次使用请看一眼 Actions 页面）。
3. 客户端应用内更新用的包名必须形如 `DeskCode-<版本>-mac-arm64.zip` / `DeskCode-<版本>-win-x64.zip`（上面两种方式都会自动满足）；tag 必须是 `v<版本>`。给新用户安装用的 `DeskCode-<版本>-mac-arm64.pkg` 和 `DeskCode-<版本>-win-x64-setup.exe` 也会一起上传（GitHub 工作流示例目前只打 zip）。

`release.mjs` 需要的辅助工具（如 Linux 上给 mac 包签名用的 rcodesign）会在首次使用时下载到项目内的 `.cache/`（带 SHA-256 校验），不会改动你电脑上的现有环境，删除 `.cache/` 即可还原。

### 路线图（第二阶段）

- **0.3.0：服务面板**——在会话里常驻一个面板，列出项目里的开发服务器、构建后的服务进程，点一下启动 / 停止，实时看输出、发送输入、看端口和状态，启动成功或异常退出都会通知你；退出应用时询问是否一并停止。
- 之后：git worktree 隔离（每个任务一份独立工作副本）、内置终端、文件树、MCP / 技能管理、定时任务。
