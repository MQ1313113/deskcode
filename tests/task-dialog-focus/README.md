# 新建任务弹窗：独立 Electron 真界面验收

此目录只增加测试，不修改产品代码、不打包、不提交、不使用共享 `out/`。挂载的是选定源码里的**真实生产 `App`、弹窗和 CSS**，不是另写一个模拟弹窗；Electron 主进程是测试专用的，`window.desk` 只接内存夹具，不接产品 main/preload。测试使用真实 Chromium 布局、原生键鼠事件、`webContents.insertText` 和 CDP IME。

## 快速运行

在仓库根目录执行（依赖已有 `node_modules`、Electron 和 Linux `xvfb-run`，不下载依赖）：

```sh
# 修复后的当前工作树。总耗时通常约 30 秒；不先运行 npm build。
node tests/task-dialog-focus/run.mjs --label current

# 看本机窗口（要求已有 DISPLAY），仍使用独立 HOME/userData。
node tests/task-dialog-focus/run.mjs --label current-visible --show

# 固定旧版本：先做源码归档，避免后续修 src/out 污染基线。
OLD=$(mktemp -d /tmp/deskcode-task-focus-old-XXXXXX)
git archive f1e03077110688542d65a0c3115bb803a0b8b47e | tar -x -C "$OLD"
node tests/task-dialog-focus/run.mjs --source-root "$OLD" --label old
# 旧版应退出 1；这是预期的真实 FAIL，不能把它当 PASS。
```

每次默认输出到 `tests/task-dialog-focus/artifacts/<label>-<timestamp>/`，不会覆盖之前证据。可用 `--report-dir <目录>` 指定位置（同名目录会覆盖同名文件，因此保存证据请选新目录）。退出码：`0` 全通过；`1` 验收失败；`2` 环境/构建/套件基础设施错误。`--help` 显示参数。

本次已提前归档的旧样本：`/tmp/deskcode-focus-old-f1e0307-956Wiw`。它来自产品修复前 `git archive HEAD`，并有 `.focus-snapshot.json` 标记；临时目录清理后请按上面的固定 commit 重新归档。**最终同一套件**的本次结果位置为 `artifacts/old-final/` 与 `artifacts/current-fixed/`：旧版 4/9 通过、5 项 FAIL，修复版 9/9 PASS；这些目录不纳入版本控制。首轮旧样本保留于 `artifacts/old-f1e0307/`，首轮 CDP trusted-end 驱动断言诊断保留于 `artifacts/current-driver-diagnostic/`，不应把该诊断误作最终产品结论。

## 覆盖范围

| ID | 验收 |
| --- | --- |
| `open-name` | 弹窗初开即名称获焦，实际经过两次后台刷新仍不被项目下拉抢焦。 |
| `continuous-input` | 主动点击名称后逐字符输入三段中英文，每段跨产品自身 900ms attention 刷新；焦点、完整值均必须保留。此项独立于初开焦点，能明确复现“点回名称仍约 0.9 秒跳走”。 |
| `ime-composition` | CDP `Input.imeSetComposition` 建立真实中文预编辑，跨两次实际刷新，再 `Input.insertText` 提交；断言 trusted compositionstart/update、compositionend 确实到达、名称完整及没有创建。CDP 提交产生的 compositionend 在本环境 `isTrusted=false`，如实保留，不将它伪称为 trusted。 |
| `explicit-project-radio` | 用户用原生下拉选择第二个项目，项目焦点跨两次刷新保留；显式选项目根目录 radio 后也不能被抢焦或篡改名称。 |
| `explicit-checkbox` | 新建弹窗实际是 radio、没有 checkbox；因此使用真实“移除活动任务”弹窗的确认 checkbox 验证显式勾选与焦点跨刷新保留，但**不确认移除、不停止任务**。活动状态只在内存。 |
| `tab-boundaries` | 原生 Tab/Shift+Tab 首尾双向绕回，额外各走 12 步不逃到背景。通过原生键导航定位边界，不调用 DOM `.focus()`。 |
| `restore-cancel` / `restore-escape` | 从侧栏、首页两种打开按钮进入；输入并跨两次刷新后取消/Esc，必须还焦到原始打开按钮，创建计数为零。 |
| `create-once` | 完整中英文名跨两次刷新后创建。内存桥接故意暂停响应，期间重复 Enter/鼠标点击并再跨两次刷新，桥接仍只调用一次；放行后真实侧栏任务名完整。 |

每项使用新页面、新内存夹具，失败后继续其他项，防止“初开焦点失败”遮盖其他问题。刷新不靠人为触发 `window.focus` 或合成事件，而是记录**真实产品定时器调用 `chat.attention()` 的次数**。所有输入、点击、键盘与 compositionstart 要求 `isTrusted === true`；compositionend 的 CDP 驱动差异见上表和下述边界。测试里的 JS 求值只做观察、准备观察器和释放夹具响应，不设置输入值、不派发 DOM 事件、不实现焦点修复。

## 证据和旧/新结果模板

- `metadata.json`：被测源码位置、git HEAD/status（归档可能无 `.git`）、产品版本、真正参与构建的 `App.tsx` SHA-256、隔离说明。每次先复制 `src/` 至独立临时快照再构建，不写原始源码或共用产物。
- `results.json`：总 PASS/FAIL/ERROR、Electron/Chromium 版本、每项断言、桥接调用、后台刷新计数和事件轨迹。
- `<case>.trace.json`：逐项焦点、输入/组合事件、输入值及桥接调用，可比较 `attentionReads` 变化和随后 `focusin`。
- 失败时额外保存 `<case>.failure.png` 和 `<case>.failure.html`。HTML 用于取证，不是应用副本、不能作为网页验收替代品。
- `results.template.json`：旧版 FAIL 与修复版 PASS 的记录模板，默认 `NOT_RUN`，须填真实运行结果；不会把预期结果伪装为实测。

建议旧/新对比时先看 `continuous-input.trace.json`：旧版输入 `Focus-` 后后台刷新导致焦点回到 `new-task-project`；修复版三段完整输入保留在 `task-title-input`。再看 IME、还焦及只创建一次等边界。

## 安全隔离和明确边界

每次运行新建临时 HOME、XDG 配置/缓存/数据、Electron userData/sessionData、临时源码副本和 Vite 构建目录，退出时删除；保留的只有测试报告。不会操作真实项目目录。夹具中 `/fixture-not-a-real-directory/...` 只是显示字符串，没有任何文件系统操作。创建任务只修改内存数组。文件、终端、账户、provider 等能力调用直接失败，并在结果中计数。

测试窗口拦截所有非 `file:`/`data:`/`about:blank` 请求、拒绝权限和新窗口，DNS 也禁外部解析，且不加载产品主进程；不连外、不使用账户或真实目录。

**不是完整安装包验收**：不验证产品主进程存储、系统目录选择、登录、网络、打包或远端。中文覆盖是真 Electron/Chromium 的 composition 输入管线，不是 OS 输入法候选窗、拼音选词或操作系统 IME 热键；没有用合成 `CompositionEvent` 假装真实输入法。当前固定用例不验证组合中按 Enter/Esc 的 OS 候选窗行为，Tab 边界只测非 busy 状态。`create-once` 验证渲染层至内存桥接恰好一次，不声明真实文件系统创建恰好一次。
