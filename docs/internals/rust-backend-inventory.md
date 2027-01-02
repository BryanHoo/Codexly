# Rust 后端接口基线

[独立后台](rust-backend-architecture.md)对各端使用同一套接口。路由注册、权限、宿主分派和实际业务结果分开验证。以下表格由测试直接读取，变更接口时应同时更新调用方、测试与对应清单。

## 共享业务路由

来源为 [Axum 路由](../../crates/web-server/src/main.rs)、[工作区](../../crates/web-server/src/workspace.rs)、[ACP](../../crates/web-server/src/acp.rs)、[设置](../../crates/web-server/src/settings.rs)和[兼容入口](../../crates/web-server/src/compat.rs)。按显式方法与路径模板去重，展开循环和链式方法。WS 以 GET 升级入口计一次。隐式 HEAD、OPTIONS、静态文件、SPA 回退和 e2e 探针不计入下表，单独验收。

[历史清单](../../tests/fixtures/web-route-contract.json)中 172 组已注册方法与路径在忽略占位符名称后全部匹配。另有 4 组 POST，分别为 `/v1/acp/registry/install`、`/v1/acp/registry/remove`、`/v1/projects/{id}/relink` 和 `/v1/projects/{id}/submissions/receipt`。再加 84 组临时入口，共 260 组。对动态路径要用真实合法 ID 验证目标处理器、鉴权、错误体与最终状态。

### 项目和临时工作区共用

每行分别拼接 `/v1/projects/{id}`、`/v1/temporary` 两个前缀，形成 84 × 2 组。右侧标出原处理器。两种作用域都要测，特别是没有项目 ID 的临时任务。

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
POST   /submissions/receipt                                submissions::receipt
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

### 其余 92 组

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
GET    /v1/health                                          main::health
POST   /v1/history/compress                                compat::compress
GET    /v1/host-files                                      catalog::directories
GET    /v1/metrics/events                                  visibility::metrics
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

## 本机 Web 入口管理

[入口管理路由](../../crates/web-server/src/web_access.rs)只在带控制通道的本机入口注册，单独使用[真实入口测试](../../src/web-access.test.ts)验证。上面的通用路由清单适用于嵌入式测试入口。

| 请求                   | 约定                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /v1/web-access`   | 读取当前入口、本机地址、LAN 端口与地址、是否已设置密钥、文件授权、工作区限制、持久化标志和修订号。桌面服务未启用时仅返回 `enabled: false`。                                                |
| `PATCH /v1/web-access` | 本机带 `revision` 提交 `lanEnabled`、`password` 或 `allowExternalFiles`。成功返回最新状态，修订冲突返回 409，拒绝扩大显式工作区返回 403。只有桌面主窗口可以单独提交 `enabled` 来启停服务。 |

[共享协议](../../packages/protocol/src/access.ts)与登录配对协议独立，管理响应不返回密码、校验值或配对会话。

## 本机直连服务器

[连接路由](../../crates/web-server/src/connections/mod.rs)只向桌面私有通道和未设置代理域名或工作区限制的本机回环入口开放。Web 用 `GET /v1/access` 响应头 `X-Codexly-Connections: 1` 判断能力。[集成测试](../../src/server-connections.test.ts)覆盖多入口互连和相同任务 ID。

| 请求                             | 约定                                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/connections`            | 返回修订号及有序的连接 ID、名称、地址和启用状态。                                                                                                 |
| `PATCH /v1/connections`          | 按[连接协议](../../packages/protocol/src/server-connections.ts)提交修订号和单次修改。修订冲突返回 409。只有本机工作台收到 `connections.changed`。 |
| `/v1/connections/{id}/v1/{path}` | 允许的工作台 HTTP 接口、资源和事件流。目标必须提供 LAN 配对，按持久身份校验，不允许第二层连接、系统管理、跳转或透传 Cookie。                      |

远端提示词提交丢失响应时，SDK 使用原 `Idempotency-Key` 和原 `SubmitTaskRequest` 向同一作用域的 `POST /submissions/receipt` 核对。只返回已完成投递的 `SubmitTaskResponse`，检查点和首发任务摘要取查询时的状态。查不到返回 404，指纹冲突或投递结果未知返回 409。查询不创建任务、不消费附件、不调用智能体。

## 桌面命令与窗口权限

独立后台版本将原 102 个生产命令收敛为 39 个。任务、计划、目录、队列、文件及 Git 等调用进入同一份 SDK 和上面的 HTTP 与 WebSocket 契约。主窗口通过 `daemon_request` 和 `daemon_subscribe` 访问业务路由。`daemon_send` 只向已建立的事件连接转发最新的订阅帧。旧 ACP 子操作命令不再注册，宿主协议只留在后台。测试驱动的两个终端命令仍仅在 `webview-tests` 构建启用。

[窗口授权](../../desktop/src-tauri/src/application/daemon_transport.rs)在 Rust 端再次检查实际 WebView 标签、方法和路径。文件窗口只接受源文件、文本读取与保存、关联应用打开和图像或 PDF 预览。桌宠只读取宠物目录和资源。取消操作按窗口隔离，辅助窗口不能订阅事件、创建任务、运行终端或推送 Git。资源协议只允许白名单上的 GET 和应用自身来源。系统设置、准备安装更新、原生通知与终端目录校验仅在私有连接上安装。主窗口可读取壁纸目录、提交原始图片和首次迁移偏好，后台拒绝重复初始化。

