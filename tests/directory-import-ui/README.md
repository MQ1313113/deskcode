# 目录导入 renderer UI 回归

运行 `node tests/directory-import-ui/run.mjs`。需要已安装项目依赖、Electron 与 `xvfb-run`。运行器将 renderer 单独构建到新的 `/tmp/deskcode-directory-ui-*` 目录，Electron 的 HOME、userData、Chromium 配置和报告也全部在该目录；不会写入仓库共享 `out/`，不加载应用 main/preload，不扫描或修改真实项目。

该层使用真实 Electron 页面和可信鼠标、键盘事件操作实际 App。桥接由 `fixture.cjs` 提供确定性候选；系统目录选择器返回由 fixture 模拟，所以这不是原生 IPC、目录扫描、路径安全、原子写入或打包兼容性的验收，这些由 `tests/directory-import-e2e/` 等集成层负责。

覆盖场景包括首页/侧栏入口、无项目且 Claude 不可用、首页稳定输入、打开不自动调用 picker、默认全不选、普通目录必须显式指定类型、候选完整路径和扫描范围、已登记任务保留归属、父项目未列入的阻止与提示、未勾选所需父项目的明确告知、重复确认保护、成功计数与侧栏刷新、取消与还焦、读取/确认/取消/刷新失败、空预览、重复候选和旧 bridge 缺少接口的兼容。最后断言未调用任何项目打开、工具启动或自动消息接口，并验证点击和输入事件均为可信事件。

成功报告为该临时运行目录下的 `summary.json`，路径会打印在终端。QA 选择器契约另见当前任务的 `/tmp/deskcode-dir5-ui-contract.txt`；同名行内控件应通过 `import-row[data-path="..."]` 限定。
