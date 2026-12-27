# Rust 后端迁移接口基线

对应[Rust 后端架构](./rust-backend-architecture.md)，冻结于 0.71.2（Git `9a4660e49516`）。接口命中、类型存在和业务验收分别计数。后续变更需解释差异，禁止仅重生成清单就判定通过。

已在 macOS arm64 本地构建当前 Axum 程序，用隔离目录逐条检查下表展开的 260 组方法与路径。OPTIONS 响应的 Allow 均包含预期方法，6 组已停用入口用原方法访问均返回 404。桌面权限、宿主分派和事件联合按源码静态核对。上述结果未覆盖每条路径的完整业务行为。

## Web 和移动浏览器

来源为 [Axum 路由](../../crates/web-server/src/main.rs)、[工作区](../../crates/web-server/src/workspace.rs)、[ACP](../../crates/web-server/src/acp.rs)、[设置](../../crates/web-server/src/settings.rs)和[兼容入口](../../crates/web-server/src/compat.rs)。按显式方法与路径模板去重，展开循环和链式方法。WS 以 GET 升级入口计一次。隐式 HEAD、OPTIONS、静态文件、SPA 回退和 e2e 探针不计入下表，单独验收。

[历史清单](../../tests/fixtures/web-route-contract.json)中 174 组已注册方法与路径在忽略占位符名称后全部匹配。另有 3 组 POST，分别为 `/v1/acp/registry/install`、`/v1/acp/registry/remove` 和 `/v1/projects/{id}/relink`。再加 83 组临时入口，共 260 组。对动态路径要用真实合法 ID 验证目标处理器、鉴权、错误体与最终状态。

### 项目和临时工作区共用

每行分别拼接 `/v1/projects/{id}`、`/v1/temporary` 两个前缀，形成 83 × 2 组。右侧标出原处理器。两种作用域都要测，特别是没有项目 ID 的临时任务。

```text
POST   /acp/{engine}/preview                               submissions::preview
GET    /attachments/{kind}                                 attachments::read
POST   /attachments/{kind}                                 attachments::upload
POST   /attachments/{kind}/host                            attachments::import_host
GET    /events                                             access::events
POST   /files/create                                       workspace::edit
POST   /files/delete                                       workspace::edit
GET    /files/download                                     workspace::download
GET    /files/image                                        workspace::preview
GET    /files/pdf                                          workspace::preview
POST   /files/rename                                       workspace::edit
GET    /files/search                                       workspace::search_files
POST   /files/search/stop                                  workspace::cancel_search
GET    /files/source                                       workspace::read
GET    /files/text                                         workspace::read
POST   /files/text                                         workspace::save
GET    /files/text/revision                                workspace::read
GET    /files/tree                                         workspace::read
POST   /git/branch                                         workspace::change_git
POST   /git/branches                                       workspace::change_git
GET    /git/commit-diff                                    workspace::git
GET    /git/commit-files                                   workspace::git
POST   /git/commit-message                                 generation::generate
POST   /git/commits                                        workspace::change_git
POST   /git/discard                                        workspace::change_git
GET    /git/history                                        workspace::git
POST   /git/push                                           workspace::push
GET    /git/status                                         workspace::git
POST   /git/task-worktrees                                 workspace::worktree
POST   /git/worktree                                       workspace::worktree
GET    /git/worktrees                                      workspace::git
POST   /git/worktrees                                      workspace::worktree
POST   /open                                               workspace::open
GET    /open-capabilities                                  workspace::capabilities
POST   /prompt-optimization                                generation::generate
POST   /submissions                                        submissions::submit
POST   /submissions/{key}/stop                             submissions::stop
GET    /tasks                                              catalog::tasks
POST   /tasks                                              tasks::start
DELETE /tasks/archived                                     tasks::delete_archived
GET    /tasks/catalog                                      catalog::tasks
DELETE /tasks/{task}                                       tasks::manage
GET    /tasks/{task}                                       host::task
POST   /tasks/{task}/acp/background/cancel                 acp::session
GET    /tasks/{task}/acp/config                            acp::session
PUT    /tasks/{task}/acp/config                            acp::session
POST   /tasks/{task}/acp/rewind                            acp::session
GET    /tasks/{task}/acp/session                           acp::session
POST   /tasks/{task}/archive                               tasks::manage
GET    /tasks/{task}/async-questions                       questions::list
POST   /tasks/{task}/async-questions/dismiss               questions::change
POST   /tasks/{task}/async-questions/{question}/answer     questions::change
GET    /tasks/{task}/attachments/{attachment}              attachments::history
POST   /tasks/{task}/attachments/{attachment}/open         attachments::open
GET    /tasks/{task}/background-terminals                  host::action
POST   /tasks/{task}/background-terminals/{terminal}/terminate host::action
GET    /tasks/{task}/command-output/{output}               acp::output
POST   /tasks/{task}/compact                               host::action
POST   /tasks/{task}/feedback                              host::action
POST   /tasks/{task}/fork                                  tasks::manage
DELETE /tasks/{task}/goal                                  acp::session
PUT    /tasks/{task}/goal                                  acp::session
GET    /tasks/{task}/mcp-servers                           host::action
POST   /tasks/{task}/mcp-servers/retry                     host::action
GET    /tasks/{task}/memory                                host::action
GET    /tasks/{task}/navigation                            host::navigation
POST   /tasks/{task}/pending-requests/{request}/resolve    acp::session
PUT    /tasks/{task}/pin                                   tasks::manage
GET    /tasks/{task}/queue                                 host::task
POST   /tasks/{task}/queue                                 submissions::queue
PUT    /tasks/{task}/queue/reorder                         submissions::queue
POST   /tasks/{task}/queue/start                           submissions::queue
DELETE /tasks/{task}/queue/{item}                          submissions::queue
PUT    /tasks/{task}/queue/{item}                          submissions::queue
POST   /tasks/{task}/rename                                tasks::manage
POST   /tasks/{task}/review                                host::action
GET    /tasks/{task}/search-occurrences                    search::occurrences
GET    /tasks/{task}/session-id                            catalog::session
POST   /tasks/{task}/session/stop                          host::action
POST   /tasks/{task}/turns/{turn}/interrupt                tasks::turn
POST   /tasks/{task}/turns/{turn}/steer                    tasks::turn
POST   /tasks/{task}/unarchive                             tasks::manage
POST   /tasks/{task}/unsubscribe                           host::action
```

