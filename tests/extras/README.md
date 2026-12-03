# v0.4.0 Extras 验收

先执行 `npm run build`，再在 Linux 沙箱运行 `node tests/extras/run.mjs`。运行器创建 `/tmp/deskcode-extras-*` 的全新 HOME、userData 与应用夹具，不读取实际用户目录，不调用模型、不发布、不替换应用。

测试运行实际构建的 `out/main/index.js`、`out/preload/index.js`、实际 React ExtrasPanel 与实际服务子进程。原生文件选择器与确认对话框使用确定性夹具。PDF 的 `shell.openPath` 使用观察夹具，检查只打开验证后的私有 `.pdf` 副本；测试不会启动系统 PDF 阅读器，因此不证明外部阅读器兼容性。

覆盖保存定义不运行、取消启动不运行、真实 Python 服务 stdout、旧模型敏感环境不继承、停止后 PID 消失、未授权目录拒绝、HTML 在实际 UI 按静态文本显示、任意路径和失效 token 拒绝、文件身份与符号链接替换拒绝、非当前主窗口拒绝、公共更新源与不自动检查。

## 实际保留范围

**服务**：手动新增名称/命令/目录、原生确认启动、停止、显示 stdout/stderr 合并的近期输出、导出当前日志尾部。最多 50 个定义；定义写在全新的 `workbench-extras-v1/manual-services.json`；不导入旧服务，也不自动启动、接管旧 PID、读取 `.env` 或登录 shell。UI 日志显示最近 256 KB，当前运行磁盘日志最多 2 MB，每次启动重置当前日志。不提供服务 stdin、自动探测、就绪端口检测、CPU/内存统计、模型读取/分析、跨退出保持运行。POSIX 停止同一进程组，Windows 以 taskkill /T 结束进程树；自行脱离进程组/另建系统服务的命令不受托管保证。退出统一确认停止或取消。

**文件**：原生主动选择单个文件后授予绑定当前主窗口、30 分钟有效的随机 token。没有任意路径读取接口、目录遍历、`dcfile://local` 协议或 HTML 资源访问。图片以 data URL 显示；HTML、代码、Markdown、SVG 为静态文本；CSV/Excel 为有行列预算的静态表格；DOCX 提取纯文本；PPTX 提取页文本并可能显示系统静态缩略图；不注入 Office HTML，不渲染脚本或远程资源。图片/PDF 上限 32 MB，Office 上限 40 MB，文本最多 1 MB；ZIP Office 另做 64 MB 展开预算、路径及链接预检。PDF 只显示 macOS/Windows 系统提供的静态缩略图，系统不支持时明确说明，并提供用户再次确认后的系统阅读器打开；不是多页内嵌 PDF 渲染。没有音视频、分享、拖拽发送模型、聊天附件自动扫描。

**更新**：沿用公共 GitHub 发布、官方 SHA-256、多连接续传与校验后镜像回退、Windows GUI 助手 portable/NSIS 两种安装形态与回滚、macOS 等待原应用退出/备份/替换链。macOS 同样必须取得官方 SHA-256，并在安装前复核缓存包与 exe/asar；原进程等待超时禁止替换。检查、初次下载、重启必须由用户点击；已主动开始下载的网络失败允许有限次续传重试。无后台自动检查/初次下载，无旧 Key/Token/代理继承、私有仓库支持或模型设置。更新安装通过核心 `requestWorkbenchQuit(prepare)` 协调，所有可取消询问必须在 helper 启动前结束。

## 平台验收边界

本脚本是 Linux 上的真实 Electron 服务与预览安全验收；不证明 Windows 原生 helper 或 macOS 原生替换已在对应平台运行。`tests/windows-update` 的历史平台夹具仍有旧窗口 API/版本假设，需要针对 v0.4.0 更新后在 Windows 运行。macOS/Windows 缩略图是否可用由系统能力决定，完整 PDF 的安全 fallback 已在本测试验证代理边界。

## 其它安全测试

```sh
# Node.js 22.13+ 类型剥离加载纯 ZIP 模块；无网络、无安装。
node --experimental-strip-types tests/extras/zip-security.mjs
# 可选：校验仓库缓存的旧正式 ZIP 仍兼容新预检。
node --experimental-strip-types tests/extras/zip-security.mjs release/DeskCode-0.3.7-mac-arm64.zip release/DeskCode-0.3.7-win-x64.zip
# 回环 HTTP Release + 实际更新 IPC/下载器 + 临时 fake .app dry-run。
node tests/extras/run-update.mjs
```

ZIP 测试覆盖展开预算、路径越界、本地头/中央目录不一致、符号链接越界/循环/链接父目录写入和正常 macOS Framework 别名。已实际用现有 0.3.7 macOS 与 Windows ZIP 验证兼容。

更新测试不访问外网、不替换真实应用：未主动点击时请求数为零；没有官方 SHA-256 时连资产都不下载；实际回环发布检查、多连接/Range 下载、哈希校验与解压；取消重启不替换；通过真实核心退出 prepare 执行原 macScript 到临时 fake `.app`，检查备份与内容替换且 dry-run 不退出。它仍不是 Windows 助手或真实 macOS 平台验收。

基础 Electron 测试目前还覆盖真实窗口关闭：取消退出后服务仍运行，确认停止并关闭后 PID 消失，执行的是产品协调器而非替换的 IPC 或 `app.exit`。
