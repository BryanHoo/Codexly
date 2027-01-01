# 状态流转索引

按「谁有权推进状态」查找入口。同一对象可以同时处于多个流程中。例如排队消息已被宿主接受、用户消息尚未显示、回合仍在运行，这三个事实可以同时成立。修改其中一个流程时，先确认另外两个流程的信号来源。

这里把会影响下一步操作、可见结果或资源释放的隐式状态机按生命周期归组。表内有些状态是协议枚举，有些只存在于集合成员、请求句柄、版本比较或计时器里。查错时先找对象身份，再找能结束等待的事件。

- **消息没出现**时，按项目和提交键查[发送与恢复](#发送与恢复)，再按回合和用户消息身份核对。不要用重连成功或第一段助手输出确认投递。
- **智能体等待回应**时，按项目和任务查[任务活动](#任务活动)，再按请求 ID 或问题组核对。任务可同时运行和等待，查看不能代替作答或授权。
- **切页后状态回退**时，依次检查连接代次、会话内序号、实际采用的快照、未提交缓冲和可见性。终态已读另有版本，见[同步与阅读](#同步可见性与阅读)。
- **取消后仍有工作**时，查[所有权与回收](#所有权与回收)，区分页面退订、请求中止、回合停止、子会话结束和后台退出。

## 发送与恢复

| 要判断的事           | 状态与边界                                                                                                                                                                     | 实现入口                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 用户还能否改这条消息 | 持久化队列有 `queued`、`editing`。编辑项阻止后续消息越过它投递。保存时核对消息版本，冲突后保留输入供用户核对                                                                   | [队列事务](../../crates/service/src/local_catalog/queue.rs)、[宿主投递](../../crates/acp-host/src/task/history/queue/delivery.rs)、[共享编辑状态](../../packages/ui/src/core/composer-queue-state.tsx) |
| 能否重发同一请求     | 提交键和请求指纹约束预留与结果复用。已预留但结果未知时先核对原提交，换键可能重复执行                                                                                           | [提交记录](../../crates/service/src/local_catalog/acp_submissions.rs)、[后台入口](../../crates/web-server/src/submissions.rs)                                                                          |
| 何时清除发送占位     | `awaiting-response` 只存在于客户端。回执可能早于请求返回，也可能在重新订阅前到达。按回合读取快照或实时条目                                                                     | [共享判定](../../packages/frontend-core/src/prompt-delivery.ts)、[身份合并](../../packages/frontend-core/src/message-identity.ts)                                                                      |
| 回合是否结束         | `running` 可进入 `completed`、`failed`、`interrupted`。后台回合、停止原因和任务整体状态分别判断。自动化成功还要检查 `stopReason`                                               | [协议](../../packages/protocol/src/agent-task.ts)、[宿主](../../crates/acp-host/src/task/history/turn.rs)、[结果展示](../../packages/ui/src/core/acp-turn-outcome.tsx)                                 |
| 是否需要用户回应     | 审批和工具输入按请求 ID 结算，已过期或被另一端处理的请求返回 `409 PENDING_REQUEST_EXPIRED`。异步问题组另有 `pending`、`answering`、`answered`、`dismissed`，切换页面后仍需核对 | [交互](../../crates/acp-host/src/task/interaction.rs)、[问题存储](../../crates/service/src/local_catalog/questions.rs)、[问题协议](../../packages/protocol/src/async-question.ts)                      |

### 发送途中相互独立的状态

| 流程               | 隐式状态和转换条件                                                                                                              | 实现入口                                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 草稿归属           | 项目、任务、待办各有作用域。重新编辑与跟进建议只改变草稿。优化请求返回时须核对作用域和编辑版本，同文也可能已经是另一份草稿      | [草稿](../../packages/ui/src/core/composer-drafts.tsx)、[优化](../../packages/ui/src/core/prompt-optimization-button.tsx)                                                                            |
| 首发接管           | 点击后本地占位 → 创建任务 → 路由接管 → 快照与实时条目合并。创建回执能确定任务 ID，接管时保留先到的审批和助手消息                | [提交](../../packages/workbench/src/workbench-composer-submission.ts)、[首屏](../../packages/workbench/src/workbench-task-launch.ts)、[合并](../../packages/client/src/runtime/task-runtime.ts)      |
| 发送互斥与重试     | 同一任务在途时挡住重复提交。失败保留指纹、提交键和附件键，切页后仍可核对。服务端区分可提交、已预留、已完成、结果未知和键冲突    | [提交占用](../../packages/ui/src/core/task-prompt-submission.tsx)、[账本](../../crates/service/src/local_catalog/acp_submissions.rs)                                                                 |
| 队列投递权         | 编辑状态之外还要区分未领取、`starting`、`started`。明确未接收才可释放占用。指定回合的引导不能改投新回合，未知结果仍阻止重复投递 | [领取与回退](../../crates/service/src/local_catalog/queue.rs)、[交付](../../crates/acp-host/src/task/history/queue/delivery.rs)                                                                      |
| 停止               | 准备中按提交键停止，运行中按回合中断。停止请求在途时复用同一次操作，受理回执与回合结束分别到达                                  | [首发停止](../../packages/ui/src/core/acp-prompt-stop.tsx)、[回合中断](../../packages/ui/src/core/composer-interrupt.tsx)                                                                            |
| 问卷与异步回答     | 输入草稿、提交中、已关闭和原请求是否有效分别跟踪。关闭 ACP 表单按请求 ID 记忆，异步答案投递则核对原任务和消息身份               | [关闭记录](../../packages/ui/src/core/acp-question-dismissals.tsx)、[作答](../../packages/ui/src/core/async-question-answer-handler.tsx)、[查询](../../packages/ui/src/core/use-async-questions.tsx) |
| 计划实施与自主执行 | 点击实施后等新执行状态接管。目标暂停或恢复的响应和后台回合通知可交错，按原生回合 ID 归并                                        | [实施按钮](../../packages/ui/src/agent/task-timeline-build-plan-button.tsx)、[自主回合](../../crates/acp-host/src/agents/connection/pool/direct/autonomous.rs)                                       |
| 辅助生成与命名     | 首条预览、自动标题领取、生成回写、手动命名是不同阶段。改名或归档使旧领取失效，提交说明与提示词优化另有各自的草稿归属            | [标题领取](../../crates/service/src/local_catalog/acp_task_titles.rs)、[后台生成](../../crates/acp-host/src/task/title.rs)、[提交草稿](../../packages/frontend-core/src/git-commit-draft.ts)         |
| 技能引用           | 输入变化或提交时按当前可见文本重建引用。切换项目后等待新草稿恢复，避免旧引用混入发送                                            | 共享界面 [技能编辑器](../../packages/ui/src/core/prompt-skill-editor.tsx)                                                                                                                            |
| 审批决定           | 等待队首 → 选择 → 提交 → 结算或重试。同一决策重试复用键，改选决策更换键。外部授权和插件安装另有后续结果                         | [交互入口](../../packages/ui/src/core/pending-request.tsx)                                                                                                                                           |

### 等待引导回执的判定顺序

只对已接受的本次引导判断。回合存在明确终态时立即结束等待，失败和中断仍保留各自的结果。缺少回合信息时继续检查已有条目。

1. 发送前记录已有用户消息的主 ID 和别名。跳过非用户消息，以及任一身份出现在记录里的旧消息。
2. 本次发送 ID 命中主 ID 或任一别名时确认。历史附件可以换 ID。
3. 本次有发送 ID，候选消息只有其他 ACP 引导身份时跳过该候选，继续检查余下消息。
4. 身份不足时兼容旧运行时，匹配去除首尾空白的正文、附件 ID 和技能名。附件和技能可重排，重复次数必须相同。完全相同且没有可区分身份的消息仍可能混淆。
5. 没有匹配时继续等待。助手增量、其他设备的不同输入、网络重连本身都不能确认投递。

回归入口包括[共享判定测试](../../packages/frontend-core/src/prompt-delivery.test.ts)、[Web 队列测试](../../apps/web/src/features/workbench/composer-queue-state.test.ts)、[桌面队列测试](../../desktop/src/features/workbench/composer-queue-state.test.ts)和[真实 HTTP 提交测试](../../tests/e2e/rust-submission.spec.ts)。

## 任务活动

任务的执行、待处理请求、异步问题和未读结果可以独立变化。以 `(projectId, taskId)` 定位任务，[服务端](../../crates/service/src/task_activity.rs)生成活动摘要，[客户端](../../packages/client/src/runtime/task-activity.ts)接收详情快照、实时事件及全局摘要。[活动状态判定](../../packages/frontend-core/src/project-task-status.ts)供侧栏快捷区、看板、宠物和项目连接复用。

| 信号                                                    | 状态转换                                                                                                                                        | 不应触发的操作                                                   |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 详情中的 `pendingRequests` 或 `pending_request.created` | `user_input` 等待回答，`tool_approval` 等审批请求等待确认。两类分别按 ID 记录，任务空闲时也能有请求                                             | 不自动批准，不把请求归到当前焦点任务                             |
| `pending_request.resolved` 或 `expired`                 | 只移除对应 ID。还有审批显示待审批，其次显示待回答，再回到运行中或离开活跃列表                                                                   | 不清除其他请求或助手的异步问题                                   |
| 助手问题、查看任务、继续输出                            | 完整助手问题产生待回答标记。查看只消费提醒，异步回答和关闭由[问题状态](../../crates/service/src/task_activity_async_questions.rs)及全局摘要校准 | 不从普通文本或输出增量推断用户已回答                             |
| 全局活动摘要                                            | `requiresApproval` 优先，`waiting` 且无需审批为待回答。摘要不含具体请求 ID，具体操作仍按详情中的原请求执行                                      | 不用正文序号拒绝在事件流之外更新的答案，不用迟到读取覆盖在途变更 |
| `task.status_updated`                                   | `running` 保留等待事实。活跃任务转 `idle` 时可补齐完成，`failed` 结束等待并标记失败                                                             | 重复空闲不制造新完成，也不覆盖中断或失败                         |
| `turn.completed` 或 `provider.error`                    | 失败和中断保留未完成提醒，主动取消静默结束。仍要重试的错误保持原状态                                                                            | 不从 UI 提醒反推执行成功，不据此释放子会话请求句柄               |
| 终态被查看                                              | 实时事件水位和[后台终态版本](../../crates/service/src/task_activity_terminal_events.rs)共同限定已读身份。新回合可以再次提醒                     | 旧确认不能消费新一轮结果                                         |

单任务有多种信号时只占一个看板位置。侧栏快捷区和看板沿用原有的审批分组字段，计数包含待回答任务。只要分组中存在显示为待回答的任务，汇总就标为「待处理」。项目级另按未读完成、待审批、待回答、运行中汇总。系统通知由[后台分类](../../crates/service/src/task_notification.rs)，界面状态变化不会自行补发通知。

回归入口包括[宿主事件与快照](../../crates/service/src/events.rs)、[活动转换](../../packages/client/src/runtime/task-activity.test.ts)、[摘要竞态](../../apps/web/src/features/conversation/runtime/project-runtime-activity-sync.test.ts)、[跨浏览器看板](../../tests/e2e/app-shell-completed-task-query.spec.ts)和[桌面筛选](../../desktop/src/features/workbench/components/task-board.browser.test.tsx)。

## 其他状态流转

下表按生命周期合并同类实现。括号中的目录以仓库为根，表内使用文件名或子路径，方便按名称搜索。箭头表示典型路径，分支和重入条件以对应源码为准。

- 核心层为 `packages/frontend-core/src`，共享界面为 `packages/ui/src`。
- 共享工作台位于 `packages/workbench/src`，连接和恢复逻辑位于 `packages/client/src`。
- 宿主、适配器、服务和后台入口分别位于 `crates/{acp-host,codefree-o-acp,service,web-server}/src`。桌面原生层位于 `desktop/src-tauri/src`。

### 所有权与回收

| 流程               | 隐式状态和转换条件                                                                                 | 实现入口                                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 共享后台启动       | 启动锁串行化竞争者，运行锁标识持有者。端点发布后还须通过凭证与版本核对                             | [启动端](../../crates/daemon-client/src/lib.rs)、[后台](../../crates/web-server/src/daemon.rs) |
| 网关交接           | Web 入口独立监听，收到有效流量才唤醒后台。请求数据已开始转发后不能直接重放                         | 后台 `gateway.rs`                                                                              |
| 连接与休眠         | 最后连接离开后等待空闲期，复核连接代次、在途工作和持久任务，再撤下端点。新工作或检查失败阻止退出   | 后台 `daemon.rs`、[后台架构](rust-backend-architecture.md)                                     |
| 配对会话           | 连续失败触发限流。到期、注销、淘汰会撤销连接。正常休眠可交还会话，恢复时重新核对有效性             | 后台 `access.rs`、`access/resume.rs`                                                           |
| 可见范围           | 请求和订阅按当前授权判定。范围缩小后隐藏事件只推进序号，不能暴露内容                               | 后台 `visibility.rs`、连接 `event-client.ts`                                                   |
| 写入回执           | 作用域、请求 ID 和指纹决定等待在途结果、复用回执或拒绝冲突。进程内回执与可跨重启核对的提交记录分开 | 后台 `mutations.rs`、服务 `local_catalog/acp_submissions.rs`                                   |
| 传输配额与取消     | 控制、读取和附件分别准入。调用方离开时仅可取消允许中止的操作。旧清理只能移除自己的登记             | 服务 `acp_transport/admission.rs`、桌面原生层 `application/request_cancellation.rs`            |
| 任务视图与宿主会话 | 各连接上报正在查看的任务，断开释放该连接的引用。最后视图离开后还要核对后台执行和写入               | 后台 `access/views.rs`、宿主 `task/views.rs`                                                   |
| 任务存储写权       | 按持有者领取和释放。接管须确认原持有者退出，仅时间流逝不能证明锁已失效                             | 服务 `local_catalog/acp_storage_locks.rs`                                                      |
| 临时工作区         | 建目录 → 绑定任务 → 释放最后引用。创建失败按原归属清理，避免误删已接管的目录                       | 服务 `temporary_workspace.rs`、`acp_task_creation.rs`                                          |
| 命令行入口         | 校验平台二进制后由 Rust 接管。Windows 保留父进程等待子进程退出，控制台中断不重复转发               | [命令行](../../src/cli.ts)                                                                     |

### 连接、智能体与执行

| 流程                 | 状态如何变化                                                                               | 入口                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Web 访问             | 本机或局域网模式 → 核对配对 → 可访问，注销后重新核对                                       | 后台 `access.rs`、Web `access/pairing-gate`                                                                       |
| 首次设置、安装与启用 | 探测已有配置 → 选择 → 逐个准备 → 激活。读取失败不能推断为首次设置                          | 核心层 `engine-setup-workflow`、`engine-activation`，宿主 `agents/install.rs`                                     |
| 供应商连接           | 官方或自定义配置分别经历断开、待处理、已连接或失败。连接方式与状态独立                     | `packages/protocol/src/provider-connection.ts`、共享界面 `core/acp-connection-form`                               |
| 宿主和子进程         | 启动 → 复用连接 → 断开或退出 → 清理或重建。核对连接代次和仍存活的子进程                    | 服务 `acp_process/lifetime.rs`，宿主 `agents/connection/{pool,generation,children}.rs`                            |
| 模型配置预览         | 按引擎缓存预览、刷新或取消。检查配置切换后使用的快照和模型作用域                           | 共享界面 `core/acp-preview-cache`、宿主 `agents/preview.rs`                                                       |
| 草稿和会话配置       | 草稿选定引擎 → 绑定任务 → 刷新配置。视图身份、数据版本及配置版本约束迟到的读取             | 核心层 `acp-draft-binding`、`acp-session-binding`、`acp-session-state`                                            |
| 输入与附件           | 草稿 → 上传中 → 可复用或失败。并发保存和发送共享上传，失败停止分发剩余文件                 | 核心层 `composer-submission`、服务 `workspace/attachments.rs`                                                     |
| 工具、命令和子智能体 | 开始 → 输出增量或等待交互 → 结束。父回合、子任务及后台命令可分别变化                       | 适配器 `interaction.rs`、`output.rs`、`subagent.rs`，核心层 `subagents`、`background-terminal-query`              |
| 目标和执行计划       | 目标有活动、暂停、阻塞、用量或预算受限、完成。计划步骤有独立进度                           | `packages/protocol/src/{agent-goal,agent-runtime}.ts`、宿主 `agents/goal.rs`                                      |
| 历史与任务分支       | 加载、对齐实时身份、续接、分叉或回退分别处理历史边界                                       | 宿主 `task/history/{replay,continuation,fork}.rs`、核心层 `task-snapshot`                                         |
| 定时计划与运行       | 启停和日历游标属于计划。单次运行领取后先占用发送权，再核对启动结果，未知结果可跨进程恢复   | 服务 `acp_plan_scheduler.rs`、`local_catalog/acp_plan_completion.rs`、[幂等与恢复](scheduled-task-idempotency.md) |
| 版本就绪与回收       | 安装暂存 → 发布就绪 → 后台启动时选版。运行中持有使用锁，清理旧版本先独占再移出可用目录     | 宿主 `agents/{release,retention}.rs`                                                                              |
| 主会话与子会话       | 复用前核对会话与能力。父回合结束时子会话仍可能等待审批，按请求所属会话响应和回收           | 宿主 `agents/connection/pool/direct/{family,branches}.rs`、`task/history/turn/background.rs`                      |
| 适配器回合           | 先订阅再发起，区分已接收、忙碌、追加引导和中断。交互请求可独立于提交响应到达               | 适配器 `turn.rs`、`interaction.rs`                                                                                |
| 登录挑战与额度       | 登录挑战可等待、重试或结束。打开额度面板才读取，对相同身份复用请求，切换身份后丢弃迟到结果 | 共享界面 `core/acp-auth-elicitation`、`core/agent-quota-control`                                                  |
| 计划编辑与执行游标   | 编辑预览只采用最新结果。定义修订与运行进度分开比较，手动执行不应推进自动日历游标           | 共享工作台 `use-schedule-preview`、共享界面 `core/acp-plan-workspace`、服务 `local_catalog/acp_plan_state.rs`     |
| 回放存储             | 内联前缀超限后追加到溢出区，保持原有顺序。缓存失效和历史附件回收另行判断                   | 宿主 `task/history/{replay/overflow,cache,attachments/cleanup}.rs`                                                |
| 智能体发现与下载     | 并发发现共享目录探测，刷新时重查。大包下载协商分段或回退，取消后由解包任务释放目录         | 宿主 `agents/{discovery,archive}.rs`                                                                              |
| 外部历史可见性       | 核对原生会话是否已有消息，批量更新索引。源库不可用时沿用上次结果                           | 服务 `local_catalog/previews.rs`                                                                                  |

### 同步、可见性与阅读

| 流程               | 状态如何变化                                                                                                   | 入口                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 事件订阅           | 连接中 → 已连接 → 重连或关闭。各端按项目序号补发，超窗重读快照。桌面另有本地传输确认，用于背压                 | `packages/client/src/event-client.ts`、`desktop/src/platform/tauri/runtime-event-ack.ts`                                                        |
| 快照恢复           | 就绪 → 恢复中 → 就绪或等待重试。销毁后停止发布，订阅恢复和首次读取可能交错                                     | 核心层 `task-runtime-binding`、`task-snapshot-recovery`                                                                                         |
| 任务缓存和增量     | 获取引用 → 活跃 → 空闲保留 → 再获取或驱逐。条目更新、历史翻页和批量通知各有边界                                | 核心层 `task-state`、`task-store-runtime`、`task-event-reducer`、`event-flush-scheduler`                                                        |
| 已读与通知         | 后台生成任务活动与通知。查看时确认当前终态版本，避免迟到的确认覆盖新结果                                       | 服务 `task_notification.rs`、`task_activity_terminal_events.rs`，核心层 `task-activity-sync`，桌面原生层 `application/notification_delivery.rs` |
| 项目和任务管理     | 选择、重排、归档、恢复、删除及目录失联后的重新关联。移除项目与删除任务分开处理                                 | 共享工作台 `views/project-provider`、`use-sidebar-task-actions`，服务 `acp_task_management.rs`                                                  |
| 搜索和侧栏         | 输入改变 → 查询、翻页 → 结果定位或清空。筛选结果与活动状态分别更新                                             | 共享工作台 `use-global-search`、共享界面 `core/sidebar-task-pagination`、[搜索](global-search.md)                                               |
| 工作台与分屏       | 创建或选择窗格 → 拖动、调整、切换焦点 → 关闭并重选。窄屏面板另有显隐状态                                       | 核心层 `split-workspace`、`split-workspace-selection`，共享工作台 `workbench-inspector-activation`                                              |
| 会话阅读           | 自动跟随 ↔ 暂停阅读，跳转、加载历史和内容增高改变锚点                                                          | 共享界面 `agent/conversation-anchor`、`agent/conversation-reading-space`                                                                        |
| 流式渲染           | 追加增量 → 保留未闭合块 → 定稿。代码高亮、图表和差异预览可延迟完成                                             | 核心层 `incremental-markdown-blocks`、共享界面 `agent/markdown-finalization`                                                                    |
| 资源失效与补读     | 事务提交后才发布，落后于保留窗口时重置。隐藏期间标记失效，读取中的新变化合并成后续补读                         | 服务 `local_catalog/changes.rs`、连接 `runtime/workbench-query-sync.ts`                                                                         |
| 重连与恢复         | 连接建立、协议就绪、数据恢复分三步。区分无法重试、短暂断线与必须重读，资源变化流有独立恢复规则                 | 连接 `event-client.ts`、`resource-change-events.ts`                                                                                             |
| 订阅目标           | 目标暂停时暂存事件，溢出后重新读快照。同 ID 再次订阅时旧请求不得结束新等待。项目无目标且无活跃任务才可空闲回收 | 连接 `runtime/project-runtime-{events,recovery,manager}.ts`、核心层 `task-snapshot-recovery`                                                    |
| 选中、观察与已读   | 选中的任务、挂载的观察者和实际可见性独立。释放最后观察者或切到后台会改变可确认的任务                           | 核心层 `task-view-state`、连接 `runtime/project-runtime-manager.ts`                                                                             |
| 通知投递           | 收到通知后核对当前查看状态，处理替换、点击定位及关闭释放。平台通知与任务未读分别结算                           | Web `notifications/browser-task-notifier`、桌面原生层 `application/notification_delivery.rs`                                                    |
| 回合计时与输出速率 | 开始处理、等待、恢复和结束有各自的时间边界。页面共享刷新时钟，速率依赖输出采样                                 | 核心层 `turn-processing-time`、`turn-output-rate`、共享界面 `agent/turn-processing-clock`                                                       |
| 后台命令输出       | 发现命令后切换轮询节奏。可见输出按游标串行读取，窗口滚动时重置，卸载停止读取                                   | 核心层 `background-terminal-polling`、共享界面 `agent/live-command-output`                                                                      |
| 中断与定稿         | 区分未完整回复、失败、中断和后续新回合。异步排版须检查内容代次，旧结果不能覆盖新文本                           | 核心层 `interrupted-replies`、`turn-process`、共享界面 `agent/markdown-finalization`                                                            |
| 历史定位           | 目标在窗口外时先翻页、等待挂载再定位。翻页要保留阅读锚点和焦点                                                 | 共享界面 `agent/conversation-window`、共享工作台 `views/history-navigation`                                                                     |
| 会话导出           | 按任务互斥，逐页去重直到完整。无效游标、循环、超限或取消时停止，不交付残缺结果                                 | 核心层 `conversation-export`、共享工作台 `export-task-conversation`                                                                             |
| 通知权限           | 开关、浏览器许可、授权请求是否在途各自独立。并发动作复用申请，关闭通知释放已投递的句柄                         | [Web 通知](../../apps/web/src/features/notifications/browser-task-notifier.ts)                                                                  |
| 快捷键与原生跳转   | 全局快捷键命中后阻止重复处理。通知、宠物和状态栏跳转先尝试现有分屏，再交给路由                                 | 共享工作台 `views/workbench-shortcuts`、桌面 `app/main-window-navigation`                                                                       |
| 文件预览           | 悬停或聚焦后加载预览，触屏释放可直接打开。独立窗口先校验内部路由，图片随容器变化重新适配                       | 共享界面 `core/{message-file-preview,image-preview-content}`、桌面原生层 `application/project_file_window_commands.rs`                          |

#### 项目事件回放的验证边界

同会话下，从 Store 或待提交快照实际采用的检查点继续回放。只在保留序号严格递增时用序号差限制扫描范围，授权过滤可留下空洞。重复或乱序时逐项过滤，缺少历史时重读快照。

`z3 docs/internals/project-event-history.smt2` 的五项[反例查询](project-event-history.smt2)应全部返回 `unsat`。模型验证整数序号上界、跳过前缀的安全性、环形数组追加和淘汰时的槽位、同会话检查点选择。模型假定非负整数序号，未建模 JavaScript 运行时和网络时序。[窗口与参考列表对照](../../packages/frontend-core/src/hot-paths.test.ts)和[暂停与迟到快照测试](../../apps/web/src/features/conversation/runtime/project-runtime-properties.test.ts)直接运行实现。

### 写入、工作区与平台

| 流程               | 状态如何变化                                                                                     | 入口                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 数据迁移           | 旧数据 → 临时库 → 原子发布。两端同时启动时不能覆盖先发布的数据库                                 | 服务 `app_data_migration.rs`、`app_data_remap.rs`                                                                                       |
| 计划资源           | 暂存、随定义提交、为运行复制、回收。清理任务副本时保留普通队列和历史附件                         | 服务 `acp_plan_resources.rs`、`local_catalog/acp_plan_commit.rs`                                                                        |
| 设置、提示词和背景 | 更改 → 等待或正在保存 → 已保存或错误。连续修改、外部同步和预览草稿分别处理                       | 核心层 `settings-autosave`、`saved-prompts-sync`，共享工作台 `use-workbench-background-draft`                                           |
| 文件与文档         | 打开 → 编辑 → 保存、冲突、超限或失败。关闭标签前区分已写入内容和保留草稿                         | 共享界面 `core/text-editor-autosave`、[编辑](text-file-editing.md)、[标签页](document-workspace.md)                                     |
| Git 与工作树       | 读取仓库快照 → 选择修改、切分支、提交或推送 → 核对结果并刷新。远端状态变化时重新检查分支与 HEAD  | 核心层 `project-git-status-coordinator`、`project-git-push`、服务 `workspace/git_worktree.rs`                                           |
| 待办与任务看板     | 编辑、提交、切换完成状态及重新载入。看板筛选与任务运行独立                                       | 共享界面 `core/project-todo-store`、共享工作台 `task-board-state`，后台 `todos.rs`                                                      |
| 桌面终端           | 运行、关闭中、退出或失败。输入排队、输出背压和子进程回收各有状态                                 | 桌面 `terminal/terminal-runtime`、桌面原生层 `infrastructure/terminal/{flow_control,child_exit,process_cleanup}.rs`                     |
| 更新               | 检查 → 最新、可更新或失败 → 下载、安装、重启或恢复。桌面外部安装包与内置安装路径不同             | 后台 `updates.rs`、桌面原生层 `application/app_update_runtime.rs`                                                                       |
| 应用与窗口         | 前后台切换影响刷新。桌面关闭、托盘驻留和退出分别处理；宠物窗口按任务活动切换动画                 | 核心层 `application-visibility`、桌面原生层 `application/{app_close,app_lifecycle}.rs`、共享工作台 `pet-animation-controller`           |
| 选择文件与附件引用 | 切换授权根时核对已选项目。上传暂存、任务引用、释放和回收按引用关系处理                           | 共享界面 `core/host-attachment-picker-dialog`、服务 `local_catalog/web_attachments.rs`                                                  |
| 文件索引           | 尚未构建、可用、失效或超限。索引不足时退回搜索，避免把截断集合当成完整结果                       | 服务 `workspace/file_search_index.rs`                                                                                                   |
| 批量关闭文档       | 预览、固定、脏编辑器各自影响可关闭性。批量操作先通过全部保存检查，失败保留标签                   | 共享界面 `core/use-document-workspace`、`core/document-editor-registry`                                                                 |
| 面板与弹窗         | 请求显示、加载内容、挂载、关闭动画、卸载分别发生。重新打开须取消旧的卸载                         | 共享界面 `core/workbench-inspector-motion`、`core/use-modal-lazy-load`                                                                  |
| 提交草稿与写操作   | 首读选择和用户改选分别处理。写入按仓库互斥，成功或部分成功后刷新。仅本地检查不能清掉远端推送失败 | 核心层 `git-commit-draft`、共享工作台 `views/commit-changes-controller`、服务 `workspace/git_write.rs`                                  |
| 桌面设置落盘       | 内存镜像先更新，写入合并、重试并在退出时冲刷。首次导入保护已有值                                 | 桌面 `platform/tauri/app-storage`、服务 `app_storage.rs`                                                                                |
| 启动注册           | 持久设置与系统实际注册分别检查，更新失败尝试恢复旧状态                                           | 后台 `autostart/mod.rs`                                                                                                                 |
| 退出与异常         | 多个关闭入口共享一次确认与保存。异常退出另有应急记录路径，不能依赖正常保存完成                   | 桌面原生层 `application/app_close.rs`、`infrastructure/diagnostics/emergency.rs`                                                        |
| 终端创建竞态       | 创建请求发出后可先关闭标签。迟到的创建结果必须显式关闭，避免遗留子进程                           | 桌面 `features/terminal/terminal-runtime`                                                                                               |
| 背景处理与动画     | 切换草稿取消旧的壁纸处理。宠物画布根据可见性暂停或恢复动画                                       | 共享工作台 `workbench-wallpaper-processing`、`views/workbench-pet-canvas`                                                               |
| 归档清理           | 清理范围独立于搜索和分页。按本地日期确认截止点，日期无效时禁止删除。变更完成后丢弃旧游标         | 共享界面 `core/archived-task-delete-control`、共享工作台 `views/archived-tasks-dialog`                                                  |
| 旧草稿与待办迁移   | 旧正文和附件保留，确认完整写入后才记录迁移标志。删除迁入的待办不能让旧草稿再次出现               | 共享工作台 `project-todo-import`、服务 `local_catalog/legacy_drafts.rs`                                                                 |
| 全局包更新         | 独立进程持锁准备备份，重新核对安装身份后替换。父进程退出不能中断替换或回滚                       | 后台 `package_update.rs`                                                                                                                |
| 托盘与全屏窗口     | 托盘切换串行更新原生显示与偏好，保存失败恢复原状。macOS 隐藏全屏窗口须等待退出动画完成           | 桌面原生层 `application/tray_visibility_commands.rs`、[全屏回调](../../desktop/src-tauri/native/macos-panel-activation/src/minimize.rs) |
| 诊断导出           | Web 下载绑定会话与短期标识，桌面先写临时文件，完整关闭压缩包后再替换目标                         | Web `diagnostics.ts`、桌面原生层 `infrastructure/diagnostics/export.rs`                                                                 |

## 覆盖范围

范围包括 Web 与移动端、桌面前端和原生层、共享包、Rust 服务、宿主与适配器。按对象身份、允许的动作、终止条件和资源释放边界归组，检查状态字段、布尔组合、订阅、定时器、取消、锁和进程信号。显式枚举和由闭包、集合、修订号推导的状态一起列出。只读投影用于追踪显示来源。未逐个列出普通弹窗、悬停、焦点和第三方控件内部状态，也未穷举各流程的并发组合。