### 其余 94 组

此处写完整路径。`main::` 表示在入口内联的闭包。`compat::` 要保留原有校验和错误分支，其中 skills 仍转发宿主。`access::events` 要校验升级、订阅和断线行为。

```text
GET    /v1/access                                          access::info
POST   /v1/access/logout                                   access::logout
POST   /v1/access/pair                                     access::pair
GET    /v1/acp/agents/{engine}                             host::inspect
POST   /v1/acp/agents/{engine}/authenticate                acp::configure
POST   /v1/acp/agents/{engine}/authenticate/elicitation    acp::configure
GET    /v1/acp/agents/{engine}/config-cache                host::agent
POST   /v1/acp/agents/{engine}/config-cache                host::refresh
GET    /v1/acp/agents/{engine}/defaults                    host::agent
PATCH  /v1/acp/agents/{engine}/defaults                    acp::configure
PUT    /v1/acp/agents/{engine}/defaults                    acp::configure
POST   /v1/acp/agents/{engine}/history/import              acp::import
POST   /v1/acp/agents/{engine}/logout                      acp::logout
GET    /v1/acp/agents/{engine}/providers                   host::agent
PUT    /v1/acp/agents/{engine}/providers                   acp::configure
DELETE /v1/acp/agents/{engine}/providers/{provider}        acp::disable
GET    /v1/acp/agents/{engine}/quota                       host::agent
GET    /v1/acp/agents/{engine}/settings-snapshot           host::agent
POST   /v1/acp/agents/{engine}/settings-snapshot           host::refresh
GET    /v1/acp/plans                                       plans::list
GET    /v1/acp/plans/events                                access::events
DELETE /v1/acp/plans/{plan}                                plans::delete
GET    /v1/acp/plans/{plan}                                plans::read
PUT    /v1/acp/plans/{plan}                                plans::save
GET    /v1/acp/plans/{plan}/history                        plans::history
POST   /v1/acp/plans/{plan}/resources                      plans::stage
POST   /v1/acp/plans/{plan}/run                            plans::run_now
GET    /v1/acp/registry                                    host::registry
PUT    /v1/acp/registry/configuration                      acp::registry
POST   /v1/acp/registry/install                            acp::registry
GET    /v1/acp/registry/progress                           host::progress
POST   /v1/acp/registry/remove                             acp::registry
GET    /v1/app-info                                        updates::info
POST   /v1/app-update                                      updates::install
GET    /v1/app-update/progress                             updates::progress
GET    /v1/application-preferences                         catalog::preferences
PATCH  /v1/application-preferences                         catalog::patch
POST   /v1/application-preferences/instructions            acp::instructions
GET    /v1/application-preferences/instructions/targets    acp::targets
GET    /v1/capabilities                                    main::capabilities
GET    /v1/diagnostics                                     diagnostics::snapshot
POST   /v1/diagnostics/archive                             diagnostics::archive
GET    /v1/diagnostics/downloads/{id}                      diagnostics::download
GET    /v1/engines/{engine}                                compat::engine
DELETE /v1/engines/{engine}/connection                     compat::change
PUT    /v1/engines/{engine}/connection                     compat::change
GET    /v1/engines/{engine}/settings                       compat::engine
PUT    /v1/engines/{engine}/settings                       compat::change
GET    /v1/health                                          main::health
POST   /v1/history/compress                                compat::compress
GET    /v1/host-files                                      catalog::directories
GET    /v1/metrics/events                                  main::metrics
GET    /v1/models                                          host::models
GET    /v1/pets                                            pets::list
GET    /v1/pets/assets/{asset}                             pets::asset
POST   /v1/pets/downloads                                  pets::download
GET    /v1/project-directories                             catalog::directories
POST   /v1/project-directories                             catalog::create_directory
GET    /v1/projects                                        catalog::projects
POST   /v1/projects                                        catalog::add
PUT    /v1/projects/order                                  catalog::order
GET    /v1/projects/{id}/defaults                          settings::read
PUT    /v1/projects/{id}/defaults                          settings::save
POST   /v1/projects/{id}/relink                            catalog::relink
POST   /v1/projects/{id}/remove                            catalog::remove
POST   /v1/projects/{id}/rename                            catalog::rename
GET    /v1/projects/{id}/skills                            compat::skills
GET    /v1/projects/{id}/tasks/{task}/settings             settings::read
PUT    /v1/projects/{id}/tasks/{task}/settings             settings::save
PUT    /v1/projects/{id}/tasks/{task}/settings-and-defaults settings::save
POST   /v1/projects/{id}/tasks/{task}/turns                settings::save
GET    /v1/projects/{id}/todos                             todos::list
POST   /v1/projects/{id}/todos                             todos::write
DELETE /v1/projects/{id}/todos/{todo}                      todos::write
PUT    /v1/projects/{id}/todos/{todo}                      todos::write
POST   /v1/projects/{id}/todos/{todo}/import               todos::write
GET    /v1/provider-connection                             compat::connection
PUT    /v1/provider-connection/custom                      compat::change
POST   /v1/provider-connection/logout                      compat::change
POST   /v1/provider-connection/official-login              compat::change
POST   /v1/provider-connection/official-login/cancel       compat::change
POST   /v1/saved-prompts                                   catalog::prompts
GET    /v1/scheduled-tasks/events                          access::events
POST   /v1/scheduled-tasks/preview                         plans::preview
GET    /v1/search/tasks                                    search::tasks
GET    /v1/settings                                        settings::read
PUT    /v1/settings                                        settings::save
GET    /v1/tasks/activity                                  main::activities
POST   /v1/tasks/activity/acknowledge                      catalog::acknowledge
POST   /v1/tasks/completed/query                           catalog::completed
GET    /v1/workbench-background/bing                       background::image
GET    /v1/workbench-background/bing/catalog               background::catalog
GET    /v1/workbench-background/bing/image                 background::image
GET    /v1/workbench/events                                access::events
```

