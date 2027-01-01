# 状态流转索引

按「谁有权推进状态」查找入口。同一对象可以同时处于多个流程中。例如排队消息已被宿主接受、用户消息尚未显示、回合仍在运行，这三个事实可以同时成立。修改其中一个流程时，先确认另外两个流程的信号来源。

## 发送与恢复

| 要判断的事           | 状态与边界                                                                                                                                                                     | 实现入口                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 用户还能否改这条消息 | 持久化队列有 `queued`、`editing`。编辑项阻止后续消息越过它投递。保存时核对消息版本，冲突后保留输入供用户核对                                                                   | [队列事务](../../crates/service/src/local_catalog/queue.rs)、[宿主投递](../../crates/acp-host/src/task/history/queue/delivery.rs)、[共享编辑状态](../../packages/ui/src/core/composer-queue-state.tsx) |
| 能否重发同一请求     | 提交键和请求指纹约束预留与结果复用。已预留但结果未知时先核对原提交，换键可能重复执行                                                                                           | [提交记录](../../crates/service/src/local_catalog/acp_submissions.rs)、[后台入口](../../crates/web-server/src/submissions.rs)                                                                          |
| 何时清除发送占位     | `awaiting-response` 只存在于客户端。回执可能早于请求返回，也可能在重新订阅前到达。按回合读取快照或实时条目                                                                     | [共享判定](../../packages/frontend-core/src/prompt-delivery.ts)、[身份合并](../../packages/frontend-core/src/message-identity.ts)                                                                      |
| 回合是否结束         | `running` 可进入 `completed`、`failed`、`interrupted`。后台回合、停止原因和任务整体状态分别判断。自动化成功还要检查 `stopReason`                                               | [协议](../../packages/protocol/src/agent-task.ts)、[宿主](../../crates/acp-host/src/task/history/turn.rs)、[结果展示](../../packages/ui/src/core/acp-turn-outcome.tsx)                                 |
| 是否需要用户回应     | 审批和工具输入按请求 ID 结算，已过期或被另一端处理的请求返回 `409 PENDING_REQUEST_EXPIRED`。异步问题组另有 `pending`、`answering`、`answered`、`dismissed`，切换页面后仍需核对 | [交互](../../crates/acp-host/src/task/interaction.rs)、[问题存储](../../crates/service/src/local_catalog/questions.rs)、[问题协议](../../packages/protocol/src/async-question.ts)                      |

### 等待引导回执的判定顺序

只对已接受的本次引导判断。回合存在明确终态时立即结束等待，失败和中断仍保留各自的结果。缺少回合信息时继续检查已有条目。

1. 发送前记录已有用户消息的主 ID 和别名。跳过非用户消息，以及任一身份出现在记录里的旧消息。
2. 本次发送 ID 命中主 ID 或任一别名时确认。历史附件可以换 ID。
3. 本次有发送 ID，候选消息只有其他 ACP 引导身份时跳过该候选，继续检查余下消息。
4. 身份不足时兼容旧运行时，匹配去除首尾空白的正文、附件 ID 和技能名。附件和技能可重排，重复次数必须相同。完全相同且没有可区分身份的消息仍可能混淆。
5. 没有匹配时继续等待。助手增量、其他设备的不同输入、网络重连本身都不能确认投递。

回归入口包括[共享判定测试](../../packages/frontend-core/src/prompt-delivery.test.ts)、[Web 队列测试](../../apps/web/src/features/workbench/composer-queue-state.test.ts)、[桌面队列测试](../../desktop/src/features/workbench/composer-queue-state.test.ts)和[真实 HTTP 提交测试](../../tests/e2e/rust-submission.spec.ts)。

## 其他状态流转

下表按生命周期合并同类实现。括号中的目录以仓库为根，表内使用文件名或子路径，方便按名称搜索。箭头表示典型路径，分支和重入条件以对应源码为准。

- 核心层为 `packages/frontend-core/src`，共享界面为 `packages/ui/src`。
- 共享工作台位于 `packages/workbench/src`，连接和恢复逻辑位于 `packages/client/src`。
- 宿主、适配器、服务和后台入口分别位于 `crates/{acp-host,codefree-o-acp,service,web-server}/src`。桌面原生层位于 `desktop/src-tauri/src`。

### 连接、智能体与执行

