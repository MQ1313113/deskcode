# 本机命令发现与登录

## 接口契约

`discoverClaude()` 返回已安装程序的绝对路径和必要的参数数组。发现时只执行固定 `--version`，检查单行版本标记；这不是发行者签名认证。不运行登录 shell，不读取终端配置或账号的私有凭据文件。对程序搜索以及由 `env` 解析的 Node 入口排除当前目录和相对路径；拒绝直接指回当前目录的安装链接。并发发现共用一次检测，成功最多缓存 30 秒，失败不缓存。`detectClaude()` 只报告可用性，不登录，不发起模型请求。

`startClaudeLogin(program, cwd, callback)` 只运行已发现的程序和固定 `auth login`；并发调用共用流程。回调接收成功标记和可显示的诊断。可用返回对象的 `stop()` 取消。等待上限三分钟；标准输出、错误输出仅计量后丢弃，累计超过 64 KiB 则停止。程序负责调用默认浏览器并管理账号凭据；DeskCode 不接收或保存动态登录链接、验证码或令牌。`CLAUDE_LOGIN_PAGE` 只是固定的说明入口，不能代替真实登录。若特定环境只支持手动回填验证码，本版不在聊天中收集验证码。

`getClaudeAuthStatus(program, cwd)` 是按需诊断，不在启动时运行；固定使用 `auth status --json`，三秒超时，输出上限 8 KiB。它只返回 `logged-in`、`logged-out` 或 `unknown` 及精简提示，不传回账号资料。前两者表示本机程序报告“有凭据”或“未找到凭据”，并非远端供应商验证结果。继承环境中已有第三方路由时会保守处理；如果路由仅存在于用户级配置，`loggedIn:false`、`authMethod:none`、`apiProvider:firstParty` 也无法区分“未登录官方账号”和“第三方没有配凭据”。

## 实际观察与边界

在独立 Claude Code `2.1.335`、空主目录和仅允许回环的隔离环境中检验：没有账户时，`auth status --json` 退出码为 1，返回 `loggedIn:false`；设置了虚构网关与凭据时可返回 `loggedIn:true`，即使随后该网关返回 401 或 403。`auth login --help` 中存在默认官方订阅登录及其他选项；客户端不切换付费模式，不使用 `--console` 或 `setup-token`。

只在有结构化缺凭据信号且用户明确点击时启动登录；第三方拒绝、额度限制、回复或错误正文里的“请登录”，均不得当作账号退出的证据。登录后不重发先前的任务。隔离结果不证明在用户 Mac 的浏览器或真实账号上完成了登录。

## 本地检查

```sh
node --test tests/claude-adapter/discovery.test.cjs tests/claude-adapter/login.test.cjs
npm run typecheck
```
