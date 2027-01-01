# 桌面前端

## 位置与职责

`desktop/src/app` 装配[共享工作台](../../workbench/shared/index.md)。`platform/tauri` 提供本机传输和系统集成，`protocol` 只保留原生能力的接口。原生边界见[桌面原生能力](../backend/index.md)。

## 契约与检查项

- [ ] 桌面主视图与分屏中，ACP 历史加载或恢复失败时可归档或删除空闲任务。确认外部写入者占用时保留侧栏保护。回归入口为 `project-sidebar-task-row.browser.test.tsx`。

- [ ] 回合耗时展示共用 UI 的 `useTurnProcessingTime`：页面隐藏立即停止秒级刷新，恢复按当前绝对时间校准；终态与卸载释放订阅，分屏共用单一定时器。回归入口为 `packages/ui/src/agent/turn-processing-clock.test.ts`。

- [ ] 由 `nativeClient` 给共享 SDK 注入 Tauri 传输。文件、Git、任务和工作区设置都经相同业务路由，原生终端、窗口与系统集成留在平台层。
- [ ] Tauri Channel 的确认只释放传输额度。项目事件恢复按共享 SDK 的序号处理。回归入口为 `desktop/src/platform/tauri/application-client.test.ts` 与 `runtime-event-ack.test.ts`。
- [ ] 状态栏图标显示开关默认开启，原生配置即时生效并跨重启保留；隐藏仅控制图标，不改变关闭窗口后最小化到托盘的行为。回归入口为 `tray-settings-field.browser.test.tsx` 与 Rust `tray_settings` 测试。
- [ ] 关于页的检查更新按钮必须保持固定位置，版本状态、检查中文案和安装入口变化不能让连续点击落到安装按钮；布局回归需加载真实样式，并按原坐标再次点击。验证入口为 `global-settings-about.browser.test.tsx`，覆盖窄窗口及 Chromium / WebKit。
- [ ] 共享组件变更同时检查 Web 调用者；桌面私有能力与 macOS 最低版本遵循 [ACP 运行时架构](../../../../docs/internals/agent-engines.md) 与 [联合发布](../../../../docs/operations/releasing.md)。
- [ ] 等待智能体连接或会话写入权不可用时，历史消息仍可滚动和查看。发送、分支与提交回答等操作在各自入口检查写入权限。回归见 [桌面会话测试](../../../../desktop/src/features/workbench/components/workbench-submission.browser.test.tsx)。
- [ ] 两端的 ACP 待回答卡片在排队或发送期间仍可关闭。关闭按 ACP 请求 ID 写入本地存储，之后通过原请求取消。若回答已在途，等其失败后再取消。取消回传失败、切换任务、刷新和重启后，已关闭的问题仍保持隐藏，也不再占据待回答队首。共享任务状态在收到过期事件或恢复含过期问卷的快照时移除问卷。回归见 [桌面浏览器测试](../../../../desktop/src/features/workbench/components/mcp-elicitation-request.browser.test.tsx) 和 [Web 工作流测试](../../../../tests/e2e/app-shell-runtime-requests.spec.ts)。
- [ ] 两端手动关闭 ACP 会话通知后保存其摘要。同一任务中来源、严重级别和内容一致的通知在重连或重启后仍隐藏。回归见 [桌面会话通知测试](../../../../desktop/src/features/workbench/components/task-timeline-context-compaction.browser.test.tsx) 和 [Web 工作流测试](../../../../tests/e2e/app-shell-runtime-requests.spec.ts)。
- [ ] 桌面与 Web 的 ACP 新聊天和跨 Agent 接续在收到提交回执时清理草稿的提交身份。此后只交接归属匹配的会话快照，读取失败时打开已提交的任务，由任务页面加载历史。回归入口为 [双端草稿浏览器测试](../../../../desktop/tests/browser/acp-draft-composer.browser.test.tsx)。
- [ ] 桌面与 Web 的已有任务按项目和任务 ID 保存发送状态。切换后收到失败时恢复原任务草稿，保留已写入的新内容。发送失败时立即通过通用通知组件显示错误详情，任务切换后也可收到通知。左栏任务项使用错误状态图标。重试相同正文和附件时复用原提交键与上传键。回归入口为 [切换任务发送测试](../../../../desktop/tests/browser/acp-task-switch-submission.browser.test.tsx)。
- [ ] 流式消息保持有界增量更新，文档 / 分屏工作区核对焦点、滚动、键盘和拖拽行为。参照 [文档工作区](../../../../docs/internals/document-workspace.md)。
- [ ] 快捷键帮助区分全局命令与功能内按键，并标注编辑器、输入框和项目标题等生效场景；新增条目同步中英文，长列表须支持窗口内滚动。回归入口为 `workbench-shortcuts.browser.test.tsx`，同时验证共享帮助菜单随文字长度自适应。
- [ ] 源文件与测试文件遵守桌面 500 行限制，由 `source:lines` 检查。
- [ ] 自动化使用 `pnpm --dir desktop test:run`；布局与焦点使用 `pnpm --dir desktop test:browser`，覆盖 Chromium / WebKit。
- [ ] 输入区域从可写切换为锁定时，在布局阶段释放边界内部的焦点；不要依赖浏览器对 `disabled` / `inert` 的自动失焦，也不能移走其他分栏的焦点。回归入口为 `composer-ownership.browser.test.tsx`。
- [ ] 底栏通过 Portal 移出聊天裁剪区时，输入框使用专用双层阴影，保持既有 12px 留白和 36px 底栏；不要用过淡的控件阴影代替，也不要增加间距来避开裁剪。`composer-ownership.browser.test.tsx` 覆盖 Chromium / WebKit、明暗主题及单窗 / 分屏；测量普通阴影前须移除展开操作产生的编辑器焦点。
- [ ] 非聊天标签独占中栏时隐藏分支、项目路径及上下文底栏；外置 Portal 通过共享 `DocumentChatVisibilityContext` 跟随聊天可见性，不能仅依赖 Activity 的 DOM 隐藏。返回聊天或并排对照时恢复底栏并保留输入草稿；回归入口为 `document-workspace.browser.test.tsx`，覆盖 Chromium / WebKit。
- [ ] 原生 WebView 集成使用单独的用户目录。真实 SDK、后台和相邻 Web 入口覆盖共享回执与事件同步，交互夹具只模拟外部边界。
- [ ] `pnpm --dir desktop check:web` 覆盖静态检查、类型、测试、Tauri 约束、Modern 构建和包体预算；完整桌面门槛是 `pnpm --dir desktop check`。