### 旧版关闭的 6 组

在已授权请求下逐项验证 404。旧版预览和事件路径仍在上表。

```text
DELETE /v1/scheduled-tasks/:taskId
GET /v1/scheduled-tasks
PATCH /v1/scheduled-tasks/:taskId/enabled
POST /v1/scheduled-tasks
POST /v1/scheduled-tasks/:taskId/run
PUT /v1/scheduled-tasks/:taskId
```

## 桌面命令与窗口权限

从 [generate_handler!](../../desktop/src-tauri/src/lib.rs) 排除仅 `webview-tests` 启用的 `probe_terminal_protocol` 和 `inspect_project_terminal_test`，生产共 102 个应用命令。对照 [AppManifest](../../desktop/src-tauri/build.rs)、[手写诊断权限](../../desktop/src-tauri/permissions/diagnostics.toml)、[窗口命令集](../../desktop/src-tauri/permissions/window-command-sets.toml)和 [capabilities](../../desktop/src-tauri/capabilities)。下列集合有交集，按窗口分别做允许与拒绝测试。另测插件权限、`task-attachment` URI、原生事件、Channel、页面重载与退出。

### `main` 窗口的 93 个命令

```text
ack_project_terminal  acknowledge_runtime_events  acknowledge_task_activity  acp_agent_request
acp_plan_request  acp_task_request  add_project  application_preferences_request
cache_project_image  cancel_native_request  choose_temporary_workspace_root
close_project_terminal  commit_project_changes  configure_desktop_pet  connect_project_terminals
connect_runtime  create_acp_task  create_project_branch  create_project_directory
create_project_file  create_project_terminal  create_task_worktree  delete_archived_tasks  delete_project_file
discard_project_changes  dismiss_task_notifications  download_workbench_background
download_workbench_pet  enable_autostart  export_diagnostics  generate_commit_message
get_app_info  get_project_git_commit_file_diff  get_project_git_commit_files
get_project_git_history  get_project_git_status  get_project_open_capabilities
get_project_pdf_file  get_runtime_performance_metrics  get_task_activities
get_temporary_workspace_settings  get_tray_icon_visible  get_workbench_background
import_host_attachment  initialize_app_storage  install_app_update  list_completed_tasks
list_custom_backgrounds  list_host_files  list_project_directories  list_project_files
list_project_worktrees  list_projects  list_tasks  list_workbench_backgrounds
list_workbench_pets  open_external_url  open_project  open_project_file_window  open_task_attachment
optimize_prompt  pin_task  preview_scheduled_task  push_project_commits  read_acp_agent
read_custom_background  read_project_source_file  read_project_text_file
read_project_text_file_revision  record_frontend_diagnostic  remove_project
remove_project_terminal  rename_project  rename_project_file  rename_task  reorder_projects
resize_project_terminal  resolve_pending_request  save_conversation_export
save_project_text_file  search_project_files  search_task_occurrences  search_tasks
set_automatic_app_update  set_tray_icon_visible  start_worktree_task  stop_project_file_search
switch_project_branch  sync_saved_prompts  update_app_preferences  update_custom_backgrounds
upload_attachment  write_project_terminal
```

