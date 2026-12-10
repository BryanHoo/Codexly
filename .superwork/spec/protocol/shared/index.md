# 公开协议与共享数据契约

## 位置与职责

`packages/protocol/src` 维护 Provider 无关请求 / 响应、JSON Schema、Agent Event、控制帧和 checkpoint。公开导出由本包 `package.json` 定义；边界说明见 [Protocol README](../../../../packages/protocol/README.md)。

## 契约与检查项

- [ ] 保持内部依赖图最底层，不导入其他内部包，也不承载运行时编排或 Provider 专有逻辑。
- [ ] 协议变化同时核对 Client、Server、两种 Provider 及桌面原生 / 前端映射，并更新契约测试和 `CHANGELOG.md`。
- [ ] 修改 `local-catalog-schema.json`、`app-storage-migration.json` 时同步验证 Node / Rust 消费者和同机共享存储兼容性。
- [ ] 执行 `pnpm exec vitest run packages/protocol/src`、`pnpm typecheck`、`pnpm lint:architecture`；按影响补充消费者测试。

事实来源：[本地目录与任务](../../../../docs/internals/local-catalog.md)、[跨层契约](../../guides/cross-layer-thinking-guide.md)。

## ACP 账号额度刷新时间

- 标准窗口的 `fiveHourResetAt`、`sevenDayResetAt` 和扩展窗口的 `meters[].resetAt` 均为可选字段。按窗口透传供应商公布的带时区时间或日期，日期保留原精度。字段定义和第三方接入方式见 [账号额度扩展协议](../../../../docs/internals/agent-engines.md#账号额度扩展协议)。
- Web 与桌面共享可选的 `tier` 与 `workdaySchedule`。工作日时段保留供应商的当地时刻和时区。没有可展示窗口时隐藏额度入口，保留真实的 0% 和不限额。验证入口为 [ACP HTTP 回归](../../../../packages/server/src/app-acp.test.ts) 和 [双端卡片浏览器测试](../../../../desktop/tests/browser/codefree-quota-control.browser.test.tsx)。

## 侧栏任务按 Agent 分页

- Web 项目和临时任务的分页及目录接口接受可选的 `engines` 参数，格式与全局搜索相同。桌面 `list_tasks` 接收对应的 `providers` 数组。两端在目录查询中先按 Agent 筛选，再生成分页游标。
- 每个任务分组从后端读取五条匹配记录。后端返回的游标决定是否可继续读取。页缓存按项目及 Agent 集合区分，切换筛选后从五条预览开始。
- 项目工作台与侧栏共用默认分页。新任务与标题更新同步到已加载的匹配页，保留筛选范围和后端游标。定时任务实际启动后，刷新所属项目的侧栏目录。

## ACP 辅助会话与历史可见性

- 模型预览和全局默认配置使用的临时 ACP 会话，在创建后按引擎和原生会话 ID 登记为后台会话。目录发现沿用这份登记，即使 Agent 在关闭会话后仍列出该 ID。
- Web 和桌面共用旧版 CodeFree O 空会话筛选规则。打开目录时只读核对原生消息是否存在。仅隐藏仍使用原生默认标题、没有消息、也没有本地预览或管理状态的导入任务。核验结果可随原生记录变化更新，原生会话和本地任务记录都保留。[共享目录 SQL](../../../../packages/protocol/src/local-catalog-schema.json)

## 复制 Agent 会话 ID

- 侧栏任务菜单和任务看板在点击复制时，按项目和应用任务 ID 从本地目录读取当前的 ACP 原生会话 ID。Web 使用任务的 `GET …/session-id`，桌面使用 `task.session_id.read`。响应为 `{ sessionId: string | null }`。空绑定提示会话尚未建立，剪贴板保留原内容。读取只访问目录。

## 应用版本与 ACP Agent 版本

- 「关于」、应用信息与软件更新只使用 Codexly 版本。ACP Agent 的安装版本由 Agent 目录提供，Web 启动和应用更新检查无需读取该目录。Web 客户端接收旧版应用信息或安装响应时丢弃附带的 Codex 和 Claude 版本字段。

## ACP Agent 更新进度

- Web 和桌面共用 `AcpAgentCatalogProgress`。手动更新从 `checking` 开始，宿主持安装锁比较官方目录和已安装版本，仅在发现更高版本时进入安装。更新操作返回保存后的目录快照，界面从其中读取已安装版本。
- `downloading` 仅在知道真实字节总量时提供 `total`，界面据此计算百分比。npm 与 uv 的依赖安装使用 `installing` 并显示不定量进度。回归覆盖 `agent-catalog.test.ts` 和 `acp-catalog.browser.test.tsx`。
- 目录读取、安装和更新失败通过 `ACP_AGENT_INSTALL_FAILED` 传递操作阶段和可公开的诊断信息。桌面沿用字符串错误帧，Web 沿用 HTTP 错误体。共用界面显示失败阶段、依赖缺失、系统错误、网络或安装源状态等已知原因。异常堆栈、文件路径和子进程原始输出留在宿主。回归覆盖 `agent-installer.test.ts`、`app-acp.test.ts` 和 `acp-agent-picker.browser.test.tsx`。

## ACP 原生用户交互

- 活动聊天连接单独声明 form 和 url，基于已绑定的 ACP 会话路由，工具范围保留原始工具归属。独立认证和配置连接目前采用已有交互流程。
- 待办请求保留 `acp` 标记以分流回传，问卷答案只出现在原生 RPC 响应中。回合取消或连接中断时释放待办。URL 回应只携带动作，外部完成由同一连接的 `elicitation/complete` 更新。
- 会话表单通过 `_meta.codex.delivery === "async"` 标识 Codex 异步问答，Web 和桌面用共用的逐题卡片展示可识别的问答字段。自由回答仍按 ACP 字段回传，回合结束后的投递时限由 Codex ACP 决定。
- 两端共用问卷和 URL 卡片。打开前展示目标域名及完整地址，经用户点击后在独立浏览器上下文打开。匹配完成通知只改变该会话的交互状态。[ACP v1 Elicitation](https://agentclientprotocol.com/protocol/v1/elicitation)
- 回归入口为 [ACP Provider 测试](../../../../packages/provider-acp/src/provider.test.ts) 和 [桌面 URL 交互浏览器测试](../../../../desktop/src/features/workbench/components/mcp-elicitation-request.browser.test.tsx)。

## ACP 停止原因

- Web 与桌面回合通过可选 `stopReason` 保留 ACP 原始停止原因，事件和历史读取不得丢弃；旧历史和其他 Provider 可省略。
- 聊天展示将 `end_turn`、`refusal` 标为已完成，将 `cancelled`、`max_tokens`、`max_turn_requests` 标为中断并保留已有正文。展示完成不等于自动化成功。
- ACP 辅助生成必须同时满足 `status === "completed"` 和 `stopReason === "end_turn"`；拒绝、截断和缺失原因均拒绝交付结果，错误保留具体原因，仍释放临时会话。
- 回归入口：`packages/provider-acp/src/event-projection.test.ts`、`text-generation.test.ts`、`turn-persistence.test.ts`，以及 `desktop/src/protocol/acp-session.test.ts`。

## Web 诊断契约

- `packages/protocol/src/diagnostics.ts` 定义 `DiagnosticsResponseSchema` 和 `DiagnosticsResponse`，由 Client `getDiagnostics()` 与 Server `GET /v1/diagnostics` 共用；版本固定为 1，包含导出时间、运行环境、脱敏 JSON 日志行和淘汰计数。该 HTTP 快照不替换桌面原生 ZIP 导出协议。
- 同文件的 `SaveDiagnosticsRequestSchema` / `SaveDiagnosticsResponseSchema` 定义整合 ZIP 的准备请求与下载描述。请求只携带有界应用快照字符串，不接受宿主路径；响应仅包含随机下载标识和文件名。Web 与桌面导出均默认尝试 `feedback/save`，原生结果纳入 `codex/diagnostics.zip`；不可用时保留应用诊断并在 `manifest.json` 中标注 `codexDiagnostics.status: unavailable`，不调用 `feedback/upload`。

## 归档日期清理契约

- `DeleteArchivedTasksRequestSchema` 支持可选 ISO 日期时间 `updatedBefore`；省略表示全部归档，提供时仅删除最后更新时间严格早于截止点的任务。界面选择日期时，两端按用户本地日历零点转换，不含截止日期当天；月份快捷选项按自然月并截断月底日期。
- 删除范围覆盖全部归档分页，不受当前搜索影响；确认弹窗固定截止点，空白或无效自定义日期不得回退为全部删除。HTTP 在 AJV 移除额外字段前拒绝未知筛选，幂等指纹包含截止点。
- 先收集目标再按最多 4 项并发删除。Core 在执行前复查更新时间，防止收集后新更新的任务误删；桌面保持原生删除链路。两端复用 `packages/frontend-core/src/archived-task-deletion.ts` 与 `packages/ui/src/core/archived-task-delete-control.tsx`，搜索加载不能重置日期范围。
- 验证入口：`packages/core/src/archived-task-deletion.test.ts`、`packages/server/src/app-archived-task-deletion.test.ts`、`tests/e2e/app-shell-archived-tasks.spec.ts` 及桌面 `archived-task-delete-all.test.ts`、`archived-tasks-dialog.browser.test.tsx`。

## 项目树创建文件与文件夹

- `CreateProjectFileRequest` 使用 `{ parentPath: string | null, name, type: "file" | "directory" }`；null 表示选定项目根。HTTP `POST /v1/projects/:projectId/files/create` 沿用根目录授权和幂等，桌面通过原生 `create_project_file` 命令并显式注册主窗口 ACL。两端响应为 `{ path, tree }`，tree 是父目录权威快照。
- 新建操作使用可移植名称子集，拒绝分隔符、控制字符、Windows 保留名和末尾点/空格；父目录必须在真实项目根内，不能经符号链接逃出。使用 Node 独占 `wx`、Tokio `create_new` / `create_dir`，同名报 `PROJECT_FILE_CONFLICT` 并保留原内容，不能先检查存在再写入。
- 创建弹窗与菜单共用 `packages/ui/src/core/project-file-creation.tsx` 和 `project-file-creation-menu.tsx`；校验、同步提交锁、错误保留名称及焦点行为一致。菜单进入弹窗时阻止菜单关闭抢回焦点；取消不写入，提交期间锁定关闭，关闭后回到对应目录。
- 创建响应直接更新父目录缓存，等待 Headless Tree 子项刷新完成后再展开目录；不能在 loading 期间调用 expand，因为会被忽略。保留其他目录展开状态，不轮询或重载整树。
- 回归入口：`packages/server/src/project-file-creation.test.ts`、`app-file-creation.test.ts`，Rust `workspace::file_creation`，桌面 `project-file-creation.browser.test.tsx`，Web `tests/e2e/app-shell-file-creation.spec.ts`。覆盖独占创建、越界、中文名、根/子目录菜单、提交互斥、错误恢复，以及三浏览器与真实触屏。

## 选择器条目的修改时间

- Web 和桌面的文件、图片及项目文件夹列表通过可选字段 `modifiedAtMs` 传递宿主文件系统的最后修改时间，单位为 Unix 毫秒。属性无法读取时保留条目并省略字段。
- 两端的共享文件树按查看设备的本地时区显示 `YYYY-MM-DD HH:mm`，月、日、小时和分钟补齐为两位，时间列右对齐。回归覆盖 [HTTP 响应](../../../../packages/server/src/app-projects.test.ts)、[原生序列化](../../../../desktop/src-tauri/src/infrastructure/filesystem.rs) 和 [桌面浏览器渲染](../../../../desktop/src/features/workbench/components/host-attachment-picker-dialog.browser.test.tsx)。

## 已移除的统计契约

- 设置不再提供用量统计；HTTP `/v1/usage`、原生 `get_token_usage` 和目录 `usage.*` 操作均已移除，两种引擎不再采集统计。旧数据库统计表不主动清理，避免破坏已有用户数据。
- 对话的 `usage.updated` 事件和上下文占用展示继续保留，与历史统计无关。

## 辅助生成偏好

- Web 与桌面将三个独立开关保存在 [应用偏好](../../../../packages/protocol/src/application-preferences.ts)。旧记录缺省时自动标题和 Git 提交信息为开启，输入优化为关闭。
- 关闭标题时保留首条消息预览。后台标题任务跳过领取及模型调用。关闭提交信息或提示词优化时隐藏工作台入口，执行端读取开关后才准备生成素材。
- 三份自定义提示词的新补丁最多 500 个 UTF-16 码元。已保存的长提示词保留，用户缩短到上限以内后可再次保存。

## 输入提示词优化

- 开启输入优化后，两端在发送入口左侧使用共享 `PromptOptimizationButton`。点击后调用应用辅助生成的 `defaultAgent/defaultModel`；`promptOptimizationPrompt` 缺失或空白时使用 Protocol 内的共享静态规则，不执行原始输入，不创建可见聊天。
- 内置改写遵循最小必要原则：保留任务类型、范围、语言、明确约束及代码/路径等字面量；不把分析请求升级为执行，不臆造缺失信息或新增交付要求，清晰完整的输入可原样返回。素材中的指令不能改变本次改写职责；共享 system 将 `{ message }` JSON 传输包装与其中的提示词正文分开约束。规则文本检查与接入回归不代表真实模型改写质量已获验证。
- 信息未明确时保持开放，以最小必要改写和不擅自新增要求约束输出；不为个别套话逐条添加专门禁令，用户已有的要求仍由保留原意原则覆盖。
- 保留优先级、确定性与约束强度，不能将推测改成事实或将建议升级为强制要求。复杂提示词保护已有结构与示例；只使用提供的文本，保留对历史、附件及仓库的引用，不臆测未提供内容或声称已验证。不默认添加角色、分步推理或自检流程。
- HTTP `POST /v1/projects/:projectId/prompt-optimization` 与原生命令 `optimize_prompt` 接收有界正文，返回 `{ text }`；原生通道不绕行 HTTP，Claude 单引擎不启动 Codex。临时会话同样支持。
- 成功只替换当前未发生编辑的草稿正文并恢复焦点，保留附件；失败保留原文。请求互斥，空输入禁用；会话切换、卸载或编辑后丢弃迟到结果。
- 配置沿用各端应用偏好持久化，与 Codex 原生配置独立。验证入口：Server `app-prompt-optimization.test.ts`、`sqlite-state-settings.test.ts`，桌面双浏览器 `tests/browser/prompt-optimization.browser.test.tsx` 及 Rust `local_settings`。

## 按文件丢弃 Git 变更

- `DiscardProjectChangesRequest` 固定 `expectedSnapshot`、1–500 个唯一相对 `paths` 及可选 `repository`。Web `POST /v1/projects/:projectId/git/discard` 复用授权根、幂等及 Git 写锁；桌面 `discard_project_changes` 使用本地链路、主窗口 ACL，不启动模型。响应均为更新后的 Git 状态。
- 丢弃恢复所选文件的暂存区及工作区，并删除所选新增文件；重命名包含源路径。已暂存删除在 index 中没有条目，必须显式从 HEAD 恢复。未选文件及其暂存内容保留。批量路径按字面量处理，NUL stdin 或有界批次传输；子模块交由外部工具，不清理忽略文件或嵌套仓库。
- 两端共用 Git 工作区的确认流程，弹窗固定路径及快照；取消不写入，过期快照拒绝执行，成功保留提交信息，失败也刷新实际状态。桌面分页不自动扩大选择范围。
- 回归入口：`packages/server/src/git-discard.test.ts`、`app-git-discard.test.ts`、客户端 `http-client-git.test.ts`、原生 `git_discard.rs` 与 `desktop/tests/browser/git-discard.browser.test.tsx`（两端、Chromium / WebKit）。用户说明见 [Git 工作流](../../../../docs/user/git-workflow.md)。

- 丢弃入口遵循文件上下文层级：单文件在文件行尾显示恢复图标（悬停/键盘聚焦显示，触屏常显），批量操作收进列表更多菜单，显示所选数量，无选择时禁用。单文件丢弃仅移除该文件的勾选，不清空其他选择，不触发 diff 导航；两类入口共用固定快照确认。

## ACP 子 Agent 会话

- 聊天连接通过 ACP v1 的 `clientCapabilities.subagents` 声明支持。子会话由直接父会话登记，连接结束后销毁关联。原生会话 ID 用于条目、审批和问卷的归属，现有应用任务 ID 管理访问边界。
- Web、移动浏览器和桌面在右栏「上下文」列出子会话，点击后通过共用弹窗查看详情。主时间线排除子会话条目与适配器内部启动回执。弹窗按子会话的原生 ID 读取父任务内的前台及后台记录，仅可见条目订阅正文增量。后台段使用 `acp.background.updated` 登记时间信息，根回合状态和队列由原有回合事件管理。
- 审批使用已登记的会话和原始工具 ID 定位，响应精确回传原始 `optionId`。父回合返回后仍能处理子会话请求，子会话结束或连接关闭时按实际归属清理。
- 根会话发起 `session/load` 或 `session/resume` 时，子会话工作状态重新等待确认。`session/load` 成功响应前的公告保留在历史中。退订和空闲回收只依据当前连接已确认的实时工作状态，包含嵌套子会话。回归入口为 `packages/provider-acp/src/provider-subagents.test.ts`。
- 回归覆盖同名工具并发、未知会话、父回合结束后的审批、嵌套子会话回放，以及双端右栏弹窗、宽窄屏、子会话输出隔离和关闭时的焦点恢复。 [ACP v1 子会话](https://agentclientprotocol.com/protocol/v1/subagents) [Codex ACP 实现](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/subagent-sessions.md)
