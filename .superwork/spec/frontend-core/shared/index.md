# 前端共享逻辑

## 位置与职责

`packages/frontend-core/src` 承载 Web / 桌面共用的视图模型、状态推导、增量 Markdown 和事件处理；`document-workspace.ts`、`split-workspace.ts`、`event-flush-scheduler.ts` 是现有复用入口。导出由本包 `package.json` 的根入口和子路径规则定义。

## 消息显示偏好

- Web 和桌面在“设置 → 常规 → 编辑器”提供“消息吸顶”和“消息目录锚点”，独立控制且默认关闭，切换即时生效并通过各端现有偏好存储保留；缺失、损坏或非布尔值均按关闭处理。状态与校验复用 `conversation-display-preferences.ts`，React 订阅与开关复用 UI，桌面持久化继续走原生存储。
- 关闭时卸载对应摘要或目录及其监听；消息注册、发送后定位、阅读留白与搜索结果跳转保持独立，不能随开关关闭。回归入口为共享 `conversation-display-preferences.test.ts`、桌面 `conversation-display-preferences.browser.test.tsx` 和 Web `app-shell-message-navigation.spec.ts`；原有吸顶布局用例显式启用该功能。
- 目录关闭时父时间线也不得生成完整索引：只传入按结构 revision 与回合顺序更新的稳定工厂，由启用后的共享目录调用。两端复用 `packages/ui/src/core/timeline-navigation.tsx`，长目录仅为可见刻度挂载按钮与 Tooltip，不按全部消息创建订阅。
- 滚动定位复用锚点节点列表并二分读取实时位置；仅锚点增删或身份变化重建节点列表，正文增量不得重扫历史，未改变内容尺寸的更新不得触发目录布局读取。尺寸变化、过程折叠、图片加载与补页后仍须正确定位；关闭时释放滚动监听、观察器和待执行帧。回归入口为 `task-timeline-navigation.browser.test.tsx`，同时覆盖两端入口、Chromium/WebKit、4096 条目录、布局读取上界和动态布局。

## 契约与检查项

- Web、移动浏览器和桌面在「设置 → 常规 → 通用」通过共享描边输入框编辑产品名称。回车或失焦时进入通用设置保存队列，平台确认后更新侧栏品牌与 Web 工作台标签页标题，并显示「已保存」。保存失败保留草稿并在通用通知中提供重试，独立文件窗口继续显示文件名。名称去除首尾空白，清空后恢复 Codexly，显式填写的名称按原文保存。桌面沿用原生偏好存储，在主线程更新主窗口标题、系统托盘和 macOS 应用菜单。[产品名称偏好](../../../../packages/frontend-core/src/product-name-preference.ts) [Web 回归](../../../../tests/e2e/app-shell-product-name.spec.ts) [桌面回归](../../../../desktop/src/features/settings/components/global-settings-page.browser.test.tsx)
- 「设置 → 常规 → 通用」允许上传、替换或移除工作台 Logo。两端沿用本地偏好和通用保存通知，验证并缩小位图后保存。上传的图片替换项目侧栏左上角的品牌图标，保持原宽高比并以圆角显示；移除后恢复默认品牌。图片无效或保存失败时保留已显示的 Logo。回归入口见 [Web 工作台 Logo](../../../../tests/e2e/app-shell-product-logo.spec.ts)。

- Web 和桌面差异预览共用 `file-change-patch.ts`。已有标准补丁保留原文，缺少文件头的历史补丁补齐文件头，Codex 未编号的 `@@` 流式片段按已收到的正文生成预览范围。尾部空格、空白上下文行与换行属于补丁内容。回归入口为 Web `features/diff/file-change.test.ts` 和双端 `streaming-file-diff.browser.test.tsx`。
- ACP 的 `diff --git` 头可能携带绝对路径。单文件补丁已有相邻 `---` / `+++` 文件头时，从 Unified Diff 头解析，兼容 macOS、Windows、空格路径和历史缓存。双端时间线隐藏重复的 `Editing files` 工具行，文件差异继续按回合状态呈现。浏览器回归须使用 ACP 原始绝对路径头并断言实际增删正文。
- ACP 新生成的补丁用零行范围表示空原文，正文空行须保留增删前缀。读取旧版 ACP 新建文件或修改空文件的记录时，修复首个新增行前多出的无前缀空行，保留记录中的新增正文。
- 流式 Markdown 的延迟预览只能独立保留已结束的段落，不能把“我”等未结束前缀渲染成额外段落。共享 `streaming-prefix.test.ts` 与跨端 `desktop/tests/browser/stream-prefix.browser.test.tsx` 覆盖长段落追加、最终解析和权威正文替换。
- 助手正文中的行内文件名复用聊天文件引用。点击缩写路径才查询当前工作区，优先选择根目录精确路径，其次选择唯一后缀或聊天工具、差异能唯一确认的候选。代码块、显式链接和普通代码标识保持自己的 Markdown 语义。见 [查找规则回归](../../../../packages/frontend-core/src/project-file-reference.test.ts) 和 [双端渲染回归](../../../../desktop/tests/browser/stream-prefix.browser.test.tsx)。
- CodeFree O 旧历史通过原生工具调用 ID 对齐，补回缺失的工具名和修改补丁，并保留本地消息、回合状态及原始工具输出。见 [共享 ACP 回放回归](../../../../packages/provider-acp/src/replay.test.ts)。

