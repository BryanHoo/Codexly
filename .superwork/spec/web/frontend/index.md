# Web 与移动浏览器前端

## 位置与职责

`apps/web/src/app` 从 `apps/web/src/main.tsx`、`App.tsx` 装配[共享工作台](../../workbench/shared/index.md)，负责配对、浏览器权限与文件下载等能力。桌面、宽屏浏览器和窄屏手机使用相同的工作台与 SDK。

## 契约与检查项

- [ ] Web 与桌面永久删除已打开的任务时，通过共享 `dismiss(pane, "new-chat")` 原位替换为所属项目的独立草稿，保持窗口数量、位置、手动比例、邻窗草稿及非目标窗口焦点；迟到或重复回执不得覆盖已切换的内容。归档仍使用默认移除窗口行为。回归入口为 `packages/frontend-core/src/split-workspace-selection.test.ts` 与桌面 `split-workspace-navigation.browser.test.tsx`（两端模式、Chromium / WebKit、两屏 / 四屏及活动 / 非活动窗口）。

- [ ] 回合耗时展示共用 UI 的 `useTurnProcessingTime`：页面隐藏立即停止秒级刷新，恢复按当前绝对时间校准；终态与卸载释放订阅，分屏共用单一定时器。回归入口为 `packages/ui/src/agent/turn-processing-clock.test.ts`。

- [ ] 经 `@codexly/client` 访问 HTTP / WebSocket；不得直接导入 Server、Core 或 Provider。
- [ ] 关于页的显式版本检查通过 `GET /v1/app-info?refresh=true` 绕过客户端和服务端版本缓存，普通读取保留缓存与在途合并；更新进度只在安装期间轮询。回归入口为 `app-update-query-options.test.ts` 与 `app-shell-settings-connection.spec.ts`。
- [ ] 关于页的「更新日志」使用与桌面共用的弹窗。发现新版时显示新版日志，其他状态读取安装包中的当前版本日志。检查更新失败时仍能打开弹窗。回归入口为 `app-shell-settings-connection.spec.ts` 和 `packages/protocol/src/app-update.test.ts`。
- [ ] 检查更新入口在发现新版本前后保持固定位置，禁止因状态提示或安装按钮出现而让连续点击原位置触发安装。`app-shell-update-check.spec.ts` 使用真实坐标覆盖宽窄屏及三种浏览器。
- [ ] 共用状态推导与组件优先使用 Frontend Core / UI；平台回调与翻译由本端传入。参考 [复用边界](../../guides/code-reuse-thinking-guide.md)。
- [ ] 移动浏览器保留窄屏导航、触控和中栏文档工作区；核对 [文档工作区](../../../../docs/internals/document-workspace.md) 与 [会话性能](../../../../docs/internals/conversation-performance.md)。
- [ ] 历史和重型组件按需加载，流式消息使用共享增量渲染，避免逐 token 的全局状态重建。
- [ ] 全局设置沿用两端共享的模态 `SettingsDialog`。背景工作台及分屏保留 DOM、草稿、滚动位置和实时订阅，设置打开时阻断背景焦点与快捷键。浏览器回归复用桌面套件的 `web-workbench-settings-activity.browser.test.tsx`，覆盖 Chromium / WebKit、宽窄屏、连续开关与后台增量输出。桌面入口为 `workbench-settings-navigation.browser.test.tsx`。
- [ ] 执行根 `pnpm typecheck`、`pnpm test`、`pnpm lint:architecture`；工作流变化运行 `pnpm test:e2e`。构建后运行 `pnpm bundle:check`，性能变化补充 `pnpm test:performance` 或浏览器性能套件。

Web 包没有独立 `test` 脚本；测试入口在根 `package.json`，不要生成 `pnpm --filter @codexly/web test`。

## 正文来源引用