| 流程                 | 状态如何变化                                                                             | 入口                                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Web 访问             | 本机或局域网模式 → 核对配对 → 可访问，注销后重新核对                                     | 后台 `access.rs`、Web `access/pairing-gate`                                                                       |
| 首次设置、安装与启用 | 探测已有配置 → 选择 → 逐个准备 → 激活。读取失败不能推断为首次设置                        | 核心层 `engine-setup-workflow`、`engine-activation`，宿主 `agents/install.rs`                                     |
| 供应商连接           | 官方或自定义配置分别经历断开、待处理、已连接或失败。连接方式与状态独立                   | `packages/protocol/src/provider-connection.ts`、共享界面 `core/acp-connection-form`                               |
| 宿主和子进程         | 启动 → 复用连接 → 断开或退出 → 清理或重建。核对连接代次和仍存活的子进程                  | 服务 `acp_process/lifetime.rs`，宿主 `agents/connection/{pool,generation,children}.rs`                            |
| 模型配置预览         | 按引擎缓存预览、刷新或取消。检查配置切换后使用的快照和模型作用域                         | 共享界面 `core/acp-preview-cache`、宿主 `agents/preview.rs`                                                       |
| 草稿和会话配置       | 草稿选定引擎 → 绑定任务 → 刷新配置。视图身份、数据版本及配置版本约束迟到的读取           | 核心层 `acp-draft-binding`、`acp-session-binding`、`acp-session-state`                                            |
| 输入与附件           | 草稿 → 上传中 → 可复用或失败。并发保存和发送共享上传，失败停止分发剩余文件               | 核心层 `composer-submission`、服务 `workspace/attachments.rs`                                                     |
| 工具、命令和子智能体 | 开始 → 输出增量或等待交互 → 结束。父回合、子任务及后台命令可分别变化                     | 适配器 `interaction.rs`、`output.rs`、`subagent.rs`，核心层 `subagents`、`background-terminal-query`              |
| 目标和执行计划       | 目标有活动、暂停、阻塞、用量或预算受限、完成。计划步骤有独立进度                         | `packages/protocol/src/{agent-goal,agent-runtime}.ts`、宿主 `agents/goal.rs`                                      |
| 历史与任务分支       | 加载、对齐实时身份、续接、分叉或回退分别处理历史边界                                     | 宿主 `task/history/{replay,continuation,fork}.rs`、核心层 `task-snapshot`                                         |
| 定时计划与运行       | 启停和日历游标属于计划。单次运行领取后先占用发送权，再核对启动结果，未知结果可跨进程恢复 | 服务 `acp_plan_scheduler.rs`、`local_catalog/acp_plan_completion.rs`、[幂等与恢复](scheduled-task-idempotency.md) |

### 同步、可见性与阅读

| 流程           | 状态如何变化                                                                                   | 入口                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 事件订阅       | 连接中 → 已连接 → 重连或关闭。各端按项目序号补发，超窗重读快照。桌面另有本地传输确认，用于背压 | `packages/client/src/event-client.ts`、`desktop/src/platform/tauri/runtime-event-ack.ts`                                                        |
| 快照恢复       | 就绪 → 恢复中 → 就绪或等待重试。销毁后停止发布，订阅恢复和首次读取可能交错                     | 核心层 `task-runtime-binding`、`task-snapshot-recovery`                                                                                         |
| 任务缓存和增量 | 获取引用 → 活跃 → 空闲保留 → 再获取或驱逐。条目更新、历史翻页和批量通知各有边界                | 核心层 `task-state`、`task-store-runtime`、`task-event-reducer`、`event-flush-scheduler`                                                        |
| 已读与通知     | 后台生成任务活动与通知。查看时确认当前终态版本，避免迟到的确认覆盖新结果                       | 服务 `task_notification.rs`、`task_activity_terminal_events.rs`，核心层 `task-activity-sync`，桌面原生层 `application/notification_delivery.rs` |
| 项目和任务管理 | 选择、重排、归档、恢复、删除及目录失联后的重新关联。移除项目与删除任务分开处理                 | 共享工作台 `views/project-provider`、`use-sidebar-task-actions`，服务 `acp_task_management.rs`                                                  |
| 搜索和侧栏     | 输入改变 → 查询、翻页 → 结果定位或清空。筛选结果与活动状态分别更新                             | 共享工作台 `use-global-search`、共享界面 `core/sidebar-task-pagination`、[搜索](global-search.md)                                               |
| 工作台与分屏   | 创建或选择窗格 → 拖动、调整、切换焦点 → 关闭并重选。窄屏面板另有显隐状态                       | 核心层 `split-workspace`、`split-workspace-selection`，共享工作台 `workbench-inspector-activation`                                              |
| 会话阅读       | 自动跟随 ↔ 暂停阅读，跳转、加载历史和内容增高改变锚点                                          | 共享界面 `agent/conversation-anchor`、`agent/conversation-reading-space`                                                                        |
| 流式渲染       | 追加增量 → 保留未闭合块 → 定稿。代码高亮、图表和差异预览可延迟完成                             | 核心层 `incremental-markdown-blocks`、共享界面 `agent/markdown-finalization`                                                                    |