开发入口见 [贡献指南（桌面端开发与构建）](../../../../CONTRIBUTING.md#桌面端开发与构建)。

## 正文来源引用

- 复用 `@codexly/ui/agent/inline-citation`，来源卡片中的 HTTP(S) 链接继续经 `openMarkdownLink` 打开系统浏览器，不能让 WebView 导航离开应用。保留文件定位、图片与指令入口，不增加来源抓取请求。
- Radix HoverCard 默认将卡片链接移出 Tab 顺序，共享组件必须衔接触发按钮与来源链接的键盘焦点；Escape 关闭并返回触发按钮，延迟打开不能令浮层重新出现。`inline-citation.browser.test.tsx` 覆盖 Chromium / WebKit、窄屏与流式追加后的节点、焦点及浮层状态。
- 正常键盘聚焦须保留 Radix 的打开处理，以取消旧悬停关闭计时器；仅 Escape 恢复焦点时阻止重新打开。测试须等来源链接挂载后切换焦点，并跨过关闭延迟验证卡片仍可阅读及 Escape 后保持关闭；不能只检查瞬时展开属性。

## 子代理详情

- 与 Web 共用 Subagent 展示和 Tool 详情滚动容器。顶部任务与嵌套回合初始用户消息相同时仅展示一次；有省略标记也需去重，后续追问和附件保留。桌面思考条目只使用公开 `summary`，不展示原始推理 `content`。
- 弹窗最大高度 `min(80dvh, 48rem)`，标题固定、正文独立滚动。子代理详情默认跟随输出到底部；上滚、触控或选择记录时暂停，手动回到底部后恢复。不能通过滚动祖先实现跟随，也不把滚动位置写入 React 状态。
- `desktop/src/shared/components/agent/subagent.browser.test.tsx` 覆盖 Chromium / WebKit、宽窄屏、高度、输出增长、上滚暂停/恢复、卸载及焦点；同时运行 `task-timeline-operation-groups.browser.test.tsx` 检查普通工具/终端详情兼容性。
- 右栏内嵌/独立子代理均复用同一弹窗和结构化执行窗口；独立子线程通过原生运行时和单条 Item Store 更新，保留历史入口，不使用另一套完整聊天时间线。初始任务只显示一次，只有用户任务的摘要仍可加载更早过程。
- `desktop/src/features/workbench/components/subagent-output-dialog.browser.test.tsx` 以真实桌面 Store 验证两种来源增量输出、跟随/暂停/恢复及关闭焦点；右栏打开按钮先显式聚焦，保证 WebKit 关闭后返回正确入口。

## 聊天快捷打开

- 聊天与项目共用标题栏快捷打开菜单，窄窗口保留入口，工具视图隐藏。已有聊天沿用 `createProjectOpenRequest` 传递任务身份，由原生接口解析 cwd；新聊天尚未分配任务目录时显示禁用入口。
- 回归入口：`workbench-shell-header.test.ts`、`workbench-panel-layout.test.ts` 和 `desktop/tests/browser/chat-quick-open.browser.test.tsx`（双浏览器、宽窄窗口、默认应用与菜单选择）。

## Mermaid 图表

- 桌面与 Web 均须通过 Tailwind `@source` 扫描 `streamdown/dist/*.js` 和 `@streamdown/mermaid/dist/*.js`，避免依赖中的工具栏定位、缩放控件与间距丢失。聊天图表复用 `streaming-markdown.css` 的紧凑同排工具栏及画布宽度规则，不能让百分比 SVG 在 flex 容器中回落为默认 300px 缩略图。浏览器回归须导入真实全局样式，并验证宽窄窗口、图表尺寸、工具栏居中、缩放重置和全屏退出。

- 两端消息正文统一注册 `@codexly/ui/agent/deferred-mermaid`，只在渲染图表时加载引擎，共用在途加载并允许加载失败后重试；不得退回普通代码块。
- 回归覆盖静态正文、流式快照、未闭合围栏及回合结束，使用截图中的中文标签和分支流程图验证实际 SVG。入口为 `desktop/src/shared/components/agent/message-response-mermaid.test.ts` 与 `desktop/tests/browser/mermaid.browser.test.tsx`（Chromium / WebKit，包含 Web 调用者）。
- Mermaid 的 `@mermaid-js/parser` 含不可继续按模块拆分的单个核心模块，Modern 构建约 662 KB；桌面异步块上限为 675,000 字节。首屏、工作台、Markdown、高亮及编辑器场景预算保持原值，图表引擎不得进入静态依赖闭包。

## 中栏附件拖放

- Web 与桌面复用 `packages/ui/src/agent/prompt-input-drop.ts`，按最近的 `data-split-pane` 接收文件；独立编辑器只接收表单范围。文件不能广播到其他分屏，普通文本拖放保持默认编辑行为，禁用输入不接收文件。
- 桌面通过 `platform/tauri/attachment-drop.ts` 共用单个原生拖放订阅，将物理像素换算为 CSS 像素后命中目标；调用既有 `importHostAttachment` 流式导入路径，禁止在前端读取完整文件再上传。拖动过程中不读文件、不发请求、不更新 React 状态；离开或卸载清理提示和监听。
- 多文件顺序导入，共用输入区的类型、数量与体积校验；会话作用域改变、禁用或卸载后，迟到结果不得写入新草稿。订阅尚未完成时卸载，也必须在注册完成后释放。收起的分屏在接收文件时展开。
- 文件夹通过双端宿主选择器添加，桌面也接收系统拖放。附件只持有宿主目录路径，普通回合发送 ACP 资源链接。声明额外目录能力的 Agent 在创建或恢复时收到当前会话完整的额外目录列表，Agent 访问时发起的审批使用现有链路。浏览器选择的是 Agent 宿主上的目录。
- 回归入口：`desktop/tests/browser/attachment-drop.browser.test.tsx`（Chromium/WebKit，分屏、禁用、容量、迟到结果与异步清理）、`desktop/src/platform/tauri/attachment-drop.test.ts`（单例订阅、高 DPI、Windows 路径与注册失败恢复）及 `tests/e2e/app-shell-attachment-drop.spec.ts`（三浏览器，390px/1280px）。系统文件管理器的实际原生拖放仍需在 macOS、Windows、Ubuntu 真机核验。

## 独立文件差异展示

- “设置 → 常规 → 编辑器 → 独立显示文件差异”默认开启，沿用共享显示偏好和各端既有存储；未配置、缺失或损坏字段默认开启，保留用户明确保存的关闭值；开启后即时将文件修改从连续工具、命令组分离，保持事件顺序；回合完成后 diff 默认收入“已处理”执行过程，展开后可查看，重新收起即卸载。运行中的文件修改即使已应用，也保留独立展示直到回合结束。中断回合沿用原有可见性规则。关闭时保留原文件按钮和最终汇总。
- 文件卡片复用共享 UI 的 AI Elements Collapsible/Button 组合，默认展开且可单独折叠；按需加载各端补丁预览，折叠卸载重型正文。状态必须区分等待、运行、已应用、失败、拒绝和中断，不能将未完成修改标为已应用。
- 卡片内未修改行分隔高度 20px，正文顶部不保留额外留白；完整差异预览维持默认密度。差异正文最大高度 160px，超出后内部滚动，文件名与状态栏保持可见，不随补丁行数无限撑高对话；窄屏优先保留文件名，目录作为次级文字截断，增删统计保留。卡片使用工作台已定义的表面、圆角与分隔线令牌，样式随卡片按需加载，补丁继承应用显式明暗主题。
- 回归入口：`desktop/tests/browser/streaming-file-diff.browser.test.tsx` 同时验证两端 Chromium/WebKit、360px/1280px、开关、真实文件事件更新、完成保留、折叠、打开差异及大补丁高度与滚动。

## 打开远程仓库

- 项目中栏顶部快捷打开、根目录右键和根目录三点菜单提供“打开远程仓库”；仅根目录自身为 Git 仓库时显示，普通文件、子目录和仅包含子仓库的目录不显示。未配置可浏览远端时禁用。
- 菜单展开后才复用本地 Git inspect 与查询缓存，不触发 fetch/push 或额外轮询；优先当前远端、其次 origin、最后首个远端。两端共用地址转换和菜单组件，HTTP(S) 保留网页端口，SSH/SCP/git 地址转换为 HTTPS 并去除传输端口及认证信息；本地路径不可作为网页打开。
- Web 使用新标签链接以保留浏览器用户激活，桌面通过原生 opener 打开系统浏览器。回归入口为 `packages/frontend-core/src/git-repository-url.test.ts` 与 `desktop/tests/browser/project-remote-repository.browser.test.tsx`（两端三类菜单、Chromium / WebKit、非 Git 隐藏及无远端禁用）。