### `main` 窗口的 30 个命令

```text
ack_project_terminal acknowledge_runtime_events cancel_native_request
choose_temporary_workspace_root close_project_terminal configure_desktop_pet
connect_project_terminals create_project_terminal daemon_request
daemon_send daemon_subscribe dismiss_task_notifications download_workbench_background
enable_autostart export_diagnostics get_app_info
get_temporary_workspace_settings get_tray_icon_visible initialize_app_storage
install_app_update open_external_url
open_project_file_window record_frontend_diagnostic
remove_project_terminal resize_project_terminal save_conversation_export
set_automatic_app_update set_tray_icon_visible update_app_preferences
write_project_terminal
```

### `project-file-*` 窗口的 6 个命令

```text
cancel_native_request daemon_request initialize_app_storage
open_external_url record_frontend_diagnostic update_app_preferences
```

### `desktop-pet` 窗口的 12 个命令

```text
cancel_native_request daemon_request get_desktop_pet_drag_strategy
get_desktop_pet_position get_desktop_pet_state layout_desktop_pet
move_desktop_pet open_desktop_pet_task record_frontend_diagnostic
set_desktop_pet_drag_position show_desktop_pet start_desktop_pet_native_drag
```

## Codexly 私有宿主协议

移除旧引擎专用设置接口及校验方法后，当前 Rust 宿主分派 75 个方法。每行按前缀分组。它们属于 Codexly 内部协议，有些只用于兼容或返回不支持。外部 Agent 只接收协商过的 ACP 方法。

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
- `validate.global`、`validate.project`、`validate.task`、`validate.turn`

### 宿主向目录发起的 19 个操作

以 [LocalCatalog::acp_response](../../crates/service/src/local_catalog/mod.rs) 的白名单为准。`acp.queue` 还需覆盖分配、旧附件导入、回收、读写及领取子操作。另测 `catalogId` 回执、`cancelId`、`diagnostic`、`projectId + event`、`snapshotProjectId`、错误分类和 EOF。

- `acp.queue`、`acp.session.background`、`acp.session.bindings`、`acp.session.rebind`、`acp.storage.claim`、`acp.storage.read`、`acp.storage.release`、`acp.title.claim`、`acp.title.finish`
- `app.preferences.patch`、`app.preferences.read`
- `project.list`、`project.read`
- `task.list`、`task.patch`、`task.preview`、`task.put`、`task.read`、`task.remove`

创建分支前的 `task.read` 附带 `forCreation: true`。任务缺失时额外检查删除摘要，命中则返回 `creationConflict`，宿主必须在调用智能体前中止。普通读取继续返回空值。

Rust 宿主直接发起其中 18 个操作。历史发现通过 `acp.session.bindings` 传入 `engine` 和分批的 `sessionIds`，查询命中会话的自动导入标记。Web 和桌面端的任务列表由[共享目录搜索](../../crates/service/src/catalog_search.rs)直接查询。`task.list` 保留在反向协议中，由目录集成测试通过 `acp_response` 校验筛选和分页。

## 共享事件契约

项目连接收到 `connection.ready` 后，SDK 用 `{"taskViews":["任务 ID"]}` 上报当前打开的任务集合。每次变更都替换完整集合，空数组释放本连接的所有视图。后台检查任务归属和工作区权限，为每条连接分配独立租约，同一任务共享缓存。连接断开或配对授权失效后释放该连接的租约，重连后由 SDK 重新登记。每条连接最多登记 64 个任务，只查看侧栏时不发送该帧。

[AgentEventSchema](../../packages/protocol/src/agent-event.ts) 及其[公共事件](../../packages/protocol/src/event-common.ts)、[会话事件](../../packages/protocol/src/acp-session.ts) 共 31 个联合分支。测试按真实能力声明选择可触发事件，其余验证解码兼容。

- `acp.background.updated`、`acp.session.updated`、`acp.write_access.updated`
- `command.output_delta`
- `compaction.summary_delta`
- `file_change.updated`
- `goal.cleared`、`goal.updated`
- `item.completed`、`item.started`
- `mcp_server.status_updated`
- `message.delta`、`message.skills_updated`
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

各端需验证 v3 传输帧 `connection.ready`、`events.batch`、`resync.required`。另行覆盖非会话事件，包括目录失效、任务活动、计划变更、桌面通知、终端输出和更新进度。不能把不同通道的序号合并。

## 如何使用清单

复查路由注册时，按 [Web 服务测试](../../src/rust-web-server.test.ts)的方式使用临时应用目录、环回端口和[传输故障夹具](../../src/rust-acp-transport.test.ts)。将前两张表展开并去重，用 `sample` 替换路径占位符，逐条对照 `OPTIONS` 响应的 `Allow`。已停用入口使用原方法和示例任务 ID 断言 404。注册检查通过后，再使用具有不同权限的真实调用方验证业务行为。

[契约测试](../../tests/rust-backend-contract.test.ts)核对宿主方法、目录操作与事件 Schema。[窗口权限测试](../../desktop/scripts/tauri-acl.test.mjs)核对生产命令集合。私有路径和桌面传输还需通过[本机 IPC](../../crates/web-server/tests/daemon_client.rs)和[真实 WebView](../../desktop/tests/webview/daemon.spec.ts)验证。具体执行方式见[迁移验收](../operations/migration-acceptance.md)。