- 来源卡片仅用于助手消息；用户消息中的裸 URL 与 Markdown 网页链接保留普通链接、原标签和目标地址，直接沿用 Web 新窗口或桌面系统浏览器导航。通过共享 Message 角色上下文区分，不能依据链接内容或文件引用开关推断角色；窄屏触屏与桌面点击均不先展开来源卡片。两端 `message-response-inline-citations`、桌面 `inline-citation.browser.test.tsx` 和 Web `app-shell-inline-citation.spec.ts` 覆盖此边界。
- HTTP(S) Markdown 来源链接复用 `@codexly/ui/agent/inline-citation` 的 HoverCard 与 Button 组合；保留原标签作为来源标题，缺失时回退域名。图片链接、本地文件、指令与非 HTTP(S) 地址继续使用原有语义。不为展示预览抓取网页，也不逐 Token 扫描全文；沿用共享增量分块树。
- 来源支持悬停、触屏点击及键盘操作，打开动作保留真实链接的 `noopener noreferrer` 与新窗口提示；卡片关闭不抢走输入框焦点。回归入口为 `message-response-inline-citations.test.tsx` 与 `app-shell-inline-citation.spec.ts`，覆盖 Chromium / Firefox / WebKit、真实触屏、长 URL 和流式节点身份。

## 子代理详情

- 共用 `packages/ui/src/agent/subagent.tsx`。任务提示词只展示一次，嵌套回合中的相同初始用户消息不重复渲染；省略历史标记不影响识别，后续追问、不同正文及附件保留。
- 操作详情弹窗最高 `min(80dvh, 48rem)`，标题固定，正文承担唯一纵向滚动。子代理详情打开后及输出增长时跟随底部；用户上滚或接管阅读后暂停，手动回到底部恢复，不能带动外层会话。关闭卸载观察器和重型内容。
- 回归入口为 `tests/e2e/app-shell-subagent-trace.spec.ts`（三浏览器、宽窄屏去重与高度），共享滚动交互由桌面 `subagent.browser.test.tsx` 验证。
- 右栏上下文与时间线共用 `OperationDetailsDialogContent`；内嵌和独立子线程都使用结构化 Subagent 内容和 50 条执行窗口，不切换到另一套聊天时间线。独立线程保留模型、初始任务、回合/过程历史分页；初始任务移到顶部后，只有任务摘要的回合仍须保留过程历史入口。条目增量只订阅目标 Store，禁止逐 Token 重建完整子线程快照。
- 右栏按钮在打开前显式聚焦，关闭后恢复该入口，兼容 WebKit 点击不聚焦按钮的行为。三浏览器入口回归覆盖两种来源、窄屏上下文面板和焦点恢复；内嵌模式不创建独立子任务读取。

## 诊断导出

- “设置 → 关于”的诊断导出不依赖版本检查成功；导出期间禁止重复执行，失败后允许重试。Web 与移动浏览器直接下载一个整合 ZIP，无需勾选；`application.json` 包含版本、浏览器异常和服务端快照，`manifest.json` 标明 ACP 运行时。
- 复用 Client 准备接口和受控下载地址，ZIP 正文由浏览器直接下载，不读入 Blob；不把宿主路径暴露给浏览器。旧运行时或原生故障保留应用诊断，并明确标注原生不可用。
- 异常监听复用 `packages/frontend-core/src/application-diagnostics.ts`；Web 只保留当前页面最近 100 条脱敏异常，单条错误消息/堆栈分别限制为 512/2048 字符，不读取应用 context、页面 URL 或浏览器存储。桌面继续通过原生适配器录制与导出。
- 验证入口：`pnpm exec playwright test tests/e2e/app-shell-diagnostics.spec.ts`，覆盖 Chromium / Firefox / WebKit 的宽窄屏下载，以及版本失败、导出失败重试和执行互斥。

## 聊天快捷打开

- 聊天与项目共用标题栏的宿主应用快捷打开菜单，窄窗口保留图标入口；无宿主能力的 LAN 模式继续隐藏。聊天必须启用现有能力查询，优先打开草稿选定目录或任务实际工作目录，缺省由服务端独立作用域解析。
- Web 与桌面从宿主应用能力响应读取可选的内联图标，顶部按钮、下拉与文件右键菜单共用 [应用图标组件](../../../../packages/ui/src/core/project-open-app-icon.tsx)。系统默认关联、缺少图标和解码失败沿用类型图标。宿主批量读取并缓存图标，能力响应仅包含图像数据。
- 回归入口：`workbench-shell-header.test.tsx`、桌面跨端 `desktop/tests/browser/chat-quick-open.browser.test.tsx`（Chromium / WebKit、360px / 1440px、默认应用和菜单选择）。

