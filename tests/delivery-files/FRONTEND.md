# 明确交付文件：前端回归

## 运行

在工程根目录执行：

```sh
node tests/delivery-files/frontend.mjs
npx tsc --noEmit -p tsconfig.web.json
```

测试使用工程已有的 Rolldown，将实际 `Files.tsx`、`Timeline.tsx`、共享路径函数及 `TimelineBuilder` 转译到 CommonJS 后在 VM 中执行。React hooks、JSX runtime、store 和外部文件 API 被隔离；不复制筛选实现、不启动 Electron、不调用模型、不访问实际文件 API，也不提交或发布。工程当前安装的 TypeScript 7 不再提供旧版 `transpileModule` API，因此沿用已有前端测试的 Rolldown 做法。

## 前端约定

对话末尾的「交付文件」只采用本段顶层 `mcp__deskcode__publish_files` 最后一次成功调用的完整 `paths` 清单。空数组表示本轮明确无交付；失败、运行中和非法清单不会覆盖此前成功声明。子代理 `children` 中的工具不声明父轮交付。扩展名不参与交付判断，明确发布的 `.bin`、源码或其他类型均可交付。

没有可用成功调用时，持久化 `src: 'deliver'` 记录首先按 `toolUseId` 定位顶层工具所在段；找不到工具时可用 `turnId` 匹配 `user.id`。已知子代理工具、失败工具、无法匹配身份的条目不参与最终区域。时间仅用于已定位同段记录的版本排序，绝不用于猜测归属。每条路径经过实际 `resolveIn` 解析，Windows 路径按大小写不敏感去重。历史中的 write、show、scan 不能替代交付声明。

右侧默认筛选显示所有轮的最终交付清单，并优先采用最新成功工具自身的持久化清单；新声明已经到达而旧记录回执尚未更新时，不允许回滚旧交付。空路径 deliver 标记用于识别清空，不展示为文件。「全部文件」保留写入、编辑、预览、发布和扫描证据，包括工具记录中被后续清单替换的旧交付文件。「+更多」只打开交付筛选，不切到全部文件。异步 stat 旧缓存也须按当前 paths 再过滤，避免筛选切换时短暂混入过程文件。

原有 `show_file` 工具卡片及命令拦截预览保持原行为；`publish_files` 增加中文工具名、文件数量、路径清单和明确无交付的展示。

## 覆盖范围

22 个用例覆盖：三个成品加 40 个散列 txt 的混入回归；过程预览不交付；任意扩展名；成功清单整体替换；失败／运行中／isError 不覆盖；空数组和持久化空路径清空；跨轮独立性；Windows 重复路径；子代理排除；toolUseId 优先；无工具时 turnId 恢复；身份不匹配不猜时间；同轮持久化最新完整清单；旧清单回执不覆盖最新成功声明；实际历史与实时 TimelineBuilder 的工具身份；全部文件证据保留；交付标题、按钮和空态；异步 stat 缓存隔离；工具详情及原预览行为。
