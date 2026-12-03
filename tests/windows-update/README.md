# Windows 更新链路原生黑盒回归

> 版本说明：原生更新助手及其独立测试仍通用。本页涉及 `window.api`、模型界面和 0.3.x 审批的可选 Electron/NSIS 测试封套仅用于历史版本，不是 0.4.x 终端界面的验收。终端版界面见 `tests/workbench/`；正式包内的终端组件见 `scripts/verify-terminal-release.mjs`。

本目录只包含测试、夹具和测试包安全封套，不改产品代码、日常 `build/dist` 脚本或发布流程。本地测试可直接运行。`tests/windows-update/windows-update-test.yml.example` 是供仓库维护者自行启用的工作流示例，目前未启用；若启用，**仅 `workflow_dispatch`，`permissions: contents: read`**，使用公开仓库 MQ1313113/deskcode 的公共 `windows-latest` runner。没有 push、PR、定时或日常构建触发，也不会自动提交、推送、发布或 dispatch。

## 默认：真正 Windows native helper smoke

在仓库根目录使用 Node 22+：

```powershell
node tests/windows-update/run.mjs
```

这条入口**不需要 `npm ci`、任何 npm 模块、GitHub Token、发布安装包下载或网络请求**。它从 `src/main/windows-updater/helper-resource.ts` 解析产品实际使用的 BASE64/SHA256 常量，校验 SHA256 和 PE GUI subsystem，执行同一个原生 helper。仅用 Windows PowerShell 自带的 .NET C# 编译器生成约数 KB 的真实 EXE 探针；不安装编译器，不改注册表或快捷方式。

已有独立 helper 也可运行：

```powershell
node tests/windows-update/run.mjs --helper C:\临时目录\DeskCodeUpdater.exe
```

可选验证 helper 源码的系统编译入口（公共 runner 已预装 Visual Studio C++；不是默认测试前置）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tests/windows-update/build-helper.ps1
node tests/windows-update/run.mjs --helper .cache/windows-update/DeskCodeUpdater.exe
```

产品官方生成资源的构建方式仍以 `scripts/build-windows-updater.mjs` 为准；测试的 MSVC 编译只输出独立临时 exe，不改嵌入资源或产品源文件。

### 默认覆盖

| 场景 | 真实受测行为和断言 |
|---|---|
| 原父进程不退 | 真实启动旧 `DeskCode.exe`，helper 获取准确进程句柄；运行产品原有 60 秒等待，不改循环或时间常量。超时后产品文件逐字节不变、原进程仍存活、没有新版启动，返回失败码和明确失败结果/日志。 |
| 正常应用 ZIP | 源目录含新 EXE、原生 helper 可读取的 `app.asar` 根 package.json 和新版资源。原父正常退出后，helper 实际替换文件；目标安装目录的新 EXE 能加载新版资源，且只启动一次。 |
| 特殊路径/自定义目录 | 目标和 source 路径含中文、空格、`& ! % ^ ' ( ) [ ]`；不使用 shell 代替原生 helper，不在路径中自行替换或删除特殊字符。 |
| 同名其他进程 | 另一个目录中的真实同名 `DeskCode.exe` 始终运行；不会被 helper 等待、杀死或混淆。 |
| 重复安装助手 | 原父仍存活时运行第二个实际 helper，目录互斥拒绝第二份；只有第一份能就绪、安装、重启。 |
| 父退出后的安装失败 | 实际用 Windows `FileShare.None` 锁住目标包文件；产品复制/移动失败后逆序回滚，原产品文件恢复；不重启旧版或假称成功。 |
| 真正启动失败 | 伪造 release 输入为可校验但 Windows 不可执行的 EXE；不 mock `CreateProcess`，实际触发启动失败。最终 `result.json` 必须为失败，不能残留重启前的 `installed` 假成功；没有启动成功日志。 |
| 用户数据 | 隔离 `userData` 的任务/设置逐字节保留；目标目录额外用户文件保留，不能被全量清理。 |

原生 helper 测试在正常机器上预计约 1–2 分钟，其中约 60 秒是必须真实等待的超时用例。它不冒充完整 Electron/NSIS 回归。安装前下载失败/取消等场景由其他测试负责，本目录不重复覆盖这些用例。

## 可选：真实 Electron 主进程 + IPC + 渲染器确认按钮

前置是**当前产品的实际 Windows 打包产物**，含 `DeskCode.exe`、`resources/app.asar`、runtime DLL 和外部依赖。已有产物即可运行，无需重新安装依赖：

```powershell
node tests/windows-update/run.mjs --electron --app C:\临时产物\win-unpacked
```

若需要从源码准备产物，只有这一可选闭环才需要仓库现有公开依赖：

```powershell
npm ci --registry=https://registry.npmjs.org/ --no-audit --no-fund
npm run build
node node_modules/electron-builder/cli.js --win --x64 --dir --publish never --config.directories.output=.cache/windows-update/package
node tests/windows-update/run.mjs --electron
```

