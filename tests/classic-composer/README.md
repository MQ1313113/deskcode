# Classic Composer 回归

在仓库根目录运行：

```sh
node tests/classic-composer/run.mjs
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.web.json
```

测试使用 Vite 临时服务及真实 Electron/Chromium，挂载实际 `NewTask`、`TaskView`、`Composer` 和原有 `TrustDialog`。只替换 IPC，不启动 CLI、不调用模型、不打包、不写 `out/`；Vite 缓存和 Electron 用户数据均位于临时目录，退出后清理。无 DISPLAY 时使用 `xvfb-run`。

覆盖：取消信任后恢复精确原文本、图片和文件；新建失败/IPC rejection 不离开首页且不重试；同一事件循环双击与 Enter 防重；信任持久化等待期间取回草稿取消尚未派发的续发；信任回调一次性；任务草稿隔离和焦点保持；异步预检期间切换任务不会错发；任务文件附件转发；派发失败手动恢复且不自动重试；原任务卸载后旧确认不可续发；未选项目首页输入与默认工作区；复制续聊命令 IPC；历史 `deskcode_error` 经真实 history/store/timeline 路径显示。

`取回上条草稿` 只恢复，不发送，也不撤回已经派发的消息；会取消尚未派发的信任续发。如果输入框已有另一份内容，取回时交换并保留这两份草稿，再次点击可切换。草稿及上一条备份都仅在当前 renderer 会话内保存，不写磁盘。

## 本次单任务完全允许回归

`node tests/classic-composer/run.mjs --full-access` 运行 `../classic-full-access/ui-electron.cjs`，挂载实际 `FullAccessDialog`、Composer 与 renderer store，使用 Electron 原生可信鼠标/键盘输入。测试涵盖确认前零权限 IPC、取消/Escape 保留草稿与附件、确认不发送、一次 create 携带任务授权、创建失败撤回草稿授权、换目录/新草稿/切换任务不可继承或复用旧确认、等待真实后端返回前不乐观显示完全允许、手动撤回与权限 IPC 失败。IPC 为受控测试夹具，真实 engine/transport/store 的多进程持久化见 `../classic-full-access/run.mjs`；不将组件测试冒称整应用 E2E。

原有 14 项回归保留并通过。夹具现使用实际固定 UUID 草稿身份；信任 IPC 明确返回成功布尔值；原有“双信任完成”场景针对仍有效的同一请求，取消后的旧回调继续不得创建或发送。启动器仅优化本测试 HTML，禁止跟随缓存中的符号链接递归监视系统根。
