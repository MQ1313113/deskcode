# 旧客户端更新路径独立验收（0.4.2）

本目录只包含测试，不修改产品源码、不提交、不发布、不执行全量 build。所有临时数据、模拟用户目录、假安装目录与报告都写入 `/tmp/dc042-legacy/`。测试不读取用户数据或秘密，也不写实际应用/系统安装目录。

## 一条命令验最终五附件

在四个包与 `SHA256SUMS.txt` 均已生成之后，运行：

```bash
cd /home/ubuntu/deskcode-classic && node --experimental-vm-modules tests/legacy-update-042/run.mjs --real-only --assets /home/ubuntu/deskcode-0.4.2 --report /tmp/dc042-legacy/real-report.json
```

预期退出码为 `0`，汇总为 **8 passed / 0 failed**：

1. 从 **`v0.4.0` tag** 直接装载的 `safeZip.validateZip` 接受最终 Mac ZIP。
2. 同一 `v0.4.0` 校验器接受最终 Windows ZIP。
3. `v0.3.7` 真实 updater/download 源码，经 API：Mac ARM64 ZIP、Windows 免安装 ZIP、Windows 安装 EXE，分别到 `ready`。
4. 同一旧源码，经 GitHub API 429 后的网页回退：上述三个安装形态分别到 `ready`。

目录必须含这五个附件（允许在最多三级子目录中查找；不进入 node_modules/已解包应用目录）：

```text
DeskCode-0.4.2-mac-arm64.zip
DeskCode-0.4.2-mac-arm64.dmg
DeskCode-0.4.2-win-x64.zip
DeskCode-0.4.2-win-x64-setup.exe
SHA256SUMS.txt
```

先流式计算四个包的 SHA-256，逐个与原始 `SHA256SUMS.txt` 核对；之后将原始校验文本原样提供给本地 GitHub 模拟端。模拟端只支持本机 HTTP，不访问 GitHub，也不使用 Token。DMG 在附件清单里存在且校验正确，但 updater 不应下载它。

**节省磁盘：**真实附件只读打开，HTTP Range 流式传输。Mac、Windows ZIP 按测试顺序逐个解包，每项结束立即删除下载副本和解包树；不会同时解包所有平台。`v0.4.0` 合同检查一次只读一个 ZIP buffer、完全不解包。Linux 解包适配器还会预检 ZIP 目标路径、符号链接与可用磁盘；磁盘不足会在解包前明确失败。最终附件原文件不删除、不改写。

报告位置固定为 `/tmp/dc042-legacy/real-report.json`，包含旧 tag commit、源码 SHA-256、真实包 SHA-256、HTTP 请求/Range 记录、状态迁移、解包命令意图与校验日志。每次运行有独立临时子目录，默认清理用例数据，仅保留 JSON 和源码来源清单。不要在空间紧张时加 `--keep`。

## 小夹具矩阵（不需要真实产物）

```bash
cd /home/ubuntu/deskcode-classic && node --experimental-vm-modules tests/legacy-update-042/run.mjs --report /tmp/dc042-legacy/fixture-report.json
```

预期 **23 passed / 0 failed**。也可省略 `--real-only` 并指定 `--assets`，一次先跑夹具、再跑真包，共 31 项。

夹具覆盖：

- Mac ARM64 在 DMG、错误架构包与 ZIP 同时存在时选 ZIP。
- Windows 的 helper 探测返回安装版时选 `win-x64-setup.exe`，免安装时选 `win-x64.zip`；两个形态分别覆盖 API 与回退。
- API digest 与官方 `SHA256SUMS.txt` 两种校验值来源；校验文本不经过自定义镜像；坏镜像内容被丢弃并改为官方直连重下；官方内容哈希不符则报错并且不解包。
- Windows 无官方 SHA 时禁止下载。**忠实记录旧版差异：v0.3.7 Mac 缺 SHA 时允许直连并跳过校验，但会禁用镜像；测试不会冒充旧版有更强安全策略。**
- 429、503 网页回退；429 限额恢复前不反复请求 API。
- **已下载 0.4.0 到 `ready`，后台检查保持旧 ready；手动重新检查发现 0.4.2，转为 `available`，新下载到 `ready` 并清掉旧暂存。**API 与 429 回退各一项；原 0.3.7 应用目录始终未被提前覆盖。
- Mac 严格要求根布局 `DeskCode.app/Contents/MacOS/DeskCode`，错误 `.app` 名称不能 ready。
- 真正执行由旧源码导出的 `macScript()`：等待旧 PID 退出、备份、替换、保留可执行位和 framework 符号链接、请求清除隔离属性及重新打开；再由旧源码 `afterRestartCheck` 确认目标版本并清理暂存/备份。
- 原脚本遇不可执行新主程序会回滚。另用无害的 Linux `sleep` 进程证明 PID 尚存活时不提前替换。
- `v0.4.0` 的 Mac symlink ZIP 允许、Windows ZIP 允许，以及 Windows 不允许 symlink 的反例。

