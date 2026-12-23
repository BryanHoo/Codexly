# 本地目录、存储与任务

Codexly 是项目目录、任务、定时计划与应用偏好的唯一权威数据源。Web 和桌面端均使用同机共享的 SQLite 仓储；各 ACP 智能体负责执行回合与维护自身原生会话上下文。

## 数据目录与共享边界

同机同一系统用户下，Web 与桌面端共用 `~/.codexly`（不再随 `CODEX_HOME` 变更）。

| 平台    | 应用数据目录             |
| ------- | ------------------------ |
| macOS   | `/Users/<用户>/.codexly` |
| Ubuntu  | `/home/<用户>/.codexly`  |
| Windows | `%USERPROFILE%\.codexly` |

Node 使用 [os.homedir()](https://nodejs.org/api/os.html#oshomedir)，桌面端使用 [Tauri homeDir](https://v2.tauri.app/reference/javascript/api/namespacepath/#homedir) 对应的原生接口，避免创建第二份业务数据。平台日志、系统登录自启动配置与可再生缓存仍留在对应操作系统专用目录。远程浏览器访问 Web 主机数据，不在浏览器端建立第二份数据库。

目录布局：

- `~/.codexly/state-v2.sqlite3`：主 SQLite 数据库，保存项目、任务、标题预览、队列、异步问题、项目待办、常用提示词、ACP 定时计划、应用偏好与跨进程存储租约。
- `~/.codexly/engines/acp/`：ACP 运行时目录：
  - `agents/<engine>.json` 与 `agents/runtimes/<engine>/revision-<uuid>/`：各 Agent 原子注册记录与私有托管运行时。
  - `history/`：可淘汰 ACP 历史正文缓存与内嵌正文附件（同机共享 **256 MiB** 容量目标）。
  - `settings/`：各 Agent 的默认会话配置、自定义 API 供应商路由及只读保留的旧配置快照。
  - `session-initialization/`：首轮会话初始化的冻结配置意图。
  - 启动配置缓存与设置快照 JSON（按凭据/配置摘要绑定，单项上限 2 MiB）。

## 核心表与权威归属

| 数据                 | 权威位置                                    | 规则                                                     |
| -------------------- | ------------------------------------------- | -------------------------------------------------------- |
| 项目目录             | `managed_projects`                          | 独立 `project-<UUID>` 对应唯一规范化绝对路径（单文件夹） |
| 任务管理元数据       | `managed_tasks`                             | 名称、项目归属、置顶、归档、更新时间和运行状态归应用管理 |
| 任务首条消息预览     | `managed_task_previews`                     | 首次非空输入行（最多 1024 Unicode 字符），只写一次       |
| 执行绑定             | 任务的 `provider`、`session_id`             | 新任务独立生成 ID，首次执行才绑定 ACP 原生会话           |
| 对话正文与执行上下文 | 对应 ACP 智能体 + `~/.codexly/engines/acp/` | 通过 ACP 按需加载、重放、恢复和分支                      |
| ACP 定时计划         | `acp_scheduled_plans`、`acp_plan_*`         | 计划定义、调度游标、运行记录、完成意图与独立二进制资源   |
| 应用偏好             | `acp_application_preferences`               | 辅助生成模型/提示词、默认打开应用、跟进方式与宠物设置    |
| 迁移完成标记         | `managed_catalog_migration`                 | 与全部旧数据导入记录在同一事务提交                       |

两端共用 `packages/protocol/src/sqlite-migrations.json` 的版本序列、`local-catalog-schema.json` 的表定义与 `app-storage-migration.json` 的导入 SQL。SQLite 开启 [WAL](https://www.sqlite.org/wal.html)、[外键约束](https://www.sqlite.org/foreignkeys.html) 和 5 秒 busy timeout。Web 与桌面均由 Rust 执行迁移和业务读写，业务连接使用 `synchronous=FULL`。切回窗口时仅使项目、任务、归档和置顶列表失效，不在后台轮询读取聊天正文。

## 项目、任务标题与生命周期

- **单文件夹项目**：协议中 `roots` 要求恰好一项。仓储保存磁盘真实路径并保留大小写与平台分隔符；删除应用目录仅移除应用记录，不删除磁盘文件夹。Git worktree 作为任务的执行工作区，不增加项目根目录。
- **项目顺序**。「聊天」固定在侧栏顶部。新添加的项目排在「聊天」下方的第一位，已有项目保留相对顺序。重复添加已有目录会沿用该项目的位置。
- **任务标题优先级**：列表、置顶、详情与搜索按 **`正式名称（手动改名或自动生成） → 持久首条预览 → 新聊天`** 展示。`AcpTaskTitles` 仅在新建空名称任务收到首轮 Agent 接受/响应后后台生成一次标题，并通过 SQLite `acp.title.claim` / `acp.title.finish` 保证手动改名、归档和删除始终优先。
- Web 和桌面端左栏的项目任务、固定任务和时间线按设置中的 Agent 启用列表筛选。已启用 Agent 的任务在退出登录或连接失败期间仍可见，停用后重新启用即可恢复显示。
- **后台辅助会话隔离**：提交信息、自动标题和提示词优化在发送前登记原生后台会话身份，聊天目录与 ACP 历史导入均自动排除后台会话。
- **归档、恢复与永久删除**：归档和恢复直接更新应用目录；永久删除已绑定任务时，先核对 Agent 是否公布 `sessionCapabilities.delete`，调用 `session/delete` 成功或确认会话不存在后，再清理应用历史、附件与任务记录。

Web 与桌面的任务列表、目录和已完成任务查询直接读取 SQLite。Web 的全局活动接口 `GET /v1/tasks/activity` 读取当前服务的活动快照。上述查询都无需创建项目运行时。执行操作达到 ACP 项目运行时容量时会显示通用提醒，Web 客户端同时收到可重试的 `503 ACP_PROJECT_CAPACITY`。

## ACP 定时计划存储

新 ACP 定时计划使用独立表组，按来源（`web` / `desktop`）和计划 ID 隔离：

- **定义与索引**：`acp_scheduled_plans` 保存项目身份、名称、提示词、重复规则与原始 ACP 配置（最多 1,000 项、单项 512 KiB、总计 32 MiB）；`acp_plan_index` 由 SQLite 触发器事务维护，供分页列表和到期查询快速读取而不加载正文。
- **状态、运行与完成意图**：`acp_plan_state` 保存定义修订、下次运行游标与状态修订；`acp_plan_runs` 记录最近 20 次运行（`claimed` / `unknown` / `started` / `failed`）；`acp_plan_completions` 独立保存已确认的启动或失败完成意图，确保清理临时副本与落盘终态可幂等恢复。
- **附件资源**：`acp_plan_resources` 与 `acp_plan_resource_chunks` 以二进制分块（单块最多 256 KiB，校验 SHA-256）独立保存计划附件，不与临时上传混淆。暂存上限 3,000 项 / 128 MiB，绑定上限 20,000 项 / 512 MiB；删除计划时通过外键级联回收资源，已生成的聊天任务保留。
- **双修订原子提交**：新建与编辑通过 `acp.plan.commit` 在同一事务中核对定义修订与状态修订，防止编辑与后台调度领取互相覆盖。TypeScript 契约位于 `packages/protocol/src/acp-scheduled-plan.ts`，修改后须运行 `pnpm exec tsx tools/generate-acp-plan-schema.ts` 同步 Node Worker 使用的 Schema 文件。

调度恢复、立即运行与写接口幂等细节见[定时任务调度与幂等](scheduled-task-idempotency.md)。

## 应用偏好与全局指令

纯应用偏好与各智能体的原始 ACP 配置彻底分离：

- **`acp_application_preferences`**：通过 `GET|PATCH /v1/application-preferences`（Web）和 `application_preferences_request`（桌面）读写，不启动任何智能体，不读取厂商原生配置。保存辅助生成默认智能体/模型、三类生成提示词（Git 提交信息、任务标题、提示词优化）、默认打开应用、跟进方式与宠物设置。写入在 `IMMEDIATE` 事务内按字段合并，单行上限 256 KiB。修改契约后须运行 `pnpm exec tsx tools/generate-application-preferences-schema.ts`。
- **原生全局指令**：由 `GET /v1/application-preferences/instructions/targets` 与 `POST /v1/application-preferences/instructions`（及桌面对应端口）统一管理，带乐观修订校验与回滚，按已启用智能体原子写入对应的原生指令文件（如 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 等）。

## 旧版数据升级与只读兼容

新版 Web 与桌面共用 [Rust 迁移入口](../../crates/service/src/app_data_migration.rs)。第一次启动前请先退出旧版 Web 和桌面进程。若旧实例仍持有宿主锁，新版停止首次迁移，旧实例可继续运行。新版用独立端点，两个版本不能同时托管会话。

新版优先只读打开同目录的 `state.sqlite3`，用 SQLite 快照保留已提交的 WAL 内容，校验后发布到 `state-v2.sqlite3`。只对新库应用迁移。版本升级按版本提交，原生表、回填、可见性视图和变更触发器在启动锁内一起提交。升级失败时先排除故障，再重新启动以继续迁移。旧版可继续使用原库，两个库在首次快照之后的改动各自保留，不自动同步。切换版本前请核对未完成队列和定时计划，防止两个版本先后执行同一任务。数据库以外的历史、附件、Agent 配置仍共用原目录。

从早期非 ACP 版本升级时，首次启动会自动检测并按需导入以下遗留目录，已在目标库中记录完成标记的源目录不会重复导入：

- 遗留 Web 目录（`<CODEX_HOME>/codexly` 或 `~/.codex/codexly`）通过 `VACUUM INTO` 生成一致快照并原子发布；遗留桌面目录（`com.codexly.desktop` 应用数据目录）在共享事务内按规范化路径合并项目与任务，保留原文件便于恢复。
- **旧设置只读采集**：尚未显式配置 ACP 默认值时，`AcpSettingsStore` 只读采集旧版应用设置（单文件上限 512 KiB），在冷启动智能体前完成一次导入，之后以用户显式保存的 ACP 配置为准，不修改原文件。
- **旧空标题任务预览回填**：仅对缺少正式名称与持久预览的旧 Codex 绑定任务，以只读方式查询 `state_5.sqlite`（位于 `CODEX_SQLITE_HOME`、`CODEX_HOME` 或 `~/.codex`）补齐预览，不调用模型，不改变排序或归档状态。

## 验证入口

- 共享迁移测试运行 `cargo test --locked --manifest-path crates/Cargo.toml app_data_migration`。跨进程启动测试运行 `cargo test --locked --manifest-path crates/Cargo.toml --test storage_startup`。运行 `pnpm build:node` 后执行 `pnpm exec vitest run tests/rust-storage.test.ts src/rust-migration.test.ts src/rust-queue-upgrade.test.ts`。

- `pnpm exec vitest run packages/server/src/local-catalog*.test.ts`：目录持久化、迁移合并、任务预览、重启恢复与 HTTP 管理流程。
- `pnpm exec vitest run packages/server/src/acp-plan*.test.ts`：ACP 定时计划定义、资源分块、调度与恢复。
- `cargo test --manifest-path desktop/src-tauri/Cargo.toml --lib local_catalog --locked`：桌面端目录、预览与 ACP 计划存储测试。
