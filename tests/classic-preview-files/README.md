# Classic 文件预览防护回归

运行：

```sh
node --test tests/classic-preview-files/files.test.cjs
node node_modules/typescript/bin/tsc -p tsconfig.node.json --noEmit
node node_modules/typescript/bin/tsc -p tsconfig.web.json --noEmit
```

测试编译仅写系统临时目录并清理，不生成 `out/`，不依赖父构建。测试使用正常静态文档及路径/请求拒绝断言，不包含执行型漏洞样本或攻击代码。

## 影响的组件

- `src/main/files.ts`：`htmlPreviewUrl(file, root?)` 接口不变。注册时检查词法路径及 realpath 边界；读取时重验根目录和目标 realpath；目录解析 `index.html` 后再次检查；打开描述符时核对文件身份。每次注册生成独立 256-bit 随机 token，会话最多保留 512 个能力，淘汰后旧预览需刷新。
- `src/main/files.ts`：移除协议 `bypassCSP`。HTML 根的响应添加无脚本/网络/嵌套页面/表单的 CSP。`installFileProtocol()` 自行安装默认会话请求过滤和新 WebContents 的 frame 导航过滤。只允许预览加载同一 token 根目录中的被动资源，阻断外网、`dcfile://local`、其它 token 以及脚本/请求/导航。
- `src/renderer/src/components/Preview.tsx`：HTML iframe 改为空 sandbox、无 referrer，明确显示“静态预览”，拒绝注册时显示说明，避免异步注册结果串页。需要交互的页面须使用现有“服务”本地服务，由用户点击打开；本改动不启动任何服务。
- `src/shared/files.ts`：仅补充 `fileUrl()` 的可信界面使用约束，URL 接口保持不变。

不需修改 `main/index.ts`、preload、package、锁或 store。现有调用在创建主窗口之前执行 `installFileProtocol()`，可直接使用新实现。Electron `onBeforeRequest` 每会话仅支持一个监听器；以后若引入其它默认会话请求策略，必须合并，而不能覆盖本过滤器。

## 验证范围

13 个隔离单测覆盖随机 token、CSP 注册、双层根检查、根内正常符号链接、目录 index 复验、注册后符号链接及根改变、无效路径/未知 token/非读取方法拒绝、被动资源白名单、导航拦截、来源为 HTML 的 local 拒绝、正常本地图片/PDF/音视频的 MIME/Range/HEAD，以及文本/Markdown 和 iframe 权限/文案。

本回归使用真实临时文件和模拟 Electron 接口，不替代打包后 Windows/macOS 的 Chromium/PDF 可视化冒烟测试。没有构建、提交或发布。