## 独立文件差异展示

- “设置 → 常规 → 编辑器 → 独立显示文件差异”默认开启，沿用共享显示偏好和各端既有存储；未配置、缺失或损坏字段默认开启，保留用户明确保存的关闭值；开启后即时将文件修改从连续工具、命令组分离，保持事件顺序；回合完成后 diff 默认收入“已处理”执行过程，展开后可查看，重新收起即卸载。运行中的文件修改即使已应用，也保留独立展示直到回合结束。中断回合沿用原有可见性规则。关闭时保留原文件按钮和最终汇总。
- 文件卡片复用共享 UI 的 AI Elements Collapsible/Button 组合，默认展开且可单独折叠；按需加载各端补丁预览，折叠卸载重型正文。状态必须区分等待、运行、已应用、失败、拒绝和中断，不能将未完成修改标为已应用。
- 卡片内未修改行分隔高度 20px，正文顶部不保留额外留白；完整差异预览维持默认密度。差异正文最大高度 160px，超出后内部滚动，文件名与状态栏保持可见，不随补丁行数无限撑高对话；窄屏优先保留文件名，目录作为次级文字截断，增删统计保留。卡片使用工作台已定义的表面、圆角与分隔线令牌，样式随卡片按需加载，补丁继承应用显式明暗主题。
- 回归入口：`desktop/tests/browser/streaming-file-diff.browser.test.tsx` 同时验证两端 Chromium/WebKit、360px/1280px、开关、真实文件事件更新、完成保留、折叠、打开差异及大补丁高度与滚动。

## 打开远程仓库

- 项目中栏顶部快捷打开、根目录右键和根目录三点菜单提供“打开远程仓库”；仅根目录自身为 Git 仓库时显示，普通文件、子目录和仅包含子仓库的目录不显示。未配置可浏览远端时禁用。
- 菜单展开后才复用本地 Git inspect 与查询缓存，不触发 fetch/push 或额外轮询；优先当前远端、其次 origin、最后首个远端。两端共用地址转换和菜单组件，HTTP(S) 保留网页端口，SSH/SCP/git 地址转换为 HTTPS 并去除传输端口及认证信息；本地路径不可作为网页打开。
- Web 使用新标签链接以保留浏览器用户激活，桌面通过原生 opener 打开系统浏览器。回归入口为 `packages/frontend-core/src/git-repository-url.test.ts` 与 `desktop/tests/browser/project-remote-repository.browser.test.tsx`（两端三类菜单、Chromium / WebKit、非 Git 隐藏及无远端禁用）。

## 工作台右栏

- Web 和桌面默认收起会话右栏。进入新会话按「设置 → 常规 → 编辑器 → 默认展开右栏」读取偏好，手动开关只影响当前会话。
- 收起时桌面应用与宽屏 Web 显示右侧竖排快捷按钮。展开按钮恢复上次选中的标签，快捷按钮直达对应标签。760px 及以下的 Web 只在顶栏保留一个展开按钮，对话及文档使用中栏全宽，标签在覆盖式右栏内切换。抽屉打开时，半透明遮罩覆盖其余工作台区域，点击遮罩可关闭右栏。分屏时右栏跟随活动会话，收起后焦点回到当前可见的展开按钮。
- 覆盖式右栏与遮罩共用进退场过渡。关闭时即时恢复底层交互和焦点，动画完成后卸载右栏内容。系统启用减少动态效果时即时切换。
- 回归入口为 [Web 右栏用例](../../../../tests/e2e/app-shell-inspector-sidebar.spec.ts)、[移动布局用例](../../../../tests/e2e/app-shell-inspector-mobile.spec.ts) 与 [桌面偏好用例](../../../../desktop/src/features/workbench/components/workbench-panel-layout.browser.test.tsx)。
