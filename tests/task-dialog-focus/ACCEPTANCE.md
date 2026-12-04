# 本次 Electron 焦点验收结果（2026-12-04）

同一最终脚本：旧版 `f1e0307` **FAIL（4/9）**；当前修复 **PASS（9/9）**；同源码再次独立启动复跑 **PASS（9/9）**。Electron 45.5.0 / Chromium 156.0.8078.109。全部运行的外部请求计数均为 **0**。

| 用例 | 固定旧版 | 当前修复 | 当前复跑 |
| --- | --- | --- | --- |
| `open-name` | FAIL | PASS | PASS |
| `continuous-input` | FAIL | PASS | PASS |
| `ime-composition` | FAIL | PASS | PASS |
| `explicit-project-radio` | FAIL | PASS | PASS |
| `explicit-checkbox` | PASS | PASS | PASS |
| `tab-boundaries` | PASS | PASS | PASS |
| `restore-cancel` | PASS | PASS | PASS |
| `restore-escape` | PASS | PASS | PASS |
| `create-once` | FAIL | PASS | PASS |

旧版 `continuous-input` 中，名称输入 `Focus-` 后第一次真实后台刷新就跳到 `new-task-project`。初开名称、中文 composition、目录 radio 的显式焦点同样失败；并非把其他测试失败当作核心复现。创建用例旧版在提交前焦点断言失败，不宣称旧版实际发生重复创建。

当前创建用例的完整名称为 `唯一创建-完整中文-Focus-123`，内存 `newTask` 桥接只有一次调用；等待响应期间经过两次后台刷新和重复 Enter/鼠标操作后仍只有一次，放行后真实侧栏完整显示。

中文预编辑用 CDP `Input.imeSetComposition` 与 `Input.insertText`，跨两次产品后台刷新。compositionstart/update 与 composing input 均 trusted；该 Electron 的 CDP 提交产生 `compositionend.isTrusted=false`，此限制保留在轨迹中，不伪装成 OS 候选窗完整验收。所有测试没有 DOM 合成事件。

## 证据

- 最终旧版：`artifacts/old-final/results.json`；截图 `artifacts/old-final/continuous-input.failure.png`；轨迹 `artifacts/old-final/continuous-input.trace.json`。
- 当前修复：`artifacts/current-fixed/results.json`。
- 当前复跑：`artifacts/current-repeat/results.json`。
- 旧版最初证据仍保留：`artifacts/old-f1e0307/`。首轮 trusted-end 驱动断言诊断保留：`artifacts/current-driver-diagnostic/`，不是最终产品失败。

旧版 App SHA-256：`c8b1ef96278dc27654a331029d67facb87090898808241a48a1fdfe7520b9390`。

当前及复跑 App SHA-256：`d6725cc0c3d900a0a491ff32e0dc51c12cb707cb3befbfdc4d4422be0f375d39`。

固定旧版源码归档：`/tmp/deskcode-focus-old-f1e0307-956Wiw`，也可随时由固定 commit 重新 `git archive`。运行方法见 `README.md`，结果填写模板见 `results.template.json`。

仅新增此测试目录；未修改产品、未写共享 out、未打包、未提交、未操作远端。结果针对真实生产 renderer + 内存桥接，不扩展为产品主进程持久化/OS 输入法/完整安装包验收。