## 忠实执行与模拟边界

`harness.mjs` 每次用 `git show v0.3.7:<path>` 读取 `updater.ts`、`download.ts`、版本比较与 helper 嵌入资源，不读取当前产品 updater。通过 Node 原生 TypeScript transform 与 VM ESM linker 执行，**不以正则改写或手写选包/校验算法替代旧逻辑**。模块来源 commit 和逐文件 SHA-256 写入报告。

替换的仅是外部边界：

| 边界 | Linux 验收方式 | 不代表什么 |
| --- | --- | --- |
| Electron app/store | 每例独立的假打包应用、设置和用户目录 | 不读取真实历史/配置 |
| Electron net/session | 本机 HTTP、HEAD、302、Range、429/503；真实旧 download 分块落盘 | 不证明公网 GitHub/代理的连通性 |
| process OS/arch/execPath | VM 内 `darwin/arm64` 或 `win32/x64`，安装目标全部位于测试目录 | 不伪称在原生 macOS/Windows 运行 |
| Windows helper `--probe` | 安装形态为受控返回值，真实旧 helper 资源哈希仍会被核验 | 不验证注册表探测、helper 原生安装或 NSIS 行为 |
| Mac ditto / Windows tar.exe | 保留旧调用分支和参数，适配到受路径/磁盘保护的 Linux unzip | 不验证原生 ditto 资源叉、Windows ACL/锁文件 |
| Mac open / xattr / 复制 ditto | 在测试 PATH 放可审计的安全桩，原始 bash 更新脚本照常执行，复制用 cp -a | 不真正启动 macOS 应用，不清真实隔离属性/签名 |

**Windows 不使用 `DESKCODE_UPDATE_DRYRUN`。**旧版 DRYRUN 会强制选 ZIP、跳过安装版 EXE 逻辑，无法用于证明安装形态选择；因此此测试保持 DRYRUN 关闭且绝不启动任何 EXE。真包 Windows 验收到 `ready` 为止，不调用安装器。

额外的 `v0.4.0` 合同也直接 `git show v0.4.0:src/main/safeZip.ts` 加载执行，参数与该 tag updater.extract 一致：`entries=20000`、`total=2 GiB`、`entry=512 MiB`、Mac `symlinks=true` / Windows `false`。这证明最终 ZIP 通过 **0.4.0 的解包前合同**，不是声称完整原生 0.4.0 更新安装已实测。

## 环境与文件

依赖当前仓库已有的 `jszip`、本地 git tags `v0.3.7` / `v0.4.0`、Node 22.23.4（需 `stripTypeScriptTypes` 与 `--experimental-vm-modules`）、Python 3、`unzip`、bash/cp。不需要下载工具或安装依赖，不执行 npm build。

- `run.mjs`：入口、23 项夹具矩阵及 8 项最终真包验收。
- `harness.mjs`：旧源码 VM loader、GitHub 模拟端、隔离 OS/Electron 边界，以及 v0.4.0 ZIP 合同 loader。
- `extract.py`：Linux 解包安全边界；校验路径/符号链接、检查剩余空间后调用系统 unzip。

**结果纪律：**夹具通过不等于最终四包通过；只有最终目录存在、运行真包命令退出 `0`，且报告记录了实际四包哈希与 8 项通过后，才可宣称真实产物完成本项兼容验收。这里从不声称完成原生平台安装或 macOS 签名/Gatekeeper/Windows 安装器测试。