#### 项目事件回放的验证边界

同会话下，从 Store 或待提交快照实际采用的检查点继续回放。只在保留序号严格递增时用序号差限制扫描范围，授权过滤可留下空洞。重复或乱序时逐项过滤，缺少历史时重读快照。

`z3 docs/internals/project-event-history.smt2` 的五项[反例查询](project-event-history.smt2)应全部返回 `unsat`。模型验证整数序号上界、跳过前缀的安全性、环形数组追加和淘汰时的槽位、同会话检查点选择。模型假定非负整数序号，未建模 JavaScript 运行时和网络时序。[窗口与参考列表对照](../../packages/frontend-core/src/hot-paths.test.ts)和[暂停与迟到快照测试](../../apps/web/src/features/conversation/runtime/project-runtime-properties.test.ts)直接运行实现。

### 写入、工作区与平台

| 流程               | 状态如何变化                                                                                    | 入口                                                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 数据迁移           | 旧数据 → 临时库 → 原子发布。两端同时启动时不能覆盖先发布的数据库                                | 服务 `app_data_migration.rs`、`app_data_remap.rs`                                                                             |
| 计划资源           | 暂存、随定义提交、为运行复制、回收。清理任务副本时保留普通队列和历史附件                        | 服务 `acp_plan_resources.rs`、`local_catalog/acp_plan_commit.rs`                                                              |
| 设置、提示词和背景 | 更改 → 等待或正在保存 → 已保存或错误。连续修改、外部同步和预览草稿分别处理                      | 核心层 `settings-autosave`、`saved-prompts-sync`，共享工作台 `use-workbench-background-draft`                                 |
| 文件与文档         | 打开 → 编辑 → 保存、冲突、超限或失败。关闭标签前区分已写入内容和保留草稿                        | 共享界面 `core/text-editor-autosave`、[编辑](text-file-editing.md)、[标签页](document-workspace.md)                           |
| Git 与工作树       | 读取仓库快照 → 选择修改、切分支、提交或推送 → 核对结果并刷新。远端状态变化时重新检查分支与 HEAD | 核心层 `project-git-status-coordinator`、`project-git-push`、服务 `workspace/git_worktree.rs`                                 |
| 待办与任务看板     | 编辑、提交、切换完成状态及重新载入。看板筛选与任务运行独立                                      | 共享界面 `core/project-todo-store`、共享工作台 `task-board-state`，后台 `todos.rs`                                            |
| 桌面终端           | 运行、关闭中、退出或失败。输入排队、输出背压和子进程回收各有状态                                | 桌面 `terminal/terminal-runtime`、桌面原生层 `infrastructure/terminal/{flow_control,child_exit,process_cleanup}.rs`           |
| 更新               | 检查 → 最新、可更新或失败 → 下载、安装、重启或恢复。桌面外部安装包与内置安装路径不同            | 后台 `updates.rs`、桌面原生层 `application/app_update_runtime.rs`                                                             |
| 应用与窗口         | 前后台切换影响刷新。桌面关闭、托盘驻留和退出分别处理；宠物窗口按任务活动切换动画                | 核心层 `application-visibility`、桌面原生层 `application/{app_close,app_lifecycle}.rs`、共享工作台 `pet-animation-controller` |

## 覆盖范围

本次静态盘点检查了应用源码中的状态字段、布尔组合、订阅、定时器、取消、锁和进程信号，再按业务边界归组。显式枚举和由闭包、集合、修订号推导的状态一起列出。只读投影用于追踪显示来源。未逐个列出普通弹窗、悬停、焦点和第三方控件内部状态，也未穷举各流程的并发组合。