### `project-file-*` 窗口的 11 个命令

```text
cache_project_image  get_project_pdf_file  initialize_app_storage  open_external_url  open_project
read_project_source_file  read_project_text_file  read_project_text_file_revision
record_frontend_diagnostic  save_project_text_file  update_app_preferences
```

### `desktop-pet` 窗口的 11 个命令

```text
get_desktop_pet_drag_strategy  get_desktop_pet_position  get_desktop_pet_state
layout_desktop_pet  list_workbench_pets  move_desktop_pet  open_desktop_pet_task
record_frontend_diagnostic  set_desktop_pet_drag_position  show_desktop_pet
start_desktop_pet_native_drag
```

### 复用单命令的子操作

[acp_agent_request](../../desktop/src-tauri/src/application/acp_commands.rs) 允许 22 种方法。

```text
agent.authElicitation  agent.authenticate  agent.inspect  agent.logout  agent.quota
agents.configure  agents.install  agents.list  agents.progress  agents.remove  catalog.import
providers.disable  providers.list  providers.set  settings.cache.read  settings.cache.refresh
settings.config.write  settings.preview  settings.read  settings.snapshot.read
settings.snapshot.refresh  settings.write
```

[acp_task_request](../../desktop/src-tauri/src/application/acp_task_commands.rs) 有 31 种方法，含提前校验的 `prompt.stop`。`task.session_id.read` 由原生目录响应。

