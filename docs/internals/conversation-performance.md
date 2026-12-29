# 会话加载与性能 / Conversation Loading and Performance

本文说明当前 Codexly 的会话加载与资源管理行为，适用于 ACP 任务，以及 Web（含移动端）和 Windows、Ubuntu、macOS 桌面应用。各端共用按需加载、回合虚拟滚动与增量渲染。

This document describes current conversation loading and resource management for ACP tasks across Web (including mobile) and Windows, Ubuntu, and macOS desktop apps. All clients share on-demand loading, turn virtualization and incremental rendering.

## 会话历史 / Conversation History

当前 Web、移动浏览器和桌面共用 ACP 历史投影。命中缓存时从文件尾部有界读取，每页最多 20 个回合、读取窗口最多 4 MiB；继续加载通过游标读取更早回合。缓存未命中时通过原厂会话 ID 发起 `session/load`，逐回合处理历史重放并等待写盘背压，不将整个会话一次性读入内存。完整冷重放等待 `session/load` 成功响应及此前投影处理完成后提交，界面仍按本地页读取。

Both interfaces share the ACP history projection. Cached reads return up to 20 turns from a bounded 4 MiB tail window. A cache miss loads the original session through ACP and processes replay one turn at a time with disk backpressure. After a successful v1 `session/load` response and completion of preceding projections, the client publishes the rebuilt history. The UI reads the local history in pages.

可重放正文缓存的容量目标为同机共享 256 MiB。冷启动首读只获取当前会话的使用租约并读取所需历史页。缓存容量扫描随现有的释放维护执行，优先淘汰最久未访问的闲置会话。实际握手未确认 `loadSession` 的历史不会自动删除。活动视图、分页读取、导出和运行中会话持有跨进程保护，允许暂时超额，释放后再回收。新生成的回答续文和工具详情附件计入此目标；原厂历史、兼容性存储、用户上传附件及旧版混合仓储附件单独保留。每次重建只保留当前及一个旧代际；过期游标明确提示刷新，不改读其他版本。

Replayable history has a shared 256 MiB cache target. On cold start, the first read acquires a lease for the requested session and reads the requested history page. Release-time maintenance scans cache usage and evicts the least recently accessed idle sessions. Active views, exports and running sessions hold cross-process protection and may temporarily exceed the target. New answer continuations and tool-detail attachments count toward the cache target. Unknown or non-replayable history, native agent storage, user uploads and legacy mixed attachments are retained separately. Replay keeps the current generation and one previous generation. Expired cursors fail explicitly.

## 共享聊天组件 / Shared Chat Components

