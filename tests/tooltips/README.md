# 统一悬停帮助：真实 Electron UI 回归

直接使用项目已安装的 Electron 和**已有 `out/` 产物**，不新增依赖、不执行构建、不改源码或产物。`webContents.sendInputEvent` 驱动真实 Chromium 鼠标、Tab、Escape 和滚轮；不是 jsdom，也不使用合成 DOM 输入事件。

## 运行

从项目根目录执行：

```bash
node tests/tooltips/run.mjs --check      # 只检查语法、Electron 和已有产物，不执行行为回归
node tests/tooltips/run.mjs              # 完整回归
node tests/tooltips/run.mjs --repeat 3   # 每轮全新用户目录，验证可重复执行
```

Linux 没有桌面显示时使用已有 Xvfb：

```bash
xvfb-run -a node tests/tooltips/run.mjs --repeat 3
```

仅当隔离的 Linux 测试环境因 Chromium 沙箱配置无法启动时，可显式使用 `DC_TOOLTIP_NO_SANDBOX=1`；默认不关闭沙箱。

`DC_TOOLTIP_BUILD_DIR` 可指定其他**已经构建完成**的 `out/` 目录，必须包含 `main/index.js`、`preload/index.js` 和 `renderer/index.html`。如果产物缺失或尚未包含统一提示，先协调构建，然后再运行；脚本绝不自行构建。`DC_TOOLTIP_REPORT_DIR` 可指定 `tests/tooltips/` 内的报告目录。

## 覆盖与隔离

13 项覆盖真实设置按钮及 Modal 关闭按钮、约 450ms 延迟、Tab 聚焦立即显示、Escape 第一回只收提示而第二回关闭真实对话框、原始点击/冒泡不被吞、嵌套子元素和跨按钮移动、提前移开取消定时器、真实容器滚动、四角/超长内容定位、动态描述修改/删除、动态挂载及卸载、ARIA 按需追加和既有描述恢复。

悬停在 250ms 时应尚不可见，出现时间允许 350–750ms 的调度误差；键盘显示等待上限为 200ms。真实对话框先等待其入场动画结束，再发送 Tab；不会把尚不可见的动画帧当作键盘延迟。

DOM 夹具只提供按钮、描述节点和滚动容器，**不实现提示功能**。启动封套仅固定 `env:check` 与 `models:list` 两个非受测 IPC，避免没有 Claude 时迟发的环境向导和真实认证/模型 CLI；设置弹窗、提示控制器及点击/Escape 处理均来自真实构建。账户环境变量、HOME、Claude 配置和应用用户数据被隔离，Chromium/Node 网络及真实 Claude 探测被阻止。不会发任务、登录或访问远程账号。

## 结果

全部通过退出码为 `0`，任一失败、启动失败或超时为非 `0`。每轮最多 180 秒；结束/超时只退出或终止本测试进程树，不按进程名终止其他应用，不留下常驻服务。临时用户数据在系统临时目录创建并清理。

报告默认位于 `tests/tooltips/artifacts/<时间>/run-N/`：`summary.json`、`hover-timing.json`、`events.jsonl` 与 `electron.log`；失败额外保存状态 JSON、DOM HTML 和真实窗口 PNG。`events.jsonl` 中 `blocked-cli-probe` 是隔离封套主动拒绝 CLI 的预期记录。

已在本环境 Electron **45.5.0** / Chromium **156.0.8078.109** 的已有产品构建上连续两轮通过全部 13 项；没有重建。Windows/macOS 的入口无专用依赖，但尚未在这两个系统验证。
