# 单任务「完全允许」可执行回归

在仓库根目录运行全部新增与相关原有用例：

```sh
node tests/classic-full-access/all.mjs
```

该入口逐组运行测试、保留每组完整日志，并输出临时目录内的 `summary.json`；任何一组失败都会使入口返回非零状态。不修改应用源码，不构建共享 `out/`，不打包，不安装依赖，不提交，不访问真实远端模型或私钥。官方 CLI 与整应用桌面 E2E 由协调者独立运行，未混入本入口。

分别运行：

```sh
# 真实 engine + classicTransport + store + 应用自有历史，多独立 Node 进程
node tests/classic-full-access/run.mjs

# 真实 React/Composer/FullAccessDialog/Zustand，受控 IPC，Electron 原生可信点击
node tests/classic-composer/run.mjs --full-access

# 真实磁盘存档/严格写入/信任及旧有目录导入回归
node --test tests/classic-directory-import/store.test.cjs
```

## 实际执行与持久化

`run.mjs` 将当前源文件编译到 OS 临时目录；四个独立 Node 进程执行 `guards`、`seed`、`restart`、`revoked-restart`。实际引擎调用实际 transport，transport 启动本目录的受控 stream-json CLI；实际 store 读写临时磁盘索引，实际应用历史用于同 UUID 与 `--resume` 验证。目录/服务/通知等外围边界受控，不调用用户的 CLI 或环境配置。受控 CLI 不包含 HTTP 客户端、不执行 shell 命令，只在本次临时根内创建受批准的文件标记。

覆盖未传/false/非 boolean 的确认拒绝，安全模式不能保存潜伏授权，运行中或真实待审批时不能静默升权，工具审批不能借 `switchMode` 升权，拒绝不落盘，本任务 A 显式确认后 CLI 实际收到 bypass 启动授权、同项目 B 仍真实待审批、真实 memory hook 拦住跨任务写入、目录信任不会由本任务授权授予、旧 bypass 存档不生效、独立进程重启后 A 保留而 B 不变、改回安全模式清除确认、再次重启仍撤回、未再次确认不可升权，重新明确确认后才能恢复。

磁盘 suite 增加三项：直接种入旧的 JSON 存档（缺失/false/字符串确认都不授权）、真实 store 重开和安全默认值、撤回后仅模式字符串不可重新授权，以及严格原子重命名失败时同时回滚内存与磁盘授权。

## 可信点击及失效回调

UI 用例复用已有 Electron 原生鼠标/键盘驱动，不用 DOM `.click()` 假冒用户确认。覆盖菜单选择尚未确认零 create/setMode IPC、取消与 Escape 保留精确草稿/图片/文件、确认本身不发送、一次 create 才带布尔确认、新草稿与换目录不能继承、创建失败清除确认且不自动重试、切换任务后旧确认回调失效（即使返回原任务）、等待后端确认时不乐观显示完全允许、A/B 隔离、撤回后重新确认、权限 IPC 失败不假显示授权。全量可见点击/输入均检查 `isTrusted`。

这是组件级 UI 回归，IPC 为受控夹具，不冒称真实 preload/main/整应用 E2E；真实持久化与 CLI 协议由上述多进程 suite 验证，官方 CLI 和整应用桌面链路需结合协调者报告。

## 旧用例适配

原引擎“永不支持 bypass”的断言改为“缺少当前任务显式确认必须拒绝且元数据不变”。原 UI 夹具补固定 UUID 草稿身份、成功信任的布尔返回以及实际后端确认任务元数据；信任双回调测试只对仍有效的同一请求重复完成，取消后的旧回调继续必须失效。Vite 仅扫描测试 HTML，不跟随 `.cache` 中 Wine 的 `z:` 根链接，避免根目录递归监视耗尽 watcher。原有 14 项 Composer 回归保留并实际执行。

风险对话框外层是零尺寸语义容器；可见性应检查 `[role="dialog"][aria-label="完全允许（当前任务）"] .modal`，不能以外层的 `getBoundingClientRect()` 尺寸误判真实对话框未显示。