- [ ] 不导入具体 Web / 桌面应用、Client、Core、Provider、Server 或根 CLI，传输与原生副作用由平台适配器承接。
- [ ] 文档、分屏、草稿与任务选择保持两端一致；修改共享规则时检查全部消费者。
- [ ] 文本编辑遵循 [文本编辑契约](../../../../docs/internals/text-file-editing.md)：粘贴内容须在进入文本树前统一为文件的 LF / CRLF，不能仅依赖 `lineSeparator`；保存失败后保留草稿，明确二次确认放弃才解除该草稿的关闭保护。共享 `text-editor-recovery.browser.test.tsx` 覆盖两种换行方向与确认恢复。
- [ ] 沿用增量文本、字节 LRU 与批量事件调度，避免逐 token 重扫历史或无界缓存。
- [ ] 执行 `pnpm exec vitest run packages/frontend-core/src`、`pnpm typecheck`、`pnpm lint:architecture`；渲染状态变化补充两端交互验证与 `pnpm test:performance`。

相关契约：[文档工作区](../../../../docs/internals/document-workspace.md)、[会话加载与性能](../../../../docs/internals/conversation-performance.md)、[复用边界](../../guides/code-reuse-thinking-guide.md)。

## 分屏自适应与数量变化

- Web 与桌面共用 `split-layout.ts` 和 `split-layout-presets.ts`：默认及自适应布局按窗口数量排列，两屏左右等分、三屏横向三等分、四屏田字格等分。显式选择的竖排、主次屏等预设仍按用户选择创建。
- 横向添加分屏时按方向紧邻目标插入并整体等分；从三屏添加第四屏时统一为田字格。关闭窗口、删除或归档任务、身份去重导致窗口减少时，按减少前的可见阅读顺序重新等分，不能只折叠局部区域，也不能恢复为创建顺序。仅替换任务身份或交换位置时保留原比例；迟到的关闭不重置手动比例。
- 重排只更新布局，保留存活窗口、输入框 DOM 和未发送草稿，不新增尺寸轮询或逐帧 React 状态。回归入口为共享 `split-layout.test.ts`、`split-layout-presets.test.ts`、`split-workspace-selection.test.ts`、Web `split-workspace-actions.test.tsx` 及桌面 `split-workspace.browser.test.tsx`；浏览器套件以真实 CSS 同时覆盖 Web / 桌面模式和 Chromium / WebKit。

## 历史回合渲染隔离

- 两端回合分组在成员和顺序未变化时必须复用分组对象及 `turnIds` 引用，分组完全不变时同时复用外层数组；回合组件使用 `memo`，避免新增回合、条目或 Claude 续跑重新聚合无关历史正文与文件变更。缓存仅保留上一版 ID 分组，不积累任务或正文。
- 相同条目键的权威替换可能改变角色、阶段和过程分类，事件 reducer 必须更新所属回合的键数组引用，以唤醒该回合订阅；文本 Delta 保持键数组引用不变。不能通过忽略本回合变化换取历史渲染隔离。
- 回归入口：共享 `timeline-turn-groups.test.ts` 覆盖引用复用、续跑、补页、删除与重分组；桌面 `task-timeline-structure.browser.test.tsx` 同时驱动 Web 和桌面真实 Store，在 Chromium / WebKit、Codex / Claude 下断言无关历史正文零重复读取，以及同键权威阶段更新仍正确折叠。
- 共享会话列表保留全部已加载正文，不使用回合虚拟滚动。`content-visibility` 只跳过屏外渲染，不释放 DOM、组件或订阅；分页也不限制累计驻留。两端稳定回合渲染工厂，共享列表只保留当前一版行元素，分页状态、页脚和导航变化不得重复构造历史；导航尺寸观察器按入口有无订阅，不跟随回调身份反复重建。
- 容量输入与回收条件见 [会话性能](../../../../docs/internals/conversation-performance.md) 及 `tests/performance-budgets.json` 的 `activeConversation`。`conversation-capacity.browser.test.tsx` 覆盖千回合工厂计数与真实选择；`task-timeline-capacity.browser.test.tsx` 同时驱动两端四分屏，关闭后根/Item Store 的 UI 订阅归零，反复开关不累积，其他分屏和后台执行保持独立。DOM 移除与退订不能替代 GC 后堆快照验收。

