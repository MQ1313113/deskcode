# v0.4.0 通用 PTY 与原生打包验收

终端驱动为 `src/main/terminalPty.ts`，接口为 `openPty(id, cwd, cols, rows, onData, onExit)`。仅启动本机普通交互式 shell，不探测模型、程序、SDK 或认证状态，不注入命令，不读取凭证。`cwd` 由主进程传递并校验为现存绝对目录。终端环境直接继承；仅当 TERM 未设置时声明 `xterm-256color`。Unix 优先继承绝对路径 SHELL，默认 macOS `/bin/zsh`、Linux `/bin/bash`，最后 `/bin/sh`，参数为 `-l -i`。Windows 从继承的绝对 SystemRoot 下 System32 启动 PowerShell，回退 `cmd /D`，不使用 PATH 或 ComSpec。尺寸范围 1–1000，退出回调至多一次，重复 kill 和退出后的写入／调整尺寸为 no-op。

## 固定版本与原生布局

选定 `@lydell/node-pty@1.2.0-beta.18`，它基于同版本官方 node-pty，预编译为 Node-API，不按宿主 Electron ABI 重编译。前端固定 `@xterm/xterm@6.0.0` 和 `@xterm/addon-fit@0.11.0`。保留 jszip、mammoth、xlsx 通用预览依赖；旧模型、MCP、zod 依赖及其锁文件条目已移除。

`npm run prepare:pty` 默认实际获取 Linux x64、Windows x64、macOS arm64 三份原生分包。下载使用 package-lock 的 resolved URL 与 SHA512 integrity，缓存位于 `.cache/pty-native/`；不改动 node_modules，也不使用 npm 的强制跨平台安装。每次准备都会重新检查缓存包完整性，确认 Node-API 导出及 ELF／PE／Mach-O CPU 类型。Mac 同时校验 pty.node 和 spawn-helper 的嵌入 CodeDirectory SHA256 页签名，并将 spawn-helper 设为 0755。

`build/afterPack.cjs` 从 electron-builder 的目标平台／Arch 决定复制哪份分包，放到 `resources/node_modules/@lydell/`（Mac 为 `Contents/Resources/node_modules/@lydell/`）。整个原生包及其工作线程、ConPTY DLL／OpenConsole 都是 ASAR 外的真实文件；不依赖宿主平台的 optionalDependencies 被打进应用。PDB 调试文件不进入产物。主进程的 `app.asar/out/main/index.js` 可通过标准 Node 模块查找路径到达 Resources 下这份包。

在 Mac 原生构建时，钩子先对 PTY addon、spawn-helper 单独 ad-hoc 签名并严格验证，再签整个应用。Linux 交叉构建中，下载的两个 arm64 Mach-O 已有经逐页验证的链接器 ad-hoc 签名；完整应用应使用既有 `npm run release -- --only=mac`，由现有固定版本／校验和的 rcodesign 签名，再重新生成保留符号链接与执行位的 ZIP。仅运行 `dist:mac-zip` 的整个应用未必已完整签名，不能直接当作签名完成的正式发布包。既有更新助手、版本信息和发布程序保留不变。

## 可重现检查

```bash
npm ci
npm run prepare:pty
npm run test:pty
npm run test:pty:electron
npm run typecheck
npm run build
```

`test:pty` 包含 shell 参数／系统路径／环境继承／无命令注入／校验与生命周期单元测试，还会真的获取双平台分包并检验 ASAR 外布局及 Mac 签名篡改拒绝。

`test:pty:electron` 仅在 Linux x64 执行；使用项目现有 Electron 二进制，但把真实 app.asar 与 Resources 布局建立在仓库外的临时目录，并断言 wrapper、平台分包和已加载的 `.node` 三个路径均来自该隔离目录，而非项目 node_modules。覆盖真实 TTY、登录交互 shell、特殊字符工作目录、中文环境继承、多行／Unicode 输入、resize 113×37、Ctrl-C、退出码 7、重复 kill 和退出后 no-op。无 DISPLAY 时自动使用 xvfb-run。证据为 `.cache/pty-native/electron-smoke.json`，隔离目录会保留便于检查。

## Linux 交叉构建与正式发布

```bash
# 构建但不发布；保留既有发布工具
npm run release
# 单个平台构建
npm run release -- --only=mac
npm run release -- --only=win
```

Linux 构建 Windows NSIS 需可用 Wine（含 32 位支持）及 electron-builder 下载工具；无 Wine 时既有发布程序只生成 Windows ZIP。Mac DMG／PKG 使用既有项目内缓存工具，Mac 全应用签名仍由 rcodesign 完成。目标包准备不需要 MSVC／Xcode 或交叉 node-gyp。

Linux 冒烟不能代替 macOS／Windows 真机执行。在发布前分别启动 arm64 Mac 与 Windows 10 1809+ x64 成品，验收 PowerShell／zsh、pwd／Get-Location、中文、多行、全屏程序、窗口 resize、Ctrl-C、关闭会话和重启应用。Mac 用 `codesign --verify --deep --strict DeskCode.app` 检查全应用，并单独检查 `Contents/Resources/node_modules/@lydell/node-pty-darwin-arm64/prebuilds/darwin-arm64/spawn-helper` 的 0755 及签名。应用 ad-hoc 签名不是 Developer ID／公证，不应表述为已获 Gatekeeper 公证。

## 依赖来源

- [@lydell/node-pty 分包、版本与六平台预编译说明](https://www.npmjs.com/package/@lydell/node-pty)
- [microsoft/node-pty 官方 API、ConPTY 与线程安全说明](https://github.com/microsoft/node-pty)

测试会发送命令来验证终端，这是测试输入，不属于产品自动注入。所有测试只操作其专属缓存和临时目录；不 git 提交、不发布、不删除其他人的变更。
