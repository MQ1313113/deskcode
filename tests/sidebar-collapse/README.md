# 项目任务列表默认收起回归

```bash
node tests/sidebar-collapse/run.mjs --check
DC_LAYOUT_NO_SANDBOX=1 xvfb-run -a node tests/sidebar-collapse/run.mjs --build
```

`--build` 只写 `tests/sidebar-collapse/.harness/.build`，不写生产 `out/`。后续不带 `--build` 可复用该构建；产品源码改变后必须重新构建。仅在不能启用 Chromium 沙箱的隔离 Linux 环境设置 `DC_LAYOUT_NO_SANDBOX=1`。报告路径由 `DC_LAYOUT_REPORT_DIR` 指定，必须在本测试目录内。建议使用 `xvfb-run -a`，避免并行 Electron 的窗口焦点互相影响。

## 受测产品与夹具

`run.mjs` 复用 `tests/task-panel-layout` 的 launcher、隔离封套与仅暴露原始 Zustand store 的构建配置，生成时校验模板契约。使用原产品 main、preload、renderer、CSS、Sidebar、搜索、提醒、新建项目弹窗和所有交互处理器，不复制或替换产品开合算法。

启动前在临时 userData 磁盘保存 12 条任务元数据、4 个项目（含空项目）及一条关联任务的站内信。初次进入由真实产品 store 初始化及真实任务/项目/提醒 IPC 加载；不是启动后把任务塞进 store 来冒充历史恢复。运行中仅针对异步新组、运行/等待状态使用 store 数据注入，不启动远程模型。新增项目通过真实弹窗、原生输入与创建按钮写入临时文件夹。

原有 8 项行为用例覆盖：

1. 初次启动保留完整侧栏、所有项目标题与历史；任务和空项目提示默认隐藏。
2. 两组独立单击、Enter、Space 展开/收起，展开动作不切任务。
3. 真实任务刷新、`tasks:changed` 推送与原生切任务不改变普通手动状态；真实新项目、异步新组默认收起。
4. 搜索临时展开、手动折叠、刷新保持；换词重置临时状态；异步新匹配组默认展开，清空恢复普通状态。
5. 进行中/待我处理临时展开、可手动折叠、切筛选重置；异步新运行组展开，回全部恢复普通状态。
6. Shift 范围选择只包括当前可见行，跳过中间收起组及 8 条上限以外任务；“显示更多”仍有效。
7. 站内信和全局历史搜索入口不被项目收起影响，均能原生打开隐藏组内任务。
8. Renderer 重载后普通初始全部收起；历史和新项目仍在，无渲染异常。

所有受断言交互通过 `webContents.sendInputEvent` / `insertText` 输入，并校验 `isTrusted`、目标命中、可点击几何；不使用 DOM `.click()` 或合成键盘事件。输出 `summary.json`、`native-input.json`、`snapshots.json`、初始截图和失败截图/DOM。复用 launcher 同时生成源码/生产 out 哈希与 `integrity.json`，验证临时 profile 清理、out 不变及源码运行时不变。

## 旧回归兼容

`tests/helpers/sidebar.cjs` 是旧套件的共同用户动作：先找任务所属项目标题，必要时用各套件原来的原生点击展开，再找任务。未删减原来的任务切换、异步回包、草稿、权限或保存断言。

- `effort-ui/suite.cjs`：两个含任务切换的用例在点击前展开。
- `task-panel-layout`：不从侧栏选择任务，只检验侧栏整体宽度/拖动；无需更改预期。
- `tooltips`：受测目标是设置、Modal 和 tooltip 夹具，没有默认展开依赖；无需更改预期，可复用本套件隔离构建：

```bash
DC_TOOLTIP_BUILD_DIR="$PWD/tests/sidebar-collapse/.harness/.build" \
  DC_TOOLTIP_NO_SANDBOX=1 xvfb-run -a node tests/tooltips/run.mjs
```

本机是 Linux Electron，renderer reload 验证重入初始化，不宣称独立操作系统进程重启或原生 Windows/macOS 系统标题栏验收。权限迁移、更新安装包、发布和不相关回归不由本套件执行。

## 服务运行标记

另有 4 项检查：在临时工作目录通过真实服务接口启动、重启和停止一个有时限的本地休眠进程，核对折叠显示、鼠标悬停、共享目录归属、重载及「进行中」筛选；再通过受控服务快照检查多服务、异常退出、审批与未读并存、窄侧栏、旧记录、独立目录、置顶和归档。示例截图保存在本次报告的 `activity.png`。

## 文件视图

2 项检查用临时文件和受控任务输出记录，走真实的文件状态和预览接口。验证输出筛选、文件类型、按路径去重、已删除文件、仅有源码时的提示、范围内全选、切换清空选择、预览返回和任务隔离。截图保存在本轮报告的 `output-files.png`。独立的扫描与分类检查运行 `node tests/output-files/run.mjs`。