Web、移动浏览器与桌面共用新版 [shadcn/ui AI Elements](https://ui.shadcn.com/docs/ai-elements) 组合：Message/Bubble 呈现消息，Trace 呈现推理、工具、计划与任务，Code Block 呈现代码和终端输出，Input Group、Attachment、Item 承载输入、附件和审批。主题继续使用项目的颜色、字体、圆角与紧凑密度；平台层只负责翻译及文件、传输等适配。

Both editions compose messages, traces, code, input, attachments and approvals from the current shadcn/ui primitives, sharing one implementation while retaining the project's theme and platform adapters.

会话从首屏开始按回合虚拟滚动。`@tanstack/react-virtual` 计算可见范围，上下各预渲染 3 个回合，最后 2 个回合常驻，保证流式回答和新提交能及时显示。每段连续的屏外回合合并为一个高度占位，卸载正文、工具卡片和对应的界面订阅。未测量的高度先估算，挂载后按实际布局更新。20 回合是历史分页大小，短会话也使用同一套窗口逻辑。

Turn virtualization starts on the first page. The shared virtualizer renders the visible range, three extra turns on each side and the last two turns. Each contiguous gap uses one spacer. Offscreen content and its UI subscriptions unmount. Measured heights replace estimates as turns enter the window. The 20-turn history page size is independent of rendering.

滚动容器沿用 `@shadcn/react` Message Scroller。上滚暂停跟随，回到底部或主动发送恢复跟随。加载更早历史时按回合键保留阅读位置。目录和应用内搜索先挂载并测量目标窗口，再定位具体消息。焦点和当前选区所在的已挂载行临时保留，焦点移开或选区清除后按窗口回收。浏览器原生查找、全选和跨回合复制仅覆盖已挂载内容。查找更早的消息请使用应用内历史搜索，获取完整对话可使用导出功能。

Message Scroller manages following and navigation. Scrolling up pauses following. Returning to the bottom or sending resumes it. Stable turn keys preserve reading position on prepend. Navigation and in-app search mount the target before locating the message. Focused and selected rows stay mounted until released. Native find, select all and copy cover mounted content only. Use history search to locate earlier messages and export to retrieve the full conversation.

### 活跃长会话的容量与回收验收

分页限制每次读取量。已加载的原始数据、索引和测量缓存仍会随历史增长，单个超长回合也可能包含大量内容。每个分屏独立维护可见窗口，活跃会话没有固定堆内存上限。

共享列表仅缓存当前窗口内已提交的行。页脚通知、发送信号和导航宽度变化复用未变的行。正文增量由目标 Item Store 发布，重新进入窗口时读取最新状态。阅读留白在同一帧合并问题节点的批量增删，正式消息接替临时消息时立即校准。首次显示时已结束生成的简单单段文本直接渲染为段落，含标记、链接、文件引用或多块快照的内容继续使用 Markdown 渲染器。流式输出结束时复用原来的段落。

长驻聊天视图和输入框在向子组件、Context 或 Effect 暴露需要稳定引用的事件回调时，使用共享 [`useStableCallback`](../../packages/ui/src/core/use-stable-callback.ts)。对外函数只持有一个 ref，提交时替换实现，避免 V8 的共享闭包作用域把旧渲染串联起来。渲染期间调用的函数应从模块级工厂按需创建，只捕获所需输入。发送与失败恢复使用发起操作时的草稿绑定，跨过 `await` 后仍指向原会话。

Long-lived chat views and composers use the shared [`useStableCallback`](../../packages/ui/src/core/use-stable-callback.ts) for event handlers that need stable identity across child, context, or Effect boundaries. The wrapper holds a single ref and replaces its implementation at commit, avoiding V8 closure chains that retain old renders. Functions called during render come from module-level factories that capture only their inputs. Submission and failure recovery keep the draft binding from the start of the operation across `await`.

容量目标由根 `tests/performance-budgets.json` 的 `activeConversation` 统一描述，作为验收输入规模，**不是产品硬限制，也不是已证明的设备内存容量**：

| 场景       | 目标规模                                 | 验证范围                                                                                                                                         |
| ---------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 单窗长会话 | 1,000 个已加载回合                       | 首屏限制挂载量、页脚更新复用正文、跳转至屏外回合内的消息、返回最新后卸载目标                                                                     |
| 多分屏     | 4 个任务，每屏 250 回合，总计 1,000 回合 | Web 与桌面真实时间线及 Store；ACP 智能体（夹具覆盖 Codex / 第三方 ACP）；每回合一问一答，每条正文至少 256 字；120 批目标消息增量；关闭/重开 3 轮 |
| 移动 Web   | 单任务 250 回合                          | 容量目标；真实触屏设备的内存、查找和选择尚需专项验收，不能由桌面浏览器测试替代                                                                   |

自动回归入口为桌面浏览器套件中的 `conversation-capacity.browser.test.tsx` 和 `task-timeline-capacity.browser.test.tsx`，覆盖 Chromium / WebKit；后者同时调用 Web 与桌面组件。普通首屏 10 回合性能测试继续保留，但不能用它证明完整长会话的驻留成本。数量计数属于自动门槛；耗时、堆内存和进程内存必须注明环境、正文/附件规模及是否执行 GC，尚不据此宣称通过千回合设备容量认证。

回收按资源所有者验收：

- **仍打开的分屏**：每个分屏只订阅窗口内及临时保留的回合正文。120 批增量不得重读无关历史正文，其他分屏的订阅数不得增长。新增、补页或权威条目替换仍应正确显示，不能靠冻结历史换取低计数。
- **关闭分屏或离开任务**：该时间线的根 Store、Item Store 界面订阅归零，回合 DOM 从文档移除；其他分屏订阅数保持不变。反复开关 3 轮后，每次挂载的订阅数应与首轮一致。该测试保留 Store 以持续计数，不能把它当作堆释放证明。
- **隐藏工作台**：React Activity 暂停界面副作用但保留 DOM 和组件状态；退出设置后恢复，不能将隐藏称为释放正文。后台运行事件接收与界面生命周期分开。
- **子代理摘要**按任务 Store 和回合键数组复用索引，只通过 `peek()` 读取委派身份与有界预览。运行进度由可见成员行订阅。打开详情时按来源读取记录，每次显示 50 条，关闭后解除订阅。
- **关闭详情**：卸载大型工具、执行过程和子代理详情；其观察器、监听、动画及待执行帧应随边界清理。会话滚动容器的观察器与监听随时间线卸载清理，不为每个历史回合增加轮询。
- 界面退订后，运行回合、在途提交、队列和后台终端仍按既有规则保留**运行时**。空闲且无消费者后才释放传输资源。**非活跃快照**按下文的客户端预算回收，重新打开可读取磁盘历史。
- **内存专项验收**：生产构建先预热，固定同一批任务与正文，记录基线；重复打开、输出、关闭，等待详情退出与任务退订，执行 GC 后比较堆快照。分别记录活跃正文、允许保留的非活跃缓存、脱离文档 DOM 的引用链、监听/观察器和进程内存；超过缓存预算的任务须被淘汰，已淘汰任务不得仍被 UI、观察器或帧回调引用。固定数据重复开关不得按轮次持续累积可达对象。此项需要真实浏览器/WebView 与目标系统测量，订阅归零和 DOM 移除只能证明各自的边界。

Virtualization bounds the number of mounted rows. Loaded data and measurement caches still grow with history. Capacity tests cover 1,000 turns and four real timelines of 250 turns each. Mobile capacity and post-GC heap reclamation require separate device measurements. Closing a timeline must remove its DOM and all UI store subscriptions without affecting other panes or stopping background task execution.

工具和任务的折叠详情只在展开时挂载，关闭后不解析大型输出。开启独立文件差异时，一个运行中的回合可以包含多张卡片。文件名和统计随回合挂载，补丁正文接近视口时才解析和高亮，离开后保留实测高度。行内最多显示 200 行正文，遇到超过 4,000 字符的代码行提前停止。完整视图使用原始补丁，大于 200 行时由一个共享 Worker 异步高亮，关闭最后一份大补丁后空闲 5 秒释放。已在内部滚动、持有焦点或选区的预览保留阅读状态。历史按页读取，文件树及超长代码的专用虚拟化保持独立。

Collapsed tool and task details unmount their expensive content. Inline file diffs retain their headers and statistics while patch previews load near the viewport. Offscreen previews keep their measured height. Inline previews show up to 200 lines and stop before a line longer than 4,000 characters. Full views use the original patch. Diffs over 200 lines share one worker for highlighting that shuts down five seconds after the last large view closes. Focused, selected or internally scrolled previews retain their reading state. History remains paginated. File-tree and long-code virtualization remain independent.

连续命令、工具与查看图片操作共用最多五行的摘要窗口，完整参数与输出只在用户打开独立详情弹窗时挂载。详情标题固定，终端与其他正文共用一个纵向滚动区；用户上滚暂停跟随，回到底部后恢复。主动发送新问题时按当前视口和本轮内容测量尾部留白，向上阅读时保留位置，吸顶摘要可返回最近滚过的问题。

Consecutive commands, tools, and image-view operations share a summary window showing up to five rows. Complete parameters and output mount only when a detail dialog opens. Its title stays fixed while terminal output and other content share one vertical scroll area; scrolling upward pauses following, and returning to the bottom resumes it. Sending measures reading space from the viewport and current turn. Reading earlier content preserves your position, with a sticky summary linking back to the latest question you scrolled past.

新增执行步骤以轻量淡入呈现，状态变化及详情展开、收起带短过渡。运行标题和生成提示使用横向扫光。静态渐变蒙版和文字层同步反向平移，文字保持原位，避免逐帧重绘渐变。初始历史、逐 token 更新和重新展开不会重复播放入场；动效不会延迟接收或提交事件。系统启用“减弱动态效果”时关闭这些动画。思考摘要运行时自动展开，结束后收起，并尊重用户手动展开或关闭。

New execution steps use lightweight entry transitions, with brief transitions for status changes and disclosures. A highlight sweeps across running titles and generation labels. A static gradient mask and the text move equal distances in opposite directions, keeping the text in place without repainting the gradient every frame. Initial history, token updates and reopened details do not replay entry animations. Motion never delays event ingestion or commits, and respects reduced-motion preferences. Reasoning opens while streaming and closes afterward unless the user has made a manual choice.

流式正文每次只为本批新增文字淡入，段落和已完成块保持原有身份；新文字从可读亮度开始，在 180ms 内完成透明度过渡，不逐字排队、不改变布局。新增执行步骤同样立即显示，取消阶梯延迟及其额外动画帧调度。切换到后台时取消尚未结束的步骤入场，后台新步骤不启动动画，回到前台不补播；这些规则不暂停接收或提交事件。静态模式始终关闭增量文字动效，即使调用者还保留运行标记。

Each appended text batch fades in independently over 180ms from a readable opacity while paragraphs and completed blocks retain their identity. New steps appear immediately without stagger delays or an extra scheduling frame. Hiding the page cancels entry animations; background arrivals do not animate or replay on return. Event ingestion continues, and static mode always disables incremental text animation.

### 官方模式适配核对 / Official Pattern Alignment

本次对照 [Chat](https://ui.shadcn.com/docs/ai-elements/radix/chat)、[Message](https://ui.shadcn.com/docs/ai-elements/radix/message)、[Reasoning](https://ui.shadcn.com/docs/ai-elements/radix/reasoning)、[Trace](https://ui.shadcn.com/docs/components/radix/trace) 和 [Message Scroller](https://ui.shadcn.com/docs/components/radix/message-scroller) 官方示例。新版 AI Elements 是可复制的组件组合，没有需要整体安装的独立组件包。

The implementation follows the current shadcn/ui composition patterns linked above. AI Elements patterns are copied compositions rather than a separate package to install.

| 关注点 / Area                                          | 适配与取舍 / Implementation                                                                                                                                                           |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat / Message Scroller                                | 已使用官方滚动 primitive，保留分页、用户阅读位置、问题锚点和返回最新入口；不会因本次动效更新重挂回合。Official scrolling primitives retain pagination and reading anchors.            |
| Message / Bubble                                       | 用户消息气泡、助手正文、操作区已共享；正文继续使用增量 Streamdown。Shared message composition with incremental Markdown.                                                              |
| Reasoning / Trace                                      | 推理、工具、计划与过程已组合 Trace，运行时展开并尊重手动选择，折叠详情按需挂载。Trace composition with user-controlled disclosures and lazy details.                                  |
| Code Block                                             | 保留未闭合代码的增量行、复制入口与长代码按需高亮；不能直接用示例中的全文字符串渲染替换这些性能路径。Incremental code and bounded highlighting remain in place.                        |
| 入场与文字动效 / Motion                                | 修复连续增量不重新淡入、静态模式误动画及后台入场未取消；取消阶梯等待，系统减少动态效果设置继续生效。Independent readable fades, no stagger delays, static and background safeguards.  |
| 稳定块 / Stable blocks                                 | 回归直接计数块渲染器调用：128 个完成段落之后追加尾部，不重新调用历史块渲染器；不把 DOM 未重挂当成无需渲染的证据。Renderer-call regression protects completed blocks.                  |
| Sources / Inline Citation / Test Results / Stack Trace | 是否采用专用布局取决于引擎是否提供对应结构化来源、测试或错误字段；普通 Markdown 和终端文本不足以可靠重建这些语义，不根据文案猜测。Specialized layouts require structured engine data. |

官方聊天演示中的模拟等待和全文拼接用于展示流程，生产路径继续使用现有增量事件、块级缓存和异步收尾。此处不引入额外动画库，也不人为延迟模型输出；交互回归覆盖 Chromium、Firefox、WebKit，桌面共享组件覆盖 Chromium/WebKit。

Demo delays and whole-text assembly are not part of the production transport. Existing incremental events, block caching and asynchronous finalization remain in use without an extra animation library or artificial output delays.

## 代码与 Markdown / Code and Markdown

两端共用代码查看器，按需加载语法模块并分批高亮，长代码按可见行渲染。完整代码的 UTF-8 大小超过 128 KiB 时使用纯文本，仍可查看和复制完整源码。流式 Markdown 保留增量内容，尾块异步收尾；正文的动画订阅与稳定内容分离，减少重复渲染。

Both editions share a code viewer that loads grammars on demand, highlights in batches, and renders visible lines for long code. Code whose complete UTF-8 source exceeds 128 KiB uses plain text while retaining the full source for viewing and copying. Streaming Markdown retains incremental content and finalizes its tail asynchronously. Animation subscriptions are isolated from stable content to reduce repeated rendering.

## 缓存与后台更新 / Caches and Background Updates

Web、移动端和桌面在创建缓存时读取本机浏览器或 WebView 报告的内存档位。各项上限按需使用，不预分配，也不轮询系统内存。表内分别列出条目数和估算容量。

Web, mobile and desktop clients use the local memory tier reported by the browser or WebView at cache creation. Each cell lists the entry count and estimated size. Caches grow on demand without polling or preallocation.

| 客户端内存 / Client memory      | 非活跃快照 / Inactive snapshots | 代码高亮 / Highlighted code | 闲置编辑器 / Idle editors |
| ------------------------------- | ------------------------------- | --------------------------- | ------------------------- |
| ≤ 2 GiB                         | 6 / 24 MiB                      | 64 / 12 MiB                 | 8 / 32 MiB                |
| 默认或未知 / Default or unknown | 12 / 48 MiB                     | 128 / 24 MiB                | 16 / 64 MiB               |
| ≥ 8 GiB                         | 18 / 72 MiB                     | 192 / 36 MiB                | 24 / 96 MiB               |

容量或条目数超限时，优先释放最久未使用的条目。单项放不下时跳过该项，快照和高亮结果确认超限后立即停止估算。高亮缓存连续一分钟没有命中或写入就释放。文件差异另有共享高亮器，最后一份预览卸载一分钟后，若语法和主题已加载完毕则释放，期间重新打开可继续复用。当前显示的代码、活跃任务和未保存草稿由各自的视图或会话保留。

Each cache evicts the least recently used entries when either limit is exceeded. Oversized entries bypass the cache. Snapshot and token estimates stop once the entry exceeds its budget. A minute without a hit or insertion releases the highlight cache. Diff previews reuse a separate highlighter for one minute after the last preview unmounts. Once that minute has elapsed, the app releases it if languages and themes have finished loading. Views and sessions retain displayed code, active tasks and unsaved drafts.

两端在页面或 WebView 隐藏时立即暂停 CSS 动画、看板分钟时钟和 Git 周期轮询。可见分屏按帧合并增量，隐藏后首条增量仍立即提交，后续增量按 250 ms 合并，恢复可见时切回下一帧。非增量事件会先按序提交积压内容。桌面持续隐藏 60 秒后暂停详情提交，恢复时合并回放，溢出则从快照恢复。任务通知和状态事件独立处理。空闲任务不保留事件提交的周期定时器。

运行 `pnpm --dir desktop test:browser idle-cpu --reporter verbose --silent=false` 可复测 200 个侧栏加载动画。Chromium 在相同布局下分别采样全部播放、仅视口内播放和模拟页面隐藏时约一秒的主线程任务耗时。该指标包含测试环境噪声，不能直接换算成进程 CPU 占用率。Chromium 和 WebKit 均检查滚动、隐藏与恢复时的播放数量。

Both editions continue committing received task events while the page or WebView is hidden, preventing background state from stalling on animation-frame scheduling. Idle tasks do not retain periodic event-flush timers.

两端仅在助手的完整问题消息到达时记录待回答提醒并更新任务活动，复用现有通知偏好与事件连接；普通消息与流式 Token 不触发通知或额外轮询。待回答状态允许任务继续运行，进入任务只确认通知已读，回答成功或显式关闭后才解除对应问题的等待；其他问题与审批继续保留。

Both editions record an input notification and update task activity when a complete assistant question arrives, reusing existing notification preferences and event connections. Ordinary messages and streamed tokens add no notifications or polling. Tasks can keep running while awaiting answers. Opening a task marks its notifications read; successfully answering or explicitly dismissing a question clears that question's waiting state while preserving other questions and approvals.

## 通知资源 / Notification Resources

系统通知通过事件回调响应点击，不依靠主线程轮询。桌面端与 Web 按任务替换系统提醒，最多保留 64 条活跃通知资源；桌面端额外在 24 小时后回收。标记已读、关闭通知或处理对应请求会撤销相关提醒，不改变其他审批或待回答状态。Ubuntu 的通知关闭由异步 D-Bus 信号处理；Windows 横幅消失后仍可从通知中心点击。

System notifications respond through event callbacks without main-thread polling. Desktop and Web replace reminders per task and retain at most 64 active notification resources; desktop also reclaims them after 24 hours. Reading notifications, disabling them, or resolving the associated request removes the relevant reminder without changing other approvals or unanswered questions. Ubuntu observes asynchronous D-Bus signals; Windows notifications remain actionable in Notification Center after the banner times out.

应用内通知历史最多保留 500 条、256 KiB，优先保留未读摘要；任务去重与事件水位各自最多保留 512 个身份，并限制元数据容量。旧数据恢复时也执行裁剪，避免通知历史拖慢输入和点击；任务本身和会话历史不受摘要裁剪影响。

In-app notification history retains up to 500 summaries within 256 KiB, prioritizing unread entries. Task deduplication and event checkpoints each retain up to 512 identities within a metadata budget. These limits also apply when restoring old data, keeping notification history from slowing typing and clicks while preserving tasks and conversation history.

## Web 多设备与传输 / Web Devices and Transport

Web 服务对任务、搜索、文件和 Git 等指定读取接口的大型 JSON 响应协商 gzip 或 Zstandard 压缩。文件下载与实时事件沿用各自的传输方式。

The Web server negotiates gzip or Zstandard for large JSON responses from selected task, search, file, and Git endpoints. File downloads and live events keep their existing transports.

连接同一 Web 服务的浏览器与设备通过变更通知同步项目待办与异步问答。后台页面只将相关缓存标记为失效，恢复可见后读取最新状态；首次连接和断线重连也会校准。该机制不在独立 Web 服务与桌面应用之间同步本地数据。

Browsers and devices connected to the same Web server synchronize project todos and asynchronous questions through change notifications. Hidden pages mark related caches stale and fetch current state when visible again. Initial connections and reconnections also refresh state. This does not synchronize local data between independent Web servers and desktop apps.

Web 事件批次限制数量与 UTF-8 字节数，并对慢客户端施加发送缓冲限制。不可发送的超大事件会触发客户端读取快照恢复状态。搜索连接关闭后取消后续扫描与在途 RPC；历史附件在有界后台工作线程中落盘，每个任务的通知保持顺序。

Web event batches are bounded by both count and UTF-8 size, with send-buffer limits for slow clients. An oversized event triggers snapshot recovery on the client. Closing a search connection cancels subsequent scans and pending RPC reads. History attachments are persisted by a bounded worker pool while preserving notification order within each task.

## 开发态 Replay 与浏览器基准

在仓库根目录构建并启动 Web Replay。终端会输出本机访问地址，服务使用独立的临时数据目录。

```sh
pnpm build
node tools/replay-dev.mjs web
```

持续修改 Web UI 时，可以同时运行 `pnpm dev` 并打开 `http://127.0.0.1:5173/p/replay`。Vite 将 API 请求转发到 Replay 服务的默认端口 3210。桌面使用 `node tools/replay-dev.mjs desktop`，在界面里添加启动器显示的项目目录。

新建任务，选择 `replay-dev / showcase`，输入任意文本并发送。点击「允许一次」继续回放。剧本使用 ACP v1 发送思考、计划、审批、六份文件差异和 120 行流式代码。展开执行过程并打开「预览示例命令」可检查 640 行日志。命令为模拟数据，整个回合在本机运行，无需凭据或付费模型。两个开发启动入口退出时会清理各自的临时目录。

Replay 在命令运行期间分批输出日志。展开命令详情时，界面补读该工具已收到的日志，并按游标等待后续增量。关闭详情会取消前端读取。Web 随请求断开取消服务端等待，桌面沿用原生取消命令释放宿主等待。原始日志走独立接口，项目事件只携带工具状态和日志标识。回合落盘后，历史详情复用任务附件读取。

### 同机比较两个构建

在两个工作区分别执行 `pnpm build`。两侧使用同一版本的 Replay 剧本和基准启动器。从当前工作区运行以下命令，默认每次测量三组。

```sh
pnpm exec playwright install chromium
node tests/performance/replay-ab.mjs noise /path/to/A .artifacts/replay-aa.json
node tests/performance/replay-ab.mjs ab /path/to/A /path/to/B .artifacts/replay-aa.json .artifacts/replay-ab.json
```

每组按 A-B-B-A 顺序运行，单次测量新建 Chromium 上下文和服务端数据。A/A 将四次都指向基线构建。脚本对同组相邻的两对 B−A 差值取平均，取 A/A 各组绝对值最大者作为每个指标的噪声门槛。仅当每组的 Commit 或 Render 次数增长均超过各自门槛时，A/B 返回非零。更换机器、浏览器或基线构建后重新校准。

报告保存每次样本、各组差值和门槛。测量覆盖发送到出现审批、批准到流式回复完成、打开历史详情到完整日志可见。每个样本另用一轮回放验证实时输出只在详情展开时请求，收起后停止读取，项目事件流无日志正文。Render 计数来自 React 19 已提交的组件工作，跳过复用的子树。带探针耗时用于同条件诊断。

### ACP 适配器的实时日志契约

工具开始时在 `kind: "execute"` 的 `tool_call` 上设置 `_meta["codexly.dev/commandOutput"] = true`。日志使用同一会话、同一工具 ID 的 `tool_call_update`，只携带 `_meta["codexly.dev/commandOutputDelta"]` 字符串。完成或失败状态在独立更新中发送。实时窗口超过 128 KiB 时折叠中段，原文随任务保存。收到 `reset: true` 时用返回的首尾预览替换旧窗口，下一次读取仍使用返回的 UTF-16 原文游标。沿用标准工具输出字段的适配器仍可通过原详情入口展示其结果。