## 查看图片与等待的操作归组

- 两端复用 `timeline-operation.ts` 分类连续操作；标签为“查看图片”或“等待”的 `activity` 与命令、工具归入同组，按一次工具调用汇总数量与运行、失败状态，普通活动继续保留分隔语义。后续助手正文到达且组内操作结束后一起收起，重新展开仍可通过图片路径打开预览。
- “等待”在 `pending` / `running` 状态时保持整组展开，结束或历史记录缺失状态时随组收起；展开后保留等待时长详情。回归入口 `wait-activity-fold.browser.test.tsx` 使用两端真实 Item Store，覆盖 Chromium / WebKit、320px / 960px、正文先到达再结束等待和再次展开。
- 活动状态图标与标题使用共享 `TraceIcon` 居中，不依赖行内基线。回归入口为两端 `task-timeline-operation-groups` 单元测试，以及桌面同名浏览器测试和 `image-view-activity.browser.test.tsx`，覆盖宽窄容器、Chromium / WebKit、图标中心线及预览回调。
- 折叠操作摘要的图标与文字统一使用默认灰色，即使组内有失败条目也不切换危险色；保留摘要中的失败数量，展开后的失败条目继续表达错误状态。

## 思考摘要标题去重

- 两端复用 `reasoning-summary.ts`，思考摘要开头独占一行的 Markdown 标题或加粗标题只在外层折叠入口展示，展开正文移除该标题；普通首段、代码块及后续小节保留。
- 正文字符串与增量快照使用同一标题偏移，防止懒加载 Markdown 后标题重新出现；仅处理新增 Chunk，保留旧快照边界。回归入口为共享 `reasoning-summary.test.ts`、Web `task-timeline-reasoning.test.tsx` 和桌面 `reasoning-item.browser.test.tsx`（Chromium / WebKit）。

## 完成回合的文件修改布局

- 完成的文件修改在回复末尾统一汇总；两端在操作分组和入场容器创建前使用 `turn-process.ts` 的可见性规则过滤行内条目，避免空容器的间距随修改次数累积。保留运行中修改行和最终汇总卡片；回归入口为两端 `task-timeline-completed-spacing` 测试，桌面以真实 CSS 覆盖历史加载、运行转完成和过程折叠后的间距。

## 上下文压缩的完成态折叠

- 上下文压缩等带 `transient` 标记的活动在完成回合中统一收入“已处理”执行过程，默认折叠；缺失最终答复阶段、活动完成事件或活动晚于答复到达时也不得留在结果区。
- 两端复用 `turn-process.ts` 的 `resolveTimelineActivityStatus`：运行中已结束的瞬时活动隐藏，结束回合展开过程时恢复条目，保留明确失败状态并消除残留运行图标，不修改原始记录。中断和失败回合继续遵循下一次提交后折叠的既有规则。
- 回归入口为 Web 的 `task-timeline-context-compaction.test.tsx` 和桌面的 `task-timeline-context-compaction.browser.test.tsx`；桌面覆盖 Chromium / WebKit 的折叠、展开与再次收起。

## ACP 会话通知与压缩