```text
attachment.export  command-output.read  prompt.start  prompt.stop  queue.add  queue.delete
queue.list  queue.move  queue.reorder  queue.start  queue.update  request.resolve
session.background.cancel  session.config.read  session.config.write  session.goal.control
session.rewind  session.state.read  task.archive  task.delete  task.fork  task.pin  task.read
task.release  task.rename  task.retain  task.session_id.read  task.unarchive  turn.interrupt
turn.start  turn.steer
```

[acp_plan_request](../../desktop/src-tauri/src/application/acp_plan_delivery.rs) 接受 `list`、`read`、`history`、`run`、`save`、`delete`、`stage`。[application_preferences_request](../../desktop/src-tauri/src/application/application_preferences_commands.rs) 覆盖读、局部更新、指令目标和保存。其他带枚举的请求也要逐变体验收，包括 Git 远端检查、连接和推送。

## Codexly 私有宿主协议

下列 76 个名字来自 冻结版的 `host-dispatch.ts` 和 `host-session.ts` 的方法判断和分支。每行按前缀分组。它们属于 Codexly 内部协议，有些只用于兼容或返回不支持。外部 Agent 只接收协商过的 ACP 方法。

- `agent.authElicitation`、`agent.authenticate`、`agent.inspect`、`agent.legacyDefaults`、`agent.logout`、`agent.models`、`agent.quota`
- `agents.configure`、`agents.install`、`agents.list`、`agents.progress`、`agents.remove`
- `application.generate`、`application.instructions.save`、`application.instructions.targets`
- `attachment.export`
- `catalog.import`
- `command-output.read`
- `project.release`、`project.skills`
- `prompt.start`、`prompt.stop`
- `providers.disable`、`providers.list`、`providers.set`
- `queue.add`、`queue.delete`、`queue.list`、`queue.move`、`queue.reorder`、`queue.start`、`queue.update`
- `request.resolve`
- `search.occurrences`
- `session.background.cancel`、`session.compact`、`session.config.read`、`session.config.write`、`session.feedback`、`session.goal.control`、`session.mcp`、`session.memory`、`session.reload`、`session.review`、`session.rewind`、`session.state.read`、`session.stop`、`session.terminals`、`session.terminate`、`session.unsubscribe`
- `settings.cache.read`、`settings.cache.refresh`、`settings.config.write`、`settings.preview`、`settings.read`、`settings.snapshot.read`、`settings.snapshot.refresh`、`settings.write`
- `task.archive`、`task.delete`、`task.fork`、`task.pin`、`task.read`、`task.release`、`task.rename`、`task.retain`、`task.start`、`task.unarchive`
- `turn.interrupt`、`turn.start`、`turn.steer`
- `validate.claude`、`validate.global`、`validate.project`、`validate.task`、`validate.turn`

### 宿主向目录发起的 19 个操作

以 [LocalCatalog::acp_response](../../crates/service/src/local_catalog/mod.rs) 的白名单为准。`acp.queue` 还需覆盖分配、旧附件导入、回收、读写及领取子操作。另测 `catalogId` 回执、`cancelId`、`diagnostic`、`projectId + event`、`snapshotProjectId`、错误分类和 EOF。

- `acp.queue`、`acp.session.background`、`acp.session.bindings`、`acp.session.rebind`、`acp.storage.claim`、`acp.storage.read`、`acp.storage.release`、`acp.title.claim`、`acp.title.finish`
- `app.preferences.patch`、`app.preferences.read`
- `project.list`、`project.read`
- `task.list`、`task.patch`、`task.preview`、`task.put`、`task.read`、`task.remove`

Rust 宿主直接发起其中 18 个操作。历史发现通过 `acp.session.bindings` 传入 `engine` 和分批的 `sessionIds`，查询命中会话的自动导入标记。Web 和桌面端的任务列表由[共享目录搜索](../../crates/service/src/catalog_search.rs)直接查询。`task.list` 保留在反向协议中，由目录集成测试通过 `acp_response` 校验筛选和分页。

## 共享事件契约

[AgentEventSchema](../../packages/protocol/src/agent-event.ts) 及其[公共事件](../../packages/protocol/src/event-common.ts)、[会话事件](../../packages/protocol/src/acp-session.ts) 共 30 个联合分支。测试按真实能力声明选择可触发事件，其余验证解码兼容。