测试只操作临时副本。它将测试包 metadata 设置为旧 `0.3.5` / 新 `0.3.6`，给临时 `app.asar` 加一个安全 bootstrap；bootstrap **原封不动加载实际编译的产品 `out/main/index.js`**，不是测试版 updater。Electron `app.isPackaged` 必须为 true；真实 preload 暴露 `window.api`，真实 IPC handler 检查/下载更新，真实 React “重启并更新”按钮发起退出协调，真实 `app.quit()` 退出，实际原生 helper 在原目录重启真实新版主进程一次。没有替换 Electron 的退出函数、IPC 安装处理器、helper 或确认对话框，也没有 `DESKCODE_UPDATE_DRYRUN`。

本地 release 服务只绑定 `127.0.0.1` 随机端口，支持 GitHub 风格 API、跳转、SHA256、HEAD 和分段 Range，检查没有 Authorization。产品 API/WEB/RAW/MIRRORS 全部指向该隔离服务。bootstrap 在每个 Electron session 上拒绝非本地请求，也拒绝 Node fetch、非本地 socket/DNS 和 `shell.openExternal`。隔离用户目录、Claude 配置、密钥环境和 PATH，不加载本机登录或全局 Claude CLI。任何被阻止的外部请求都计为测试失败，而不是悄悄当成通过。

下载完成后测试真实等待，检查尚未创建安装 pending、旧主进程未退出；随后点击真实界面按钮。新版必须在原目录出现一次，旧应用的 `will-quit` 必须在新版启动之前；实际操作记录只记录一次 `update.installed`，不能有正常更新误报失败；退出重启后历史/设置及额外用户文件保留。

为了快速，ZIP Electron 用例复用同一 runtime，release payload 覆盖 EXE 与完整实际 `app.asar`/unpacked 依赖；并非不同 Electron runtime 版本的 DLL 全量迁移测试。

## 可选：真实 NSIS 自定义目录闭环（仅 hosted runner）

在手动工作流勾选 `nsis`。这会在**公共 GitHub 临时 Windows runner** 中，基于真实打包应用副本和仓库现有 electron-builder/NSIS 配置生成两份真正安装器，使用 `/S --updated --keep-shortcuts /D=自定义目录` 创建旧安装，然后由真实产品更新链路选择新 `win-x64-setup.exe`、校验下载、启动实际 helper、运行实际 NSIS 和唯一重启。测试依赖真实 NSIS 创建的登记/卸载器，不能只用伪造登记冒充安装版。

此用例必须同时满足 `GITHUB_ACTIONS=true`、`RUNNER_ENVIRONMENT=github-hosted` 和 `DC_TEST_ALLOW_NSIS=1`，且开始时没有 DeskCode 的 HKCU GUID 登记；拒绝本机、self-hosted runner 或已有真实安装。测试安装/卸载只发生在 disposable runner；结束时实际运行本次卸载器并清理本次新建的 GUID。默认 native smoke 和本机可运行的 Electron ZIP 均不写安装登记。

入口（只供满足上述限制的 CI）：

```powershell
node tests/windows-update/run.mjs --installed --app C:\临时产物\win-unpacked
```

`0.3.5` 是测试包的模拟旧 metadata，主进程代码仍是当前改造后的实际产品 build；它**不是公开历史 0.3.5 发行安装器到 0.3.6 的兼容性认证**。本测试没有下载/执行任何真实用户的现有安装器，也未在受保护的 Program Files、HKLM 安装、不同 Electron runtime、大型在途任务/服务、重启或系统崩溃场景下验证。已有旧卸载登记歧义等产品预检由其他测试或手工矩阵验证。

## 日志、清理及离线自检

默认日志位于 `.cache/windows-update/results/helper/`，可选闭环位于 `electron-portable/` 或 `electron-installed/`；支持 `--report 输出目录`。包括中文测试输出、install.log、ready/result、启动计数或实际主进程事件、隔离用户任务/设置和本地请求审计。工作流只上传这些本次伪造数据的证据，不上传程序包、依赖、真实用户目录或凭据。

测试目录位于系统临时目录，带 `deskcode-win-regression-` 前缀；只按测试自己启动的准确 PID 清理，不按 `DeskCode.exe` 名称批量结束进程。若断电/强制中断，遗留临时目录可在确认相关测试 PID 已结束后手动删除。

Linux/macOS 可做以下框架自检，**不启动 Windows EXE、不模拟 Windows，也不产出 Windows 通过结果**：

```bash
node tests/windows-update/run.mjs --check
```

它检查实际嵌入 PE 的 SHA/GUI subsystem，以及 loopback release、跳转、Range 与拒绝 Authorization 的行为。直接在非 Windows 运行 native/Electron 测试会明确失败。

**当前交付验证状态：框架自检和脚本语法检查可在 Linux 完成；真正 Windows、Electron 和 NSIS 用例必须由你手动运行/dispatch 才能确认。可选 Electron 依赖的公共版本若暂不可获取，只影响可选 job；默认无 npm 的 native helper smoke 独立运行。**