- ACP v1 使用 `clientCapabilities.session.notices` 和 `clientCapabilities.session.compaction`。通知按会话路由，保留严重级别并允许本地关闭。通知仅保留在当前运行时的有界任务视图，不进入会话历史或任务状态判定。
- 压缩条目保留在时间线首次出现的位置。后续状态更新和摘要分块按原 ID 原位应用，摘要显式清空和省略遵循 ACP 的补丁语义。完成后条目仍可见，摘要默认折叠。两端共用 [会话更新组件](../../../../packages/ui/src/agent/acp-session-updates.tsx)。
- 摘要以文本增量传输，只唤醒所属条目。历史使用原有回合匹配锚点，重放可补回压缩条目而保留应用侧回合身份。回归覆盖 [ACP 回放](../../../../packages/provider-acp/src/replay.test.ts) 与 [桌面浏览器时间线](../../../../desktop/src/features/workbench/components/task-timeline-context-compaction.browser.test.tsx)。协议依据为 [Session Notices](https://agentclientprotocol.com/rfds/session-notices) 与 [Session Compaction](https://agentclientprotocol.com/rfds/session-compaction)。

## ACP 新聊天首发

- Web 和桌面在发送后即可用同一提交键停止准备或启动中的请求。停止回执返回后恢复输入，已经投递的消息按指定回合取消。取消超时只结束本地执行态，不弹出中断或结果未知提示。准备、启动、运行和取消期间禁用归档与删除。
- 首次发送在应用任务落库后即更新两端侧栏，默认标题为「新聊天」。Web 通过工作台事件刷新项目任务目录，桌面使用创建回执更新目录。ACP 会话初始化、发送与首屏快照沿用该应用任务 ID。回归覆盖 [Web 端首发接管](../../../../tests/e2e/app-shell-acp-task-handoff.spec.ts) 和 [桌面草稿首发](../../../../desktop/tests/browser/acp-draft-composer.browser.test.tsx)。
- Web 与桌面启动时并行读取已启用 Agent 的宿主持久快照，再按顺序后台刷新。单个请求失败或在 8 秒内未完成时继续下一个。快照按 Agent 跨项目、分屏和应用重启复用，登录和连接设置保存等显式变动可刷新对应 Agent。
- 同一 Agent 的真实发送可立即取消独立刷新连接。真实会话上报的思考、速度等配置按模型补入快照。用户切换模型时重新选择该模型的参数，权限和模式继续沿用当前选择。
- 草稿读取启动快照，已有会话优先展示会话状态，两者均本地切换模型、思考和权限。真实发送在任务锁内应用用户明确改过的配置，未改动的值沿用真实会话设置。失败重试保留配置意图和请求身份，用户改选后仍复用原任务。回归覆盖 [启动顺序与超时](../../../../packages/ui/src/core/acp-preview-cache.test.ts)、[双端草稿](../../../../desktop/tests/browser/acp-draft-composer.browser.test.tsx) 和 [宿主应用配置](../../../../packages/provider-acp/src/initial-config.test.ts)。

## ACP 斜杠命令

- 输入框以当前 Agent 会话上报的命令清单为来源，空清单清除旧建议。新草稿及跨 Agent 接续读取应用启动缓存中对应 Agent 的命令。项目初始化沿用应用入口，Agent 公布同名命令时选择原生命令。
- Codex 菜单隐藏只修改 Agent 会话标题的 `/rename`。当前配置提供计划模式时，菜单复用协作模式控件并隐藏 `/plan`。中文界面翻译已知命令的菜单文案，技能补全使用 `$技能名`。实现见 [共享命令菜单](../../../../packages/frontend-core/src/acp-command-items.ts)，命令语义见 [Codex ACP](https://github.com/agentclientprotocol/codex-acp/blob/v2.8.0/src/CodexCommands.ts) 和 [Codex 技能](https://learn.chatgpt.com/docs/build-skills)。
- 所有 ACP 菜单按命令名称去重，保留首项、原始发送名称和顺序。精选 Agent 的任务标题沿用应用入口。Antigravity、Claude、CodeFree O 和 OpenCode 的已知命令提供中文搜索和简短说明，Agent 公告的有效参数提示优先。CodeFree O 与 OpenCode 内置命令仅给出 `$ARGUMENTS` 时展示已确认的参数用法。见 [Antigravity 计划命令](https://antigravity.google/docs/plan/)、[Claude ACP 命令](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.109.0/src/slash-commands.ts) 和 [OpenCode ACP](https://opencode.ai/docs/cli/acp/)。
- 原生命令名称和参数按普通 `session/prompt` 与附件一同提交，输出沿用现有聊天增量、会话配置和结构化事件。回归入口为 [双端草稿浏览器测试](../../../../desktop/tests/browser/acp-draft-composer.browser.test.tsx)、[共享连接测试](../../../../packages/provider-acp/src/connection.test.ts) 和 [编译宿主测试](../../../../tools/acp-host.test.mjs)。协议依据为 [ACP v1 Slash Commands](https://agentclientprotocol.com/protocol/v1/slash-commands)。
- 草稿以已公告的 ACP 命令开头时，命令名后的空白结束补全。参数中的 `#` 与路径保留在原文中。候选为空时 Enter 继续使用普通提交行为。
- Codex 目标随会话推送到右栏上下文，`null` 清除目标。右栏按 Agent 声明显示暂停、恢复和清除操作，状态以 Agent 公告为准。恢复可跨越后台回合，收到确认的状态公告即可结束按钮等待。协议依据见 [Codex ACP 目标扩展](https://github.com/agentclientprotocol/codex-acp/blob/v2.8.0/docs/air-extensions.md#goal)。

## 对话 JSON 导出

- 两端任务菜单复用 [导出器](../../../../packages/frontend-core/src/conversation-export.ts)，仅点击后以 `summary: false` 遍历完整 `turnsNextCursor` 链，包含回合与过程条目续页；不使用已渲染历史或摘要代替完整记录。按回合/条目 ID 去重并恢复时间顺序，响应归属异常、循环游标、读取失败或超过 64 MiB 时明确失败，不下载截断结果。
- 完整历史归并、去重与 JSON 序列化在按需创建的共用 Worker 内执行；逐页请求并等待处理，成功或失败均终止 Worker。长字符串按固定窗口转义，输入和输出均累计 UTF-8 字节预算，禁止为校验大小生成整页/整份字符串和编码缓冲。输出使用 Blob 分片，Web 直接下载；桌面在 Worker 释放后异步读取正文交给原生保存接口，原生 IPC 仍有整份字符串开销。64 MiB 是文件限制，不承诺进程内存上限。
- JSON 保留 `format: codexly-conversation`、`version: 1`、`exportedAt`、`task` 与 `turns`。各端条目变体原样保留，附件只含元数据，不加入内部游标、授权下载 URL、设置或附件二进制；运行中任务不承诺原子快照，也不提供导入恢复。
- 菜单互斥状态跨关闭重开共用，结束即释放；导出模块按需加载。Web 下载后延迟释放 Blob URL，桌面专用命令只写入原生保存窗口选择的路径，取消返回正常空结果，不授予通用文件写权限。
- 验证：`conversation-export.test.ts`、Web 的 `app-shell-conversation-export.spec.ts`（三引擎宽窄屏）、桌面的 `project-sidebar-task-row.browser.test.tsx` 与 `conversation_export_commands` Rust 测试。操作说明见 [工作台使用](../../../../docs/user/usage.md)。

## 常用提示词契约

- Web、移动浏览器和桌面共用服务宿主用户的 `~/.codexly/state.sqlite3`；共享 SQL 在 `packages/protocol/src/saved-prompts-sql.json`，Node 通过 SQLite Worker、桌面通过 Tauri 原生目录命令执行，不启动引擎，不让桌面绕行 HTTP。
- 两端装配统一的 `saved-prompts-sync.ts` 协调器，按单条提示词保存或删除，禁止以旧列表覆盖另一端数据。首次按 ID 分批迁移旧 localStorage；成功导入后才清理源数据，失败可重试且保留可见快照。持久导入回执独立于记录保留，避免重试复活已删除提示词。
- 多分屏共用一份快照和一组前台监听；首个订阅、窗口聚焦及恢复可见时刷新，无后台轮询。迟到读取与保存串行，失败保留当前快照和编辑草稿；项目删除由数据库触发器清理该项目的提示词。
- 同步回归入口：Server `saved-prompts.test.ts`、Client `http-client-saved-prompts.test.ts`、Frontend Core `saved-prompts-sync.test.ts`、Rust `local_catalog::saved_prompts::tests`、桌面双浏览器 `saved-prompts-sync.browser.test.tsx`，Web 三浏览器 `app-shell-saved-prompts.spec.ts`。

- 标题（`name`）是唯一搜索依据；`/` 保留命令与 Skills，`#` 仅列出当前项目可用的自定义提示词。两端复用 [触发解析](../../../../packages/frontend-core/src/prompt-trigger.ts) 与 [提示词存储](../../../../packages/frontend-core/src/saved-prompts.ts)，标题支持内部空格。
- 同范围标题去除首尾空白后按大小写不敏感规则去重；项目同名标题覆盖全局标题，其他项目不可见。旧存储的 `shortcut` 不再参与匹配，旧版同名记录按 ID 全部保留，允许在原范围内编辑正文；写入仅保留当前字段。
- 选择仅替换光标前的触发片段，保留前后文本、文件和 Skill 引用及编辑器焦点，不自动提交。读取与索引复用快照，候选上限仍为 12。
- 验证入口：`pnpm exec vitest run packages/frontend-core/src/saved-prompts.test.ts packages/frontend-core/src/prompt-trigger.test.ts`；Web 回归为 `tests/e2e/app-shell-saved-prompts.spec.ts`，桌面回归为 `composer-ownership.browser.test.tsx` 与 `saved-prompts.browser.test.tsx`。

## 异步问答提醒

- 完成回合中的非空助手 `questions` 属于执行过程，无论消息阶段缺省、`partial_answer` 或 `final_answer`；普通部分答复继续保留。两端折叠分类与历史过程分页复用 `turn-process.ts`，展开可恢复问题及选项，重新展开不得重复读取历史。回归入口为两端 `task-timeline-process` 测试、Web `app-shell-async-question-fold.spec.ts`（宽窄屏）和桌面 `task-timeline-async-question.browser.test.tsx`。
- 两端仅将完整助手问题消息投影为待回答通知和任务活动；普通消息及 Token 增量直接跳过。每组新问题独立提醒，事件重放须去重。
- 待回答与待审批分开显示，任务可以继续执行；聚焦任务仅确认通知已读，不解除尚未处理的问题。成功回答或显式关闭只解除对应问题，其他问题和审批保持等待。
- 全局活动摘要的 checkpoint 只表示最近一次状态事件，不代表本次读取时刻；回答、关闭问题可以在事件流之外改变等待状态。两端不得以聊天 Token 的较新水位拒绝当前活动摘要，在途响应仍按读取开始时的活动记录引用隔离；合并摘要只能提升详情快照的保护水位，不能降低它。回归入口为两端 `project-runtime-activity-sync.test.ts`，覆盖回答后继续输出、审批解除和迟到详情保护。
- 复用既有全局活动订阅和有界通知去重，不新增轮询或逐 Token 历史扫描。验证覆盖两端任务状态、Web 问答 API 与桌面原生活动/系统通知。
- 底栏通知历史及其本地存储已移除，不再从实时事件或活动摘要收集通知列表。正常系统通知的去重、权限、偏好开关及任务活动同步继续保留。
- `task-notification-read.ts` 仅发布任务已查看信号，平台订阅后撤销对应系统通知；不保存通知列表，不解除审批或异步问题。Token 输出不进入回收路径；可见任务收到新的提醒事件和后台恢复前台时仍须回收。验证入口为两端 `project-runtime-notifications.test.ts` 与通知生命周期测试。

## 异步回答与引导的投递确认

- 两端通过 `prompt-delivery.ts` 核对引导回执。ACP 直接引导和队列引导使用本次投递对应的用户消息 ID，附件存入历史时可以取得新的 ID。旧运行时的回执沿用正文、附件 ID 与技能名称匹配。发送前已记录的消息及其别名不得确认新投递，回合进入权威终态时解除等待。事件先于 HTTP / IPC 回执到达时直接从当前 Store 确认。
- 异步问题的本地处理身份由回合、完整问题及选项和同文出现次序确定，不绑定可能重建的原生消息 ID。已回答、已关闭与在途草稿均使用稳定身份；原生活动通知仍使用原生 ID，并兼容旧版原生 ID 记录。真正再次提出的同文问题保持独立。
- Web 回答或关闭成功后，先取消在途问题查询，再写入最新集合，避免较晚返回的旧查询复活问题。持久回答补回历史时，只在对应问题与下一次同文提问之间识别原生回执，不复用后一次回答。
- 同一运行时合并历史快照、`item.started` / `item.completed` 和 `turn.completed` 时均保留已确认的 `identityAliases`；实时事件或终态摘要省略别名不能撤销身份关系，否则随后补回的持久回答会重复出现在助手回复之后。原生回答与持久回答交替使用各自 ID 时仍在原位置接管为唯一实体。仅依据明确 ID 关系合并，不因正文相同合并独立消息。两端真实 Store 共用 `testing/task-identity-contract.ts` 验证三类事件后反复恢复及顺序稳定；新 session 继续丢弃旧身份。
- 回归入口：共享 `prompt-delivery.test.ts`、两端 `composer-queue-state.test.ts`、Web `use-async-questions.test.tsx`、Core `async-question.test.ts` 及桌面 `async-question-projection.test.ts`、`async-question-dock.browser.test.tsx`。聊天流式连续性继续由 Web `app-shell-async-questions.spec.ts` / `app-shell-runtime-queue.spec.ts` 与桌面 `task-timeline-running.browser.test.tsx` 验证。
- 即时引导受 ACP 会话公布的能力约束。提交生命周期沿用 TanStack Query 的查询取消与缓存写入约定。

## 任务事件消费与双端回放

- Web 与桌面复用 [事件 reducer](../../../../packages/frontend-core/src/task-event-reducer.ts) 和 [计时规则](../../../../packages/frontend-core/src/task-event-timing.ts)。[TaskEventModel](../../../../packages/protocol/src/task-event-model.ts) 从公开 AgentEvent 派生判别联合，按平台绑定条目、回合、审批和推理载荷；默认模型与公开协议双向兼容，审批 created/resolved/expired 保持各自状态判别。
- 此模型是消费契约，不新增线缆协议或逐事件转换。两端通过 [共享任务 Store 运行时](../../../../packages/frontend-core/src/task-store-runtime.ts) 校验身份与 checkpoint、恢复快照、拼接历史并提交事件批次。增量缓冲和命令输出预算由平台注入或装配，HTTP/WebSocket 与 Tauri 调用由平台入口执行。桌面公开摘要、文件修改 stats、终端审批及附件扩展不得因共享化丢失；message.skills_updated 仍由原生适配层原位应用。
- 平台注入快照归一化、实体工厂、通知保留规则与终态错误权威策略。桌面以 Rust 归并的终态为准，null 错误也具有权威性；Web 保留原有不可重试错误回退。不能在共享逻辑中硬编码平台或 Provider 分支。
- [共享快照恢复控制器](../../../../packages/frontend-core/src/task-snapshot-recovery.ts) 管理退避重试、并发上限和取消。任务取消后重新排队须重新确认请求身份，避免迟到响应覆盖新的会话基线。平台负责发起读取、诊断以及发布时机，桌面可见性控制继续在平台入口处理。
- ACP 分页快照确认任务已空闲或失败时，合并保留下来的旧前台回合显示为中断，保留已收到的正文，并结束尚未完成的工具状态。回归入口为 `task-store-reconciliation.test.ts`。
- 提交响应先于空 turn.started 到达时，保留已显示条目及 Store 身份；权威用户消息必须原位接管提交占位，不能移动到已到达的助手回复之后。
- 两端调用 [同一回放契约](../../../../packages/frontend-core/src/testing/task-event-replay.ts)，直接驱动真实 Store，覆盖 Codex/Claude、单条/批量、重复及身份过滤、审批终态、推理、命令输出、错误恢复和终态摘要接管。增量批次只发布目标条目一次，不读取无关历史全文。入口为各端 runtime/task-store-event-replay.test.ts；共享改动同时执行两端 runtime 测试、类型检查与根性能套件。

## 可见任务与通知已读

- 两端复用 `task-view-state.ts` 和 UI 的 `use-task-visibility.tsx`，按任务窗口渲染生命周期登记；前台分屏的所有可见任务均同步消费侧栏提醒和消息中心未读，不依赖活动输入窗口、点击或滚动。
- 页面隐藏时保留新通知未读；恢复可见或窗口重新获得焦点时自动确认所有仍显示的任务。React Activity 隐藏、任务卸载及删除必须注销身份，避免旧焦点持续吞掉后台通知。
- 使用已有活动订阅与页面生命周期事件，不增加轮询、逐 Token 扫描或滚动状态；已读不解除审批和待回答事实。桌面可见任务的新终态同时确认原生活动。
- 验证入口：共享 `task-view-state.test.ts`、两端 `project-runtime-notifications.test.ts` 与桌面 `task-visibility.browser.test.tsx`（Chromium / WebKit，覆盖无点击分屏、滚动、隐藏和恢复）。

## 用户消息再次编辑

- 用户消息的编辑动作只回填所属会话草稿并聚焦，不修改历史、不自动提交。发送继续使用现有新输入路径，原始消息与回复保留；两端共用 `message-edit-draft.ts` 和 UI 的 `message-edit.tsx`，不创建历史更新协议或额外请求。
- 恢复正文原始空白及当前可用技能令牌，已移除技能回退为 `$name` 文本；历史附件 URL 不能当成可提交附件，附件沿用输入框历史导航语义。回填时退出历史导航并关闭建议菜单，保留当前附件和发送设置。
- 编辑入口紧邻复制，仅用户消息提供；独立只读时间线和桌面非写入所有者隐藏入口。分屏动作绑定各自 Composer，不能查询全局输入框或改变其他聊天焦点。
- 回归入口：`packages/frontend-core/src/message-edit-draft.test.ts`、`desktop/tests/browser/message-edit.browser.test.tsx`；浏览器套件驱动两端真实时间线与输入框，覆盖 Chromium / WebKit、360px / 960px、回填、焦点、修改后新输入提交、原消息不变、只读和分屏隔离。

- Web 完整发送回归：`tests/e2e/app-shell-message-edit.spec.ts` 在 Chromium / Firefox / WebKit 验证宽窄屏点击、真实提交请求、新条目追加及旧消息和回复保留。

## 跨任务复制用户消息

- 含附件的用户消息将正文和来源任务附件引用写入系统剪贴板。目标任务输入框粘贴时按来源权限读取文件并走正常附件校验。读取期间暂停提交，切换任务时取消读取。复制纯文本消息沿用原有剪贴板格式。
- Web 回归覆盖正文、图片和文件正文，桌面浏览器回归覆盖原生复制桥接和仅含附件的消息。[Web 剪贴板测试](../../../../tests/e2e/app-shell-clipboard.spec.ts) [桌面剪贴板测试](../../../../desktop/tests/browser/message-clipboard.browser.test.tsx)

## Git 提交草稿清理

- Web 与桌面共用 `use-git-commit-draft.tsx` 和 `git-commit-workspace.tsx`。本地提交成功后同步清空内存引用与持久草稿中的提交信息、生成撤销内容及本次文件选择，再更新 React 状态；不能仅依赖下一次渲染或 250ms 防抖保存。
- 提交响应晚于面板卸载时仍必须清理原仓库、工作树和分支的草稿，避免重新打开恢复已提交信息。请求失败保留草稿；普通关闭、刷新与重新打开继续保留未提交信息。
- AI 生成遇到 Git 快照过期时，提示用户刷新变更并复核勾选范围后重新生成。刷新图标位于「变更」分组的文件数左侧，提示为「刷新变更」，空工作树也提供入口。详情保留原始错误，刷新读取当前工作树并保留现有提交信息。[Web 提交流程回归](../../../../tests/e2e/app-shell-commit-mutation.spec.ts)
- 回归入口：`desktop/src/features/workbench/components/commit-draft-cleanup.browser.test.tsx` 驱动两端真实面板，在 Chromium / WebKit 覆盖面板存活、等待中关闭及请求失败；`commit-selection.browser.test.tsx` 保护普通关闭恢复与刷新选择。

## 中断结果正文恢复

- Codex 流式消息在收到 `item.completed` 前可能尚未进入原生历史；中断终态与历史快照中的空消息不能撤销此前已显示的正文。两端复用 `interrupted-replies.ts`，在中断终态按项目、任务、回合和消息 ID 保存非过程助手正文，正常流式输出不逐 Token 写盘。
- 首屏创建、hydrate、reconcile 和历史续页均应用同一恢复规则，仅补充匹配的中断回合；正常完成回合以及已有非空权威消息保持原样。Web 使用当前浏览器存储，桌面注入原生 `appPreferenceStorage`；恢复记录不替代原生历史，不提供跨浏览器同步。
- 验证入口为两端 `task-store-interrupted-replies.test.ts`（真实 Store 重建、新 session、空终态及重复恢复）、共享 `interrupted-replies.test.ts`，以及 Web `app-shell-interrupted-replies.spec.ts`（Chromium / Firefox / WebKit、390px / 1280px、停止后切换与页面重启）。

## 虚拟列表焦点

- 键盘请求的离屏目标应在虚拟行挂载后完成聚焦，不能依赖库内短时轮询或增加超时掩盖挂载竞态。初次渲染、普通滚动不得抢占输入焦点；等待期间用户移到其他输入区时取消焦点交接。
- Web 与桌面复用 `virtual-tree-focus`；回归覆盖一万文件 End 键跳转和真实 Chromium / WebKit 渲染。