- `acp.background.updated`、`acp.session.updated`、`acp.write_access.updated`
- `command.output_delta`
- `compaction.summary_delta`
- `file_change.updated`
- `goal.cleared`、`goal.updated`
- `item.completed`、`item.started`
- `mcp_server.status_updated`
- `message.delta`
- `pending_request.created`、`pending_request.expired`、`pending_request.resolved`
- `plan.delta`、`plan.updated`
- `project.git_metadata_changed`
- `provider.error`
- `queue.changed`
- `reasoning.delta`
- `skills.changed`
- `task.metadata_changed`、`task.notice`、`task.removed`、`task.status_updated`
- `tool.progress`
- `turn.completed`、`turn.started`
- `usage.updated`

Web 还需单测 v3 传输帧 `connection.ready`、`events.batch`、`resync.required`。另行覆盖非会话事件，包括目录失效、任务活动、计划变更、桌面通知、终端输出和更新进度。不能把不同通道的序号合并。

## 如何使用清单

复查路由注册时，按 [Web 服务测试](../../src/rust-web-server.test.ts)的方式使用临时应用目录、环回端口和[传输故障夹具](../../src/rust-acp-transport.test.ts)。将前两张表展开并去重，用 `sample` 替换路径占位符，逐条对照 `OPTIONS` 响应的 `Allow`。已停用入口使用原方法和示例任务 ID 断言 404。注册检查通过后，再使用具有不同权限的真实调用方验证业务行为。

迁移前将每行关联到实际调用方、前置状态、请求样本、响应与错误、事件和持久化结果。使用相同样本在隔离目录中分别跑冻结版本与候选版本。每项记录测试路径、平台、结果、差异解释。未运行标为待验。新增或下线入口须同步更新测试和决策记录。迁移完成后按本页提交号查阅已删除的旧源码。

## 阶段 0 首批复测

在 macOS 27.3、Apple M1 Pro 上使用本页冻结提交的生产代码。先执行 `pnpm install --frozen-lockfile` 和 `pnpm build:node`，再从仓库根目录复测。下列检查均已通过，涉及平台条件的用例按当前系统运行。

- **Web 与移动端共用 HTTP**。运行 `pnpm exec vitest run src/rust-web-server.test.ts src/rust-acp-transport.test.ts tests/project-relink-http.test.ts`。测试直接展开本页的路径表，对照历史夹具，检查 260 组 Allow、257 组未配对拒绝及 6 组旧入口 404。安装和移除通过模拟宿主核对转发方法和参数，多余字段返回 400。重新关联用真实目录验证冲突及项目保留。另有 WS 回放、超窗、取消和转发测试。
- **桌面**。运行 `node --test desktop/scripts/tauri-acl.test.mjs desktop/scripts/git-remote-acl.test.mjs`。对照生产处理器和三个窗口的授权集合，静态核对 Agent、任务、计划和应用偏好的子操作。共享 Git 测试验证过期快照可检查，push、publish、branch、configure、integrate 和 fetch 均拒绝。
- **双向协议和事件**。运行 `pnpm exec vitest run tests/rust-backend-contract.test.ts`。按源码检查 76 个宿主方法和 19 个目录操作，读取运行时 Schema 核对 30 种事件。运行 `cargo test --locked --manifest-path crates/Cargo.toml` 验证真实 SQLite 拒绝越权回调、回执编号以及共享服务行为。另运行 `pnpm test:acp-host` 验证编译宿主、旧队列和重启。
- **旧库、会话与启动**。运行 `pnpm exec vitest run src/rust-migration.test.ts src/rust-queue-upgrade.test.ts src/cli-*.test.ts src/rust-web-server.test.ts`，覆盖旧附件、未决队列、CLI 进程交接、更新进度与登录启动配置。Unix 上运行 `cargo test --locked --manifest-path crates/Cargo.toml -p codexly-web-server package_update`，通过本机临时 Registry 和隔离的 npm 安装前缀验证更新、宿主打包与失败回滚。旧宿主的复测记录以冻结提交为准，当前宿主的会话与回放回归见 [stdio 测试](../../crates/acp-host/tests/stdio.rs)。
- **SDK 初验**。从本仓库根目录运行 `cargo run --locked --manifest-path "$SDK/Cargo.toml" --example yolo_one_shot_client --features process -- --command "node tests/fixtures/fake-acp-agent.mjs" baseline`，其中 SDK 指向独立的 agent-client-protocol 5.9.0 源码目录。该示例自动处理授权，仅对仓库模拟 Agent 运行。v1 初始化及新建会话成功，依次收到“流式”和“回复完成”，两段 messageId 均为 assistant，最终为 EndTurn。
- **性能**。`pnpm test:performance` 的 8 项通过。另执行三次 `cargo test --release --locked --manifest-path crates/Cargo.toml -p codexly-service --lib burst_preserves_all_text_and_checkpoint -- --nocapture`。冻结调度时钟，实测同步发布 10 万条增量至检查点分别耗时 90.27、86.85、86.26 ms，每次保留首条和合并后的尾部两条事件，正文完整。此项只测服务内发布。

**待验**。逐路由授权后的完整业务结果、各窗口实际 IPC、SDK 的扩展字段与回放取消、Windows 占用文件更新及回滚、旧登录项跨版本启动、Web 与桌面混合版本互斥、真实手机和桌面端到端延迟及进程资源。静态集合比对依赖当前源码结构，迁移分派实现时须同步替换检查入口并保留预期集合。

## 阶段 3 双端切换与复测

本轮在 macOS 上对照旧编译宿主与 Rust release 产物。测试通过 `CODEXLY_COMPILED_ACP_HOST` 指定编译路径，切换后生产入口和测试均使用 Rust 产物。

- Web 平台包与桌面 sidecar 使用同一 Cargo 构建入口。macOS arm64 已比对二进制、安装本地 npm 归档并验证协议，移除旧 TS 宿主入口和 Bun 构建依赖。旧队列和附件的兼容测试改用[冻结文件](../../tests/fixtures/legacy-acp)。
- Playwright 与 Web 开发回放通过[原生目录夹具](../../crates/service/examples/seed_workspace.rs)初始化隔离库。Chromium、Firefox、WebKit 在 390px 和 1280px 下均通过首发、刷新和继续发送的界面测试。该组用例使用模拟会话，宿主通信由另行运行的原生集成测试覆盖。

- [静态契约](../../tests/rust-backend-contract.test.ts)核对 Rust 分派与冻结清单中的 76 个方法、共享目录的 19 个允许操作和 30 种事件的 Schema。还需逐项核对真实调用中的错误、事件顺序和落盘结果。
- 隔离目录临时对照覆盖 68 个方法。分别使用格式错误的输入、缺失任务、已存在的空闲任务，比较返回值和错误码。校验并归一化新任务 UUID、时间和临时路径后，三组结果一致。未覆盖 `agent.authenticate`、`agent.logout`、`agents.configure`、`agents.install`、`agents.list`、`application.instructions.save`、`providers.disable`、`providers.set`。这些样本以拒绝路径为主。[stdio 回归](../../crates/acp-host/tests/stdio.rs)保留了本轮发现的格式错误、任务归属和附件导出用例。
- [Web](../../src/rust-web-server.test.ts)通过真实编译宿主和只声明 loadSession 的外部夹具验证临时目录切换。[桌面原生目录](../../desktop/src-tauri/src/application/acp_host/acp_tests.rs)用无恢复能力的夹具验证首发、标题、任务管理与事件。Web 与 Tauri 实际应用同时运行、混合版本互相接管仍待验。
- 临时 HOME 下，本机 Codex 与 Antigravity 通过 v1 握手。CodeFree O 返回 v1 和未登录状态，两套宿主均拒绝 doctor。Codex 另通过进程复用与释放测试。未覆盖所有 Agent 的登录后生成与工具交互。
- 本机微基准使用模拟目录回调、1,000 回合本地历史和每页 20 回合，交替执行 7 轮取中位数。旧宿主与 Rust 宿主从启动到第一次 retain 分别为 19.75 和 7.90 ms，首次读取 1.21 和 0.84 ms，后续 30 次读取的中位数为 0.48 和 0.46 ms，读取后 RSS 为 51.14 和 8.72 MiB。整轮子进程 CPU 时间为 31.65 和 17.01 ms。此项不包含 Agent 推理、界面首字延迟及跨平台长会话。
