# Codexly 自有后端迁移到 Rust

**阶段 1 已统一存储，阶段 2 已迁移 Web CLI，阶段 3 已将 Web 与桌面构建切换至 Rust ACP 宿主，发布验收单独跟踪。** 以 0.71.2（Git `9a4660e49516`）为基线，包含 `35b2333ae5f4` 修复的 Codex 重启回放。配套的[接口清单](./rust-backend-inventory.md)列出了两个前端的入口、宿主双向调用和事件。实现时先补齐基线之后的增量。

[运行时边界](#现状和改动边界) · [进程和协议](#进程和协议) · [分发与启动](#安装布局和启动) · [ACP](#acp-宿主的迁移契约) · [数据兼容](#数据和副作用) · [能力验收](#端到端能力验收) · [性能](#性能与故障验收) · [迁移顺序](#实施顺序与退出条件)

## 决策摘要

保留已有的 React + TypeScript 前端、Axum、Tauri 2、`codexly-service`、SQLite 和跨进程选主。新增一个 Rust `acp-host` 构建目标，接替由 Bun 编译的 TypeScript 宿主。把 Web CLI、托管启动、更新和遗留数据迁移移入现有 Rust 工程。沿用主 npm 包、五个宿主平台包和桌面 sidecar 的交付方式。

同一用户数据目录下，Web 和桌面可同时运行，各自在进程内调用共享 Rust 服务库。持有目录锁的一端负责托管唯一的会话宿主，另一端经现有本地 IPC 使用它。桌面单独启动无需 Node、Web 服务或环回 HTTP。项目列表、可见任务的已缓存历史、文件和 Git 操作不触发模型请求。任务可见性仍按 Agent 启用列表筛选，登录失败不应隐藏已启用 Agent 的任务。缺少特定 Agent 的运行时只影响该 Agent。

```mermaid
flowchart TB
  N["npm / npx → dist/cli.js"] -->|"平台定位与启动"| W
  B["Web 与手机浏览器 · React + TS"] <-->|"HTTP / WS"| W["Rust Web 进程 · CLI + Axum"]
  D["桌面 WebView · React + TS"] <-->|"命令 / Channel / 事件"| T["Rust 桌面进程 · Tauri"]
  W --> S1["codexly-service · Web 实例"]
  T --> S2["codexly-service · 桌面实例"]
  S1 <-->|"各进程独立连接"| DB[("同一份 state-v2.sqlite3 和应用文件")]
  S2 <--> DB
  S1 <-->|"AcpLink"| O["持锁的 Web 或桌面进程"]
  S2 <-->|"AcpLink"| O
  O <-->|"私有 stdio 协议 / 反向目录调用"| H["Rust acp-host 子进程"]
  H <-->|"ACP v1 · stdio"| A["独立 Agent 或适配器"]
  A <-->|"按 Agent 配置和协议"| M["独立 MCP Server"]
```

图中的持锁方是现有进程的角色。两份服务实例编译自同一份源码。保留独立宿主可以复用现有会话共享、进程树回收、崩溃隔离和发布校验。正常使用不增加后台守护进程。代价是保留一次本机 IPC，持锁进程退出时活动回合仍可能中断，需要明确提示和恢复。

## 现状和改动边界

| 边界       | 当前入口                                                                                                                                                                                                                     | 目标与删除条件                                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 前端       | [Web](../../apps/web/src)、[桌面](../../desktop/src)、[共享 UI](../../packages/ui/src)、[前端核心](../../packages/frontend-core/src)、[HTTP 客户端](../../packages/client/src)、[桌面桥接](../../desktop/src/platform/tauri) | 保留 React + TS、交互、缓存、草稿、渲染、请求取消和传输适配。客户端不能决定授权、调度、提交结果或迁移完成                                      |
| npm        | [主包](../../package.json)、[打包钩子](../../.pnpmfile.mjs)、[入口](../../src/cli.ts)、[启动器](../../crates/web-server/src/entry.rs)                                                                                        | 保留 `codexly`、`codeagent` 两个 bin，均指向同一薄入口。移除运行时 JS 业务分块、SQLite Worker 和更新脚本                                       |
| Web        | [Axum](../../crates/web-server/src/main.rs)、[CLI](../../crates/web-server/src/cli.rs)、[更新](../../crates/web-server/src/updates.rs)                                                                                       | 同一个原生程序处理命令、更新、自启动及 HTTP/WS。生产配置由 Rust 构造，取消 Node 生成整份启动 JSON、注入 capabilities、脚本路径和回调 Node 迁移 |
| 桌面       | [Tauri 入口](../../desktop/src-tauri/src/lib.rs)、[宿主管理](../../desktop/src-tauri/src/application/acp_host.rs)、[打包配置](../../desktop/src-tauri/tauri.conf.json)                                                       | 保留命令、窗口权限、系统插件、托盘、终端、更新与诊断。宿主换为同源 Rust sidecar，桌面不打包 Web Server                                         |
| 共用服务   | [crates/service](../../crates/service/src/lib.rs)、[本地仓储](../../crates/service/src/local_catalog/mod.rs)                                                                                                                 | 共享业务校验、提交/队列/计划、附件、搜索、授权根目录、Git、应用偏好、数据库初始化和宿主通信。禁止依赖 Axum、Tauri 或前端进程                   |
| 自有 ACP   | [provider-acp](../../packages/provider-acp/src)、[core](../../packages/core/src)、[宿主编译](../../tools/build-acp-host.mjs)                                                                                                 | 迁入 `crates/acp-host` 与共享服务。Web 和桌面同时切换，同一目标平台复用同一宿主构建产物。安装、认证、会话、历史、协议扩展和文件处理都用 Rust   |
| 外部执行器 | [CodeFree O 适配器](../../packages/codefree-o-acp)、[目录快照](../../packages/provider-acp/src/registry-snapshot.json)                                                                                                       | 适配器继续独立发包，可用 TS。Codexly 自有目录选择、安装器和启动策略属于 Rust。Agent 和 MCP Server 的语言、依赖及发布周期各自独立               |

[旧迁移记录](./rust-web-server.md)、[问题清单](./rust-web-server-issues.md)和[ACP 审计](./acp-integration-audit.md)保留为历史依据。当前 [Web 写请求](../../crates/web-server/src/mutations.rs)已有 JSON 指纹规范化和辅助生成取消，[访问层](../../crates/web-server/src/access.rs)已有心跳，[上传仓储](../../crates/service/src/local_catalog/web_attachments.rs)已有过期回收，[会话加载](../../packages/provider-acp/src/session-loading.ts)已按能力传递附加目录。迁移时用当前代码和回归样本裁决差异。

### 依赖方向和代码归属

沿用 [Cargo 工作区](../../crates/Cargo.toml)及桌面现有的 path 依赖。首轮只增加一个成员。保持两个现有构建根及各自锁文件，避免把桌面 WebView 和系统依赖带入 Web 构建。[Cargo 工作区文档](https://doc.rust-lang.org/cargo/reference/workspaces.html)说明了成员、锁文件和构建配置的作用域。

- `crates/web-server → service`。命令解析和自启动留在 Web 可执行文件。Axum 路由只做提取、认证、限流、响应及流适配。[State 和 Router](https://docs.rs/axum/latest/axum/)承载进程状态，[WebSocketUpgrade](https://docs.rs/axum/latest/axum/extract/ws/index.html)保留来源检查与帧限制。
- `desktop/src-tauri → service`。Tauri 管理应用状态。窗口、剪贴板、文件选择、PTY、通知和平台更新留在桌面。[命令](https://v2.tauri.app/develop/calling-rust/)处理请求，[Channel](https://v2.tauri.app/develop/calling-frontend/)保留有序高频传输，事件用于低频通知。沿用 [AppManifest 和窗口权限](https://v2.tauri.app/security/capabilities/)，逐项检查主窗口、文件窗口和宠物窗口。
- `crates/acp-host → service`。宿主二进制仅装配生命周期和管道。宿主内按现有职责组织目录与安装、连接、会话、事件、历史和交付模块。共享的消息定义、队列规则和文件格式放在 `service`。官方 ACP SDK 仅由宿主引入，服务库不反向依赖宿主。宿主通过受限的目录回调操作主库，禁止再建主库写入口。
- 将 [Web 宿主调用](../../crates/web-server/src/host.rs) 和桌面共同的启动、监督、请求关联、取消、故障恢复收进已有 `acp_link`、`acp_transport`、`acp_process`。两端提供资源定位、事件接收和脱敏诊断。对照两个入口抽出相同的提交、回执、工作区校验和任务投影逻辑。允许 Web 返回更新后的列表、桌面返回增量，允许平台交互不同。
- `packages/protocol` 保留前端需要的类型、解码和兼容样本。现有共享 SQL/JSON 继续作为单份数据资源编入 Rust。宿主方法和业务输入使用 Rust 枚举及结构体，边界校验缺失、显式 null、额外字段、字符串长度单位和数值范围。只有协议允许扩展的位置保留未知元数据。用同一批正反例比对 TS 解码及 Rust 编解码，前端校验只用于交互。配置默认值、权限、幂等和状态转换各自只有一处后端实现。
- 库返回有类型的错误，在 HTTP、Tauri、宿主边界映射为原有状态、`code`、`message`、`retryable` 及附带字段。不得将完整路径、进程环境、凭据、认证链接或消息正文放入日志。正常失败不能触发 panic。

## 进程和协议

阶段 3 的[共享宿主](../../crates/acp-host/src/main.rs)由 Cargo 编译，Web 平台包和桌面 sidecar 使用同一入口。已实现版本探测、私有 stdio 请求与取消。`task.start` 通过 `project.read` 核对项目、通过 `task.put` 持久化，不启动 Agent。

[全局指令](../../crates/acp-host/src/agents/instructions.rs)接入 `application.instructions.targets` 和 `application.instructions.save`。按已启用且已安装的 Agent 计算用户级文件，合并真实路径并生成确认版本。保存时持有应用级租约，复核版本和文件位置，在目标磁盘准备替换文件和备份，再调用 `app.preferences.patch`。目录回执丢失时复查已保存值。失败时逆序回滚，出现外部编辑冲突时保留备份。版本只在同一宿主实现中确认，切换宿主后应重新查询。

[旧设置校验](../../crates/acp-host/src/validation.rs)覆盖 Claude、全局、项目、任务和回合请求。校验结果为布尔值，保留全局权限限制、回合专用开关和 UTF-16 长度上限。旧适配器未提供 `listSkills`，`project.skills` 保持请求失败语义。

[Agent 目录](../../crates/acp-host/src/agents.rs)通过 `agents.list` 和 `agents.progress` 提供本机发现、刷新和进度，通过 `agents.configure` 和 `agents.remove` 管理登记、停用与移除。写入复用 `acp.storage.read/claim/release`。新登记保持停用。手动启用和自动发现均先确认登录或无需登录，再在写锁内复核登记内容，避免把验证结果用于已被替换的命令。

[连接](../../crates/acp-host/src/agents/connection.rs)使用官方 Rust SDK 的 ACP v1 客户端。候选宿主的 `--doctor` 对已启用的精选 Agent 只发送 `initialize`，不打开数据库。[身份查询](../../crates/acp-host/src/agents/identity.rs)优先采用标准状态，兼容旧扩展。查询期间的新通知优先，未知状态不能恢复旧账号。Antigravity 缺少标准状态时通过临时后台会话验证身份。

`agent.inspect`、`agent.authenticate` 和 `agent.logout` 目前使用短连接，支持基础身份查询、交互式与非交互式认证和协商后的登出。API Key 扩展仅对 Codex 和 Claude 开放。同一 Agent 的身份操作串行执行，登录成功和登出后使用共享存储锁清理对应的设置快照。

[CodeFree O 浏览器登录](../../crates/acp-host/src/agents/codefree.rs)通过 `agent.authElicitation` 发布链接和备用授权码表单。查询和答复绕过身份操作队列，按 Agent、登录尝试和请求编号匹配。授权码只向原进程指定的本机回调地址提交一次，最终结果以该进程的 ACP 响应为准。取消、超时或完成后撤销交互。

[通用登录交互](../../crates/acp-host/src/agents/elicitation.rs)仅在认证带有 `attemptId` 时声明 URL 和表单能力。发送前绑定 SDK 分配的认证 RPC 编号，拒绝其他请求和会话借用登录交互。多个问卷可以乱序答复，每份只接受一次。已接受的 URL 保留到 `elicitation/complete` 或连接结束。[表单校验](../../crates/acp-host/src/agents/elicitation/form.rs)覆盖必填、类型、长度、范围、选项、格式及正则约束。正则使用 Rust `regex`，不支持的表达式和超出编译预算的模式会拒绝整份问卷。聊天表单按当前原生会话独立路由。

[`agent.quota`](../../crates/acp-host/src/agents/quota.rs) 优先读取 ACP v1 的 `quota/status`，查询期间的新通知优先于迟到的响应。只有首个池的 `PT5H` 和 `P7D` 进入主窗口，其他周期独立展示。第三方 Agent 声明能力后才调用 `_codexly/account/quota`，校验工作时段、时区、百分比和重置时间。Antigravity 直接返回不支持。

Codex 和 Claude 缺少标准额度或查询失败时，使用[原生只读控制帧](../../crates/acp-host/src/agents/quota/cli.rs)。Copilot 直接使用带长度头的只读 RPC。[厂商额度转换](../../crates/acp-host/src/agents/quota/vendor.rs)区分秒和毫秒、仅日期和带时区时间，保留独立额度桶、模型限额和无限额度。取消后不再启动备用进程。当前通过隔离的模拟进程验证，真实账号验收仍待完成。

[模型与默认设置](../../crates/acp-host/src/agents/settings.rs)接入 `agent.models`、`settings.read`、`settings.write`、`settings.config.write` 和 `agent.legacyDefaults`。每次协商先登记后台会话，按模型优先的顺序应用设置，以 Agent 返回的完整选项重新核对依赖。模型列表保留分组内顺序，只给当前模型附带推理档位。兼容仅公布 `modes` 的 v1 Agent。

只有启动器明确提供应用目录才读取旧设置。Claude 偏好按精确值映射，Codex 旧副本只归档。读取不写设置文件，失效值通过 `invalidDefaults` 返回。单项写入保留被新模型替换的旧值，协商和会话关闭成功后才领取跨进程锁，重查原值并原子发布。

[历史目录导入](../../crates/acp-host/src/agents/history.rs)接入 `catalog.import`，手动导入仅允许已启用且声明 `session/list` 的 Agent。宿主将每页返回的原生 ID 分批交给目录，每批最多 256 个。目录在同一条 SQLite 查询中查找该引擎命中的已绑定会话和后台会话，只返回原生 ID 和自动导入标记。分页时原样传递 Agent 返回的游标，包括空字符串，遇到重复游标则终止并报错。首次读取或保存默认设置时复用原连接发现历史，完成后同一宿主不再自动重复扫描。刷新设置快照取得默认值后可先返回结果，由原连接在后台继续扫描。导入失败可重试，手动导入始终重新扫描。预览、单项配置写入和后台启动缓存不触发导入。

按引擎与原生会话 ID 去重，沿用 TS 的确定性任务 ID 和共享目录的只插入语义。跳过已登记的后台会话及 CodeFree O 子代理，旧版误导入的子代理只隐藏自动绑定。工作目录优先精确匹配，仅将唯一对应项目的别名解析为真实路径。分页最多处理 10 万条会话和 1 万个不同游标，循环或中断后保留已写入记录。目录导入不加载或重放聊天正文。

[本地历史读取](../../crates/acp-host/src/task/history.rs)接入候选宿主的 `task.read`。核对任务所属项目后，在缓存租约保护下从已提交位置倒读，兼容裸回合和 v2 包络。每页最多 20 回合和 4 MiB，单条记录含换行可独占一页。游标绑定任务和代际，前代须仍在历史头中。快照响应携带 `snapshotProjectId`，供调用端捕获事件检查点。

[视图订阅](../../crates/acp-host/src/task/views.rs)接入 `task.retain`、`task.release` 和 `project.release`。按项目和任务串行处理读取与订阅，最多保留 512 个任务，每个任务最多 64 个不同视图。重复登记同一视图只计一次，登记时只核对共享目录。已订阅任务从首次读取起共用缓存租约，最后一个视图退出或项目关闭时释放。未订阅的单次读取结束即释放。项目关闭等待在途操作，避免迟到的登记重新占用缓存。

[历史搜索](../../crates/acp-host/src/task/history/search.rs)接入 `search.occurrences`，只查已提交历史的消息正文。搜索和任务读取共用倒序分页，连续扫描保留预读字节。游标绑定任务、查询、历史代际、提交位置及页内命中偏移。每页最多返回 1 或 30 条摘要，高亮范围使用 UTF-16 单位。无缓存时最多并发 4 次冷回放，命中后保护可回收缓存 60 秒。未命中的批量扫描不更新缓存访问时间。

[历史缓存淘汰](../../crates/acp-host/src/task/history/cache.rs)沿用 `cache-policy.json` 和 256 MiB 容量上限。首次成功冷回放才为无策略的任务登记可回放能力，Agent 明确不支持 `loadSession` 时撤销资格。最后一个使用者释放租约前更新访问时间，后台合并一秒内的维护请求，按访问时间从旧到新回收。统计历史代际、临时代际和正文附件的逻辑大小，保留搜索命中保护期。策略缺失、损坏、禁止回放、存在分支前缀或待补回合的任务均不淘汰。

维护先领取跨宿主维护租约，再逐任务领取缓存和历史写入租约，复核策略、大小和提交边界。先写 `cache-evicted` 再删除历史头和可重建文件，保留任务目录、原始上传和原生会话。中断后下一次非本地首屏通过 `session/load` 重建，可补回已部分移除的附件。宿主断连后不再发起维护 RPC。

[首次历史回放](../../crates/acp-host/src/task/history/replay.rs)在已绑定的空闲任务没有本地历史头时，由首屏 `task.read` 触发。仅支持单工作目录和声明 `loadSession` 的 Agent。按原生会话 ID 隔离通知，使用容量为一的队列逐回合写盘。支持用户和助手的文本分块，保留重复回合和未知时间，按 UTF-16 长度识别应用附加指令。带原生用户消息 ID 时写入 v2 回放锚点。

[回合投影](../../crates/acp-host/src/task/history/replay/items.rs)按消息 ID 合并助手正文与 Agent 公开的推理摘要。新工具切分匿名回复，后续工具更新原位合并，缺失终态的工具标为失败。文件修改支持 [ACP 文本差异](https://agentclientprotocol.com/protocol/v1/tool-calls)和已有统一补丁，保留末行换行语义。预算按生成的文件卡片计算，单个补丁超过 64 KiB 时仍保留路径和操作类型。派生文件卡片不参与[回放指纹](../../crates/acp-host/src/task/history/replay/digest.rs)，工具输入输出按 JS 数字格式和键序计算摘要。回放时跳过瞬时命令输出增量，以最终工具输出为准。

[工具输入输出](../../crates/acp-host/src/task/history/replay/overflow.rs)单字段内联上限 16 KiB，每回合合计 256 KiB。超限字段保留预览，正文按每片最多 256 Ki 个 UTF-16 码元写入文本附件。每回合工具输入输出按 UTF-8 字节共用 4 MiB 的回放指纹预算。超出时将对应字段原文写为普通文件附件。回答超过 12 MiB 的续文预算后也会继续写入文件。归档失败会在历史中标明。替换字段会回收旧预算。回放指纹按保留的原始内容计算，历史回执按包含附件引用的落盘回合计算。

[媒体回放](../../crates/acp-host/src/task/history/replay/media.rs)支持用户和助手消息中的图片、音频、内嵌资源和资源链接。每回合最多尝试解码 50 块，合计最多 1 GiB，单次通知仍受 8 MiB 传输限制。无效 Base64 或超出预算时保留占位符。图片按文件头识别 PNG、JPEG、GIF 和 WebP，未知格式按普通文件下载。资源 URI 只用于显示，不读取其指向的文件或地址。用户文本块中的完整 `[@image](data:image/…;base64,…)` 标记经 Base64 和文件头校验后转为图片附件。残缺标记、类型冲突和助手文本保留原文。用户媒体按原位置还原占位符参与指纹，助手媒体按消息内去重后的附件 ID 参与指纹。

[缓存附件](../../crates/acp-host/src/task/history/attachments.rs)沿用 TS 的正文摘要、任务引用和附件 ID。先暂存正文与引用，发布历史头后才允许导出。首次回放中断重试仅复用内容一致的附件。已有历史修复时，逐块比对现存文件，用同卷硬链接增补回放产生的正文与引用。冲突或取消时撤销本次新增文件。`attachment.export` 支持历史缓存的文本、图片、音频及通用二进制附件。每次都要核对项目、任务引用、文件大小及媒体类型。下载和系统打开先流式复验 SHA-256 再返回独立副本路径。Web 和桌面预览可传入单段 Range，最多 256 KiB 的区间由宿主直接返回。首次读取先校验全文并建立 128 KiB 分块摘要，后续只读并复验请求覆盖的块。最多保留 16 份索引，单份上限 128 KiB 的摘要。超出内联范围或旧宿主仅返回路径时，仍从独立副本分段读取。缩略图命中同时要求原图和缩略图摘要匹配。附件请求按可用核心数并发执行 2 至 8 个，排队不占普通请求名额，调用方撤销等待后通知宿主取消读取。导出扩展名由媒体类型决定。队列批次的导出还需核对当前队列引用。原始上传优先从旧版任务附件目录导出，校验任务归属、长度与摘要。

[历史对齐与修复](../../crates/acp-host/src/task/history/replay/align.rs)在首屏读取到 `incomplete` 或 `turnPending` 时触发。非空的旧版 Codex 历史缺少 `turnPending` 时，仅在任务更新时间晚于历史头修改时间时推断有待补回合。顺序匹配时只读一条，错位时最多向前查找 8 条本地回合，优先按原生消息 ID 匹配，错位的旧记录只接受唯一指纹。分支前缀和后台段保留原顺序。保留本地 ID、时间、用户附件、压缩和子代理条目，允许延长助手正文、补全工具明细与终态、补回缺失的差异卡片。缺行、错位指纹歧义或工具结果冲突时继续展示原历史，后续首屏可重试。

[引导消息合并](../../crates/acp-host/src/task/history/replay/steering.rs)按首条原生回执定位本地回合，按顺序核对追加输入。窗口内有独立发送回执时优先保留独立回合。仅缓冲当前引导的回显，最多 2 MiB，忽略穿插的会话级状态通知。支持文本分块、自动续文、图片占位符、文件链接和上传文本展开，文件 URI 仅作字符串匹配。无法确认时保留上一代历史。接续任务缺少可比回执且回合顺序仍一致时，允许用完整提示词及附件回显匹配断线回答。只读目标任务自己的附件引用，校验正文长度和摘要，不按来源标识访问其他任务。

[选择性历史修复](../../crates/acp-host/src/task/history/replay/selective.rs)仅检查已绑定空闲任务的首屏，整份历史恢复优先。Codefree 按原生工具调用 ID 补回占位标题和缺失的编辑差异，保留本地参数、输出、终态与附件。Antigravity 仅处理已完成、单条旧式助手回复后还有工具的回合，跳过带阶段、附件或问题的回复。核对完整用户及助手正文后，将进度段留在工具之前，最终回答沿用原消息 ID。两种模式都在 8 条回合内匹配，保留本地顺序、未命中回合与回放指纹，不导入原生额外回合和附件。无变更不切换代际。有本地正文时，Codex 校准和 CodeFree O 摘要修复先返回带 checking 状态的快照，再持有任务锁修复。完成后通过 acp.write_access.updated 通知写权限及历史代际变化。CodeFree O 的后台回放超过 20 秒后取消并等待清理。

[旧历史按页修复](../../crates/acp-host/src/task/history/replay/legacy.rs)仅在持有任务缓存租约时处理当前页 `acp:history:` 回合的用户消息。按连续编号拼接并校验「回答续文」附件，重组上限为 12.5 MiB，提取图片后可见正文不超过 512 KiB。完整的应用接续记录文件头可还原为「接续记录.md」，不推断来源任务。单页新增 JSON 最多 2 MiB。校验失败或超限时保留原消息。仅增补附件并转换返回副本，保留原始历史、指纹和游标。

持有缓存和历史写入租约，收到 `session/load` 成功响应并完成写盘后复核任务绑定、历史头和旧代提交边界。首次创建不覆盖现有文件，修复时原子切换历史头并保留前代游标。取消或失败不发布部分正文。`localOnly`、分页及其他宿主占用缓存时只读本地，不启动 Agent。Web 和桌面仅在同一任务被其他客户端占用时切换为只读。检查中和状态获取失败都保留编辑器，发送仍由宿主校验任务绑定和租约。

[会话配置](../../crates/acp-host/src/agents/settings.rs)接入 `session.config.read` 和 `session.config.write`。仅处理单工作目录的空闲任务。核验项目、工作目录和缓存租约后重查任务，优先用 `session/resume` 恢复原会话。仅声明 `loadSession` 时用 `session/load` 恢复，隔离历史消息和工具通知。校验已有的初始化记录，优先恢复任务已确认的模型，再按最新选项恢复仍有效的配置。已绑定且无记录时读取 Agent 返回的值。

[首次创建](../../crates/acp-host/src/agents/settings/create.rs)由空闲任务首次读取会话状态、读取或写入配置触发。首次创建要求目录没有绑定且初始化日志不存在。前台会话直接沿用创建连接，首屏合并握手能力和早到公告。独立历史修复没有常驻连接时只允许可恢复的 Agent 使用短连接。仅支持新建的 Agent 断开后不自动重建已绑定的会话。在初始化锁内先冻结设置并写入 `creating`，收到原生 ID 后发布 `pending`，再登记任务绑定、应用设置并保存确认值。提前到达的通知按原生 ID 隔离，先处理初始选项，再应用默认值。创建请求取消后才返回的会话须先登记为后台身份，再清除标记。Agent 明确返回认证拒绝（`-32000`）时回滚本次创建意图，首次创建可重试，Codex 改绑则恢复旧日志。超时、断连或其他未获得有效 ID 的情况保留 `creating`，阻止重启后重复创建。该中间状态需要人工核对，旧 TS 宿主也会拒绝读取。

隔离验证使用本机 Codex 和 Antigravity 的已安装程序、临时用户目录和模拟目录回调。两者均声明支持 `resume`、`close` 和 `loadSession`。无凭据时，首次创建与宿主重启后重试均未留下初始化日志或任务绑定，目录锁已释放。此项仅验证认证拒绝路径。CodeFree O 的 `settings.preview` 在缺少凭据或适配器报告未登录时返回 `ACP_AUTH_REQUIRED`，不启动登录。

初始化中断时，配置和状态入口可从有效的 `pending` 日志恢复。任务目录尚未登记原生 ID 时，先在初始化锁内复核日志和任务，再用 `task.patch` 补齐首次绑定，不替换已有绑定。通过短连接严格应用首次冻结的默认值，再恢复已确认的选项。成功后原子保存配置并转为 `done`。Codex 带 `firstPromptUnsent` 时保留冻结设置。配置失败保留绑定和待恢复日志，不调用 `session/new` 或发送消息。

Codex 明确报告当前原生会话丢失时，只有空闲任务的初始化日志仍标记 `firstPromptUnsent`，且本地没有历史、待恢复回合或淘汰标记，才允许按冻结设置重建。先将新 ID 和 `replacesSessionId` 写入 `pending` 日志，再通过 `acp.session.rebind` 按旧 ID 条件更新。目录写入中断或回执丢失后从日志继续。其他进程已改绑时停止发送，保留对方的绑定。

写入时在初始化锁内复核任务绑定和旧记录，合并 Agent 确认的选项，保留暂时隐藏的值。写入取消或失败后不自动重试，遇到冲突或绑定校验失败时丢弃连接。历史带淘汰标记时，读取会话状态、读写配置和续发前先通过 `session/load` 恢复历史。Agent 只支持 `session/resume` 或回放失败时保留标记，拒绝继续。

[本机 Codex 复用测试](../../crates/acp-host/tests/stdio.rs)在 Unix 上将 `CODEXLY_TEST_CODEX_ACP` 指向已安装的 codex-acp JS 入口后，运行 `cargo test --locked --manifest-path crates/Cargo.toml -p acp-host --test stdio local_codex_process_reuse_and_release -- --ignored`。测试只在临时目录使用占位凭据，不发送提示词。当前版本首次发送前的空会话在重启后可能缺失，因此测试按两个新会话的 ID 写入旧格式 rollout 样本。已验证宿主重启后恢复两个原绑定、共用一个适配器进程、释放首个任务后仍可读取另一个任务、最后释放时回收该进程。真实账号下的多轮生成及性能对比仍待验证。

[常驻配置连接](../../crates/acp-host/src/agents/connection/live.rs)按任务隔离配置状态、请求通道和事件。`task.retain` 不启动进程，首次读写配置时才建立连接。同一任务的多个视图串行使用该连接，复用前重新核验项目、工作目录、原生会话绑定、Agent 启用状态与启动登记、路由配置和初始化记录。仅接收当前会话 ID 的配置推送，完整配置快照优先于旧版模式通知。

`session.state.read` 与配置读取共用任务校验和恢复流程。短连接和常驻连接都接收恢复响应前的通知，返回 `configOptions`、`availableCommands` 和可选的 `updatedAt`、`goal`、`goalActions`，总计最多 256 KiB。命令列表整体替换，未公告时返回空数组，不等待异步公告。时间允许显式清空，原生标题不覆盖应用标题。状态快照尚不提供后台工作列表。

[目标控制](../../crates/acp-host/src/agents/goal.rs)通过 `session.goal.control` 处理已绑定任务。仅当初始化响应声明 AIR 目标版本 1、控制方法 `_session/goal` 和对应操作，且会话已公告目标状态时，才向原会话发送暂停、恢复或清除。时间戳按毫秒转为 UTC，`limited` 映射到 `usage_limited`。无效公告保留上次有效值。显式 `null` 清除目标。常驻连接通过 `acp.session.updated` 交付完整状态，任务快照同步返回目标。

控制请求需在 30 秒内收到本次操作对应的确认。恢复时收到 `active` 即可继续暂停，原生恢复请求在连接内继续等待回执。自主执行的消息和工具进入后台段，目标退出运行态且没有仍在工作的子会话时提交。

[队列读取与排序](../../crates/acp-host/src/task/history/queue.rs)已接入 `queue.list`、`queue.move` 和 `queue.reorder`。首读校验旧 Web 记录和桌面文件的任务归属、输入与执行标记，交给目录事务合并。列表只读取附件元数据，失效的旧上传保留占位。相邻移动在写事务内核对原顺序，过期时拒绝覆盖。成功写入后发布 `queue.changed` 并重新读取队列。

[辅助生成](../../crates/acp-host/src/agents/connection/generation.rs)已接入 `application.generate` 的标题、提示词优化和 Git 提交信息请求。复用两端的偏好校验、生成开关和素材上限，只接受授权工作目录。每个宿主最多同时执行两次生成，标题限时 60 秒，其他用途限时 120 秒。独立连接创建临时会话，在发送素材前通过 `acp.session.background` 登记。模型覆盖仅作用于本次会话。拒绝权限请求，不订阅聊天事件，不创建用户任务或写入聊天历史。

仅合并当前会话的助手正文，要求 `end_turn` 和符合用途的 JSON。标题回答最多 8 KiB，标题清理后保留前 36 个字符。其余回答最多 128 KiB，只接受单个 `message` 字段。取消已发送的生成时通知 Agent，等待最多 5 秒后尝试关闭会话并回收独占进程。

[首发自动标题](../../crates/acp-host/src/task/title.rs)在历史为空且任务尚未命名时保存首行预览。素材仅取前 1024 个字符，正文为空时使用附件名或“图片任务”。出现首个非用户内容项或回合无输出且成功完成后，后台读取应用偏好，目录无记录时只读旧应用配置。关闭自动标题或并发已满时保留预览。通过 `acp.title.claim` 领取一次生成资格，失败也调用 `acp.title.finish` 结清。仅在目录确认写入后发布 `task.metadata_changed`，手动改名、归档或删除都会使迟到结果失效。

[活动回合引导](../../crates/acp-host/src/task/history/turn/steering.rs)只对初始化时显式声明 `_meta.steering.supported` 的 `@agentclientprotocol/codex-acp` 正式版本 2.8.0 及以上公布 `canSteer`。直接引导和手动队列引导复用原连接，发送 `_session/steering` 时指定 `idleBehavior: promptRequired`，不允许空闲时另开回合。收到 `injected` 才把用户消息写入当前回合。明确返回 `promptRequired/noRunningTurn` 时撤销本次准备，断线、25 秒超时或其他不确定回执保留附件及队列占用。原回合先结束时等待引导确认再保存历史。

首发和引导共用 512 KiB 内联正文预算。活动投影保留引导全文，引导正文累计限制为 4 MiB。历史按完整正文计算指纹后再把超出内联预算的部分写入“用户消息续文.txt”，追加在上传附件之后。

[队列投递](../../crates/acp-host/src/task/history/queue/delivery.rs)已接入 `queue.add`、`queue.update`、`queue.delete` 和 `queue.start`。入队按队列中已有的用户消息 ID 去重，更新在写事务内复核原输入。编辑中的条目阻止越过。空闲时可手动发送，新增、保存、删除及回合完成后可自动领取队首。活动回合期间不自动领取，手动发送只允许引导已协商的前台回合。

[队列附件](../../crates/acp-host/src/task/history/queue/media.rs)按图片、文本、目录和文件顺序保存。新增附件由目录分配独立批次，编辑时只能保留当前条目持有的引用且不能重复。目录只保存规范路径。出队前核对任务、附件标识、大小和正文摘要，旧上传 UUID 由目录按任务解析。附件缺失或损坏时保留队列记录，手动发送返回 `ATTACHMENT_NOT_FOUND`。投递复用普通回合的历史存储和 Agent 文件副本，删除队列引用后回收不再使用的批次。

领取先写 `starting`，只有确认未发送才能撤销。手动领取回执丢失或重启遇到未决记录时返回 `SUBMISSION_OUTCOME_UNKNOWN`，不重发。宿主接受回合后保存 `started` 和运行中回执，再删除条目。恢复时只清理已接受记录。该回执表示宿主接受发送，不保证外部 Agent 已执行。

[末轮回退](../../crates/acp-host/src/task/history/replay/rewind.rs)通过 `session.rewind` 校验已绑定的空闲会话、历史完整性和 `expectedTurnId`。首轮、后台段、归档任务及带继承前缀的分支不能回退。活动回合只保存首次用户回显的原生消息 ID，优先定位末轮用户输入之前的游标，也可使用上一轮助手回复之后的游标。[游标表](../../crates/acp-host/src/agents/connection/cursors.rs)只使用当前连接公布且仍允许回退的锚点，最多保留 4096 项。恢复连接时接收根会话在 `session/load` 期间公布的回退游标。回放中的 `session_rewound` 只清空此前的游标，不裁剪本地历史。

在历史写锁内逐行暂存前缀，发送请求前标记历史待校准。[SDK 5.10.0](https://github.com/agentclientprotocol/rust-sdk/blob/v5.10.0/md/features.md) 仅在 v2 提供标准回退。v1 的 [Codex](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/docs/air-extensions.md#session-rewind) 和 [Claude](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.119.2/docs/air-extensions.md#session-rewind) 协商 AIR `sessionRewind` 后直接发送 `_session/rewind`，要求响应中 `rewound` 明确为 `true`。旧 v1 草案的 `session/rewind` 须同时收到成功回执和唯一匹配的 `session_rewound` 通知。每次只发一个请求，限时 15 秒。确认后原子切换历史代际，明确拒绝时恢复旧头，未知结果保留旧正文和待校准标记。

Agent 主动回退时，宿主等待当前写入完成，标记历史不完整并提示重新加载。下次非本地首屏读取时按原生会话完整回放。只有已保存的前缀按序匹配且回退边界可核对，才允许缩短历史。确认缺失时最多移除请求指定的末轮。普通回放缺行仍保留本地历史。

空闲连接不占用身份锁和请求名额。达到 8 个常驻会话后，新增会话优先回收最早到期的空闲连接。若其余会话仍在使用，按启动时的有效并行度增加名额，上限为 `min(8 + available_parallelism, 31)`。启动时不预建会话。普通配置读取在没有订阅及可复用连接时使用短连接。历史回放和项目关闭会释放对应的会话。

[共享进程](../../crates/acp-host/src/agents/connection/pool.rs)只接收同一 Agent、项目、工作目录、授权目录、启动登记及配置摘要一致的常驻任务。完成握手和供应商恢复，且能恢复会话并声明 `session/close` 后，才允许在同一进程并行恢复不同的原生会话。每个进程累计最多登记 64 个根 ID。已释放的根和子会话 ID 保留到进程退出，避免迟到通知落到其他任务。首个任务退出后，其他任务可继续使用进程。首次创建、历史回放、未声明关闭能力的连接仍使用独立进程。

[共享进程故障测试](../../crates/acp-host/tests/stdio.rs)让两个任务同时生成部分回复，其中一个等待工具审批，再模拟进程崩溃或标准输出关闭（Unix）。核对审批过期、两个失败回合各自的已保存内容、任务回到空闲状态和原生绑定不变。再次读取配置时，两个任务恢复到同一个新进程，不自动重发原提示词。

根会话和子会话按原生 ID 查找所属任务。禁止子会话占用其他任务的 ID。URL 确认缺少会话 ID 时只处理唯一匹配的请求。收到协议取消通知后，各任务检查自身已取消的审批请求。

最后一个视图释放时，Codex 和未声明 `close` 的常驻连接保留 30 秒，其他连接在后台审批和写入结束后关闭。保留期间继续保护缓存租约。常驻连接同时监听进程退出和 ACP 输出流结束。即使 Agent 关闭标准输出后仍在运行，连接池也会停止接收新任务并回收连接。已退订的失效连接在后台工作收尾后释放缓存租约，无需等待保留期结束。同一任务再次打开时复核原生绑定、启动配置及授权目录后复用。重复退订返回 `notLoaded`，不延长保留时间。名额已满时优先回收最早到期的空闲连接，跳过正在处理请求、运行回合或写入后台历史的任务。完成本会话清理后释放缓存租约，最后一个会话还须等待进程回收。握手取消和宿主输入流结束也会终止进程树，宿主退出前等待直接子进程回收。没有可回收连接时，普通配置请求仍可使用短连接。

[前台回合](../../crates/acp-host/src/task/history/turn.rs)接入候选宿主的 `turn.start` 和 `prompt.start`。限单工作目录、未归档、空闲且能取得常驻连接的任务。首次发送沿用创建连接，省去再次握手和恢复。`turn.start` 仅接受当前模型和空推理档位。`prompt.start` 支持首轮 `initialConfig` 和逐轮 `configOverrides`，按此顺序严格校验并应用，先切换模型再检查依赖选项。配置失败时丢弃连接并撤销待发送标记。技能输入仍在启动 Agent 前拒绝。提交幂等仍由上层负责。

[任务管理](../../crates/acp-host/src/task/views/management.rs)在同一任务的视图锁内处理改名、置顶、归档、取消归档和删除。手动改名按 Agent 的标题能力同步原生会话。删除先取得历史租约，再通过 `task.remove` 事务隐藏原生会话。即使本地文件清理失败也会发送移除事件。原生删除在有界后台队列中尽力执行，队列满或宿主退出时可能跳过。

`session.unsubscribe` 区分未加载、忙碌和已退订，保留其他窗口的订阅登记。当前实现将后台写入也视为忙碌。与旧 ACP 适配器一致，`session.memory` 返回不支持，停止会话、单项后台取消、MCP、后台终端、压缩、审查和反馈返回 `ACP_HOST_REQUEST_FAILED`。中断前台回合仍使用 `turn.interrupt`。

[任务分支](../../crates/acp-host/src/task/history/fork.rs)接入候选宿主的 `task.fork`。单工作目录的空闲任务按来源、幂等键和回复边界生成与共享 Provider 一致的分支 ID。只复制已提交历史至已完成的主会话回复，裁剪后移除失效的指纹、结束原因和计时。逐块校验附件摘要并独立保存，正文与附件就绪后再登记任务。

根据 [ACP 分支规范](https://agentclientprotocol.com/rfds/session-fork)，宿主只在完整会话末尾允许省略游标。来源连接可共享时，宿主在同一连接上调用一次 `session/fork`，按新的会话 ID 路由配置、通知、审批和消息。分支返回时已激活，无需关闭、重新加载或恢复子会话。历史分支通过 `session/load` 取得来源的[游标](../../crates/acp-host/src/agents/connection/cursors.rs)，只接受声明了分支能力的回复后游标或完整回合紧邻的下一条用户消息前游标。缺少有效游标时拒绝历史分支，不生成接续上下文。

分支副本与待登记记录一起发布。重试先查目录，已登记任务直接复用。仅副本落盘时，重新核对来源绑定、分支身份、历史头和 JSONL 摘要后补写目录，不再调用 Agent。缺少记录或校验失败时保留现场并拒绝覆盖。此恢复范围从本地副本发布完成开始，无法确认 Agent 已创建但尚未返回标识的远端分支。

[跨 Agent 接续](../../crates/acp-host/src/task/history/continuation.rs)只允许带初始配置或覆盖值的新任务首轮使用 `continuationSourceTaskId`。来源须属于同一项目、处于空闲状态且使用不同 Agent，项目任务还须匹配规范工作目录。仅在复制期间持有来源历史写锁，读取已提交的本地正文，不启动来源 Agent。缺少可读取的来源历史时拒绝发送。已有 `forkPending` 标记的分支沿用自身继承历史，成功落盘后清除标记。

短历史随首轮附上「接续记录.md」。长历史优先保留原始需求与近期回合，摘录最多 32 KiB，按回合流式生成 Markdown 附件并校验回答续文。用户文件优先占用总配额，接续文件最多 50 MiB。历史缺口、截断或只剩摘录时附提示。来源标识仅用于消息跳转，导出和回放按目标任务的独立副本校验。

同一任务发送期间拒绝并发提交。持有缓存租约和历史写锁，在发送前标记 `turnPending`，确认目录已进入 `active` 并保存任务配置，关闭 Codex 空会话替换窗口。返回运行中快照后，原请求编号可复用。限当前原生 ID 的文本与推理摘要通过容量一的通道投影，按消息 ID 合并并发出增量。完成时先同步 v2 JSONL、原子发布历史头并恢复 `idle`，释放回合写锁和视图互斥锁后再发出 `turn.completed`，允许收到终态后立即续发。

Agent 报错时保留已收到的正文。失败回合落盘后，历史头记录 `incomplete: true` 和 `incompleteReason: "failed"`，首屏仍尝试回放。原生回放与本地记录无法对齐时，允许在原会话上提交新消息，保留待修复标记，不重发失败的输入。旧版历史头缺少原因时，先核对最近一页中最后一个前台回合的失败状态和提交摘要。回合尚未落盘、缓存已淘汰或回退未确认时，仍须先恢复历史。

文本附件按输入顺序作为独立文本块发送，每块由文件名、换行和正文组成。正文与内联附件名、附件内容共用 1 MiB UTF-8 预算。放不下的文本沿用任务授权的普通文件链接，编辑队列后出队时重新核算。提交前暂存附件并发布引用，提交失败撤销新增文件。事件和历史消息仅携带可导出的附件元数据，回放指纹包含完整文本、图片占位符及实际发送的资源链接。原生回放无法完整恢复用户附件，因此含输入附件的任务保留整份本地历史，暂不参与缓存淘汰。

[批量附件上传](../../packages/frontend-core/src/composer-submission.ts)在发送消息和暂存草稿时按客户端逻辑处理器数量的一半并行处理，每批最多 2 至 4 个文件，结果保持选择顺序。取消或失败后停止派发本批剩余文件，已经开始的上传可继续供草稿复用。Web 默认给超过 1 MiB 的部分每 MiB 增加 4 秒，显式超时设置优先。移动端与 Web 使用相同的 [HTTP 上传入口](../../crates/web-server/src/attachments.rs)，接收时计算摘要并写入独占目录，验证后再登记。桌面每个文件按 2 MiB 顺序分片，[本机服务](../../crates/service/src/workspace/attachment_chunks.rs)同时保留 8 个上传会话，额外的首片等待名额，续片不排队。上传结束时释放名额和超时任务。

[图片与普通文件](../../crates/acp-host/src/task/history/input.rs)使用 Web 和桌面端已授权的上传路径。宿主检查绝对路径、文件类型、长度和累计预算。图片要求当前连接声明图片能力。ACP 输入块共用 31.5 MiB 预算。校验文件头后，预算内直接发送原图，超出时按剩余图片数量分配预览预算。[预览](../../crates/acp-host/src/task/history/input/images.rs)一次解码一张，限制为 32 × 1024² 像素，应用 EXIF 方向。PNG 优先保留原分辨率，按需依次尝试 2048、1280、768、384 像素长边。使用纯 Rust 无损 WebP 编码，最小档仍超限则拒绝提交。预览后附独立的原图链接，历史只保存原图。

目录引用复用两端已授权的路径。提交前重新检查目录类型和规范路径，按原路径生成带尾斜杠的文件 URI，放在正文与文本附件之间。历史卡片只展示元数据，目录路径不提供下载。仅在 Agent 声明 `additionalDirectories` 能力时，将工作目录外的授权按首次选择顺序去重并合并到同一原生会话。首次创建时随初始化意图写入，后续新增目录时重新连接原会话，发送前随配置确认落盘。恢复、冷回放和再次发送前复核目录类型与规范路径，拒绝失效或重定向的授权。未声明能力时仅发送目录链接，不因目录列表变化重连。

普通文件以固定缓冲区同时写入历史仓储和 Agent 独立副本，按 `resource_link` 发送。一次提交内相同路径、名称和媒体类型复用同一副本，仍逐项计算配额。未提交的副本随暂存目录清理，已提交的副本随任务保留。

活动回合与历史回放共用工具条目和文件差异处理。`tool_call` 与 `tool_call_update` 按调用 ID 合并，新工具切分匿名助手消息，迟到更新保留消息边界。文件卡片单独完成，工具结束时不重复发送旧卡片。未收到终态的工具在回合中断时标为 `interrupted`，其他情况标为 `failed`。超出内联预算的工具输入输出实时显示预览，回合落盘时发布文本附件，`turn.completed` 带可导出的引用。

[子会话归属](../../crates/acp-host/src/agents/connection/children.rs)按连接维护，兼容 ACP 与 AIR 公告。仅根会话和已登记的父级可以声明下级，最多登记 512 个子会话，后续公告不能改写父级。活动回合和历史回放共用[内容投影](../../crates/acp-host/src/task/history/replay/items/content.rs)。子会话的消息、工具、计划与压缩摘要使用独立 ID 前缀和匿名分组，共用回合预算。子条目不参与根回放指纹，仅完整对齐后补入旧历史。

[后台子会话](../../crates/acp-host/src/task/history/turn/background.rs)遵循 [ACP 子会话规范](https://agentclientprotocol.com/protocol/v1/subagents)。`session/resume` 期间收到的通知立即按实时活动交付。`session/load` 在响应之前的内容属于历史，首条用户消息之前的子会话记录单独对齐。首条后台活动创建独立的 `acpBackground` 段，保留任务空闲状态。会话首次恢复时若本机尚无历史，按规范路径取得与前台相同的写锁，创建目录前核对任务归属。支持加载的会话保留待补标记，存在孤立历史文件时拒绝用空历史覆盖。断流后子会话失去确认的活动状态显示为 `unknown`。首屏包含未提交的后台段和待答请求。所有子会话进入空闲、提交下一前台回合前或关闭连接时，后台段与前台历史串行写入，提交后发送带完成时间的 `acp.background.updated`。父级在子会话空闲后继续汇报时，静默 30 秒后提交这段历史，保留独立的待答请求。写锁不可用时，常驻连接保留后台段供快照读取并在下次收尾重试。关闭时仍无法保存则报告失败。后台段不能通过 `turn.interrupt` 中断父会话。与 TS 适配器一致，ACP v1 不支持单项后台工具取消。

[压缩摘要与会话消息](../../crates/acp-host/src/task/history/replay/items/notices.rs)由活动回合与历史回放共用。按原生 ID 原位更新，独立于普通助手回复分组。压缩分块通过 `compaction.summary_delta` 交付，每回合共用 32 KiB UTF-8 预算，截断保留完整字符并计入提示。完整摘要覆盖分块，字段省略保留原值，显式 `null` 清空。会话消息以 `commentary` 展示，完整消息替换旧分块，图片和音频暂以占位符展示。两类条目均不参与回放指纹。历史修复优先按相邻条目 ID 定位，旧版匿名消息按正文序号补齐。

当前原生会话的 `notice` 在活动回合和空闲常驻连接上均可触发 `task.notice`。项目和任务取自连接绑定，仅交付标题、描述和严重级别。空标题与其他会话的提示不交付，历史回放忽略提示。

常驻连接通过 `acp.session.updated` 向同一项目和任务的视图广播配置、可用命令、更新时间、目标和前台运行状态。回合开始和结束分别发布 `running` 和 `idle`。配置写入在保存成功后广播完整状态，调用方仍收到选项数组。

[活动快照](../../crates/acp-host/src/task/views.rs)允许生成和等待审批期间订阅、退订及读取任务。回合持续持有缓存租约和历史写锁，最后一个视图退订不会关闭运行中的进程。读取只使用已提交历史，不触发回放或修复。首屏追加运行中回合，旧页保留原游标范围。历史读取后同步采集正文、计划、上下文占用及待审批请求，快照和事件按同一顺序写出。输出预算不足时拒绝快照，不确认事件检查点。

`task.read` 在常驻连接仍绑定当前任务时返回 `acpSession`，与 `session.state.read` 共用配置、命令及会话时间。首次发送前省略前台状态，发送后在 `running` 与 `idle` 间切换。读取任务不会创建连接或发送额外 ACP 请求，取消读取不停止前台或后台活动。运行期间拒绝配置写入和重复提交。项目关闭等待回合完成并提交历史。

[工具审批](../../crates/acp-host/src/task/interaction.rs)处理前台、后台汇报及已登记子会话的 `session/request_permission`。子会话审批和问卷附带 `acpSubagent`，工具 ID 使用对应子会话前缀。只提供调用 ID 的审批从该子会话的工具条目补齐名称和输入。普通 `idle` 保留独立审批。明确取消子会话时，只过期该子会话的待答请求。`request.resolve` 在任务锁外核对项目、任务、回合、条目、请求和类型，按原始 `optionId` 一次性应答。未指定选项时只能匹配一次性决定，无一次性拒绝选项时返回取消。每回合最多 64 个待审批请求，单次最多 128 个选项和 256 KiB 输入。重复选项 ID 和无归属请求均不授权。仅当用户明确对 Antigravity 选择免审批时，当前提示词内的工具请求可以自动选取一次性允许选项，表单和永久授权除外。

`turn.interrupt` 只通知指定的运行中回合。发送 `session/cancel` 后使父级待审批失效，保留独立子会话的待答请求，继续接收迟到更新并等待原回合响应。5 秒内未结束时按中断保存，在等待关闭确认之前停止向该进程分配新会话。同一宿主在原进程退出前拒绝再次恢复该原生会话。其他任务可继续处理回合和后台审批，空闲后关闭各自的会话，最后回收进程。过期回合 ID 不影响后续回合。`prompt.stop` 按项目和提交键定位 `prompt.start`。停止先到时保留 60 秒，启动期间撤销发送，已提交后仅中断对应回合。停止中的键在清理结束后开始计时，每个项目最多保留 1024 条记录。只有确定未发送的停止请求才使启动返回 `ACP_HOST_PROMPT_NOT_SUBMITTED`。持久化幂等仍由上层负责。

常驻会话通过 `elicitation/create` 接收聊天表单。复用登录表单的字段和正则校验，身份和应答句柄按回合隔离。支持工具关联与 `_meta.codex.delivery` 为 `async` 的异步问题。待答表单通过事件及活动快照交付，`request.resolve` 校验通过才消费应答权，答案仅返回请求方。停止或回合结束时取消剩余表单。聊天 URL 复用登录链接校验，宿主不自动打开链接。接受后发布 `opened`，同一连接收到匹配的 `elicitation/complete` 后再发布一次 `completed`。关联可跨回合保留，每个连接最多保存最近 64 个已接受、尚未完成的链接，断开连接时清空。

[命令输出](../../crates/acp-host/src/task/output.rs)沿用 `command-output.read`。声明实时输出的执行工具通过 `liveOutputId` 关联日志，增量不进入项目事件。按项目和任务核对引用，以 UTF-16 码元续读，超出原文的游标返回 `null`。实时尾部超过 128 KiB 时保留前 32 KiB 和最近 64 KiB，滚动前的游标收到 `reset: true` 的首尾预览。原文分段写入任务临时文件，随回合提交。首尾预览也存为附件，项目事件只携带引用。含唯一原文的历史不参与缓存淘汰。宿主最多保留 128 条流，优先淘汰最早创建的已完成流。共享传输允许 16 个并发日志读取，其余在占用普通请求名额之前排队。首段到达后合并 32 毫秒，无更新时约一秒返回。取消读取不停止命令。工具结束时根据已收字节数和首尾匹配补齐最终文本，历史保存附件并移除临时引用。项目释放后撤销对应日志。

活动回合通过 `plan.updated` 发布计划。旧版 `plan` 直接替换显示内容，具名计划按首次出现顺序合并，同一 ID 可替换说明或清单，移除最后一项时清空显示。单次计划输入与具名计划累计状态各限 256 KiB，超限按回合不完整处理。`usage.updated` 报告上下文占用，容量为零时返回 `null`，仅从 `codexly.dev/turnOutputTokens` 读取当前回合累计输出。计划和用量不写入聊天正文，历史回放跳过这些通知，不切分消息。

常驻连接保存根会话最近一次有效的上下文用量，恢复响应前、回合中和空闲时均可更新。子会话和无效采样不覆盖 `task.read` 中的 `contextUsage`，连接释放后清空。

[设置快照](../../crates/acp-host/src/agents/snapshot.rs)接入 `settings.snapshot.read` 和 `settings.snapshot.refresh`。读取只检查磁盘，未命中返回 `null`。同一 Agent 的并发刷新共用一次身份探测和默认值协商，最后一名观察者取消或达到 38 秒时停止探测。刷新前后及取得存储锁后复核启动登记、原生文件和默认设置，探测失败或路由恢复失败保留旧快照。候选宿主的摘要还绑定快照内容，TS 宿主生成的旧缓存首次读取会未命中，刷新后重建。

[草稿预览](../../crates/acp-host/src/agents/preview.rs)接入 `settings.preview`。宿主核对项目根和 Git 工作树，只从可信作用域取得工作目录。后台会话先恢复默认值，再按模型优先顺序应用草稿并严格校验本次选择，返回 Agent 确认的完整选项与当前值。仅请求命令时等待最多 500 毫秒，按会话隔离公告。预览不创建任务或写入默认值。

`settings.cache.read` 和 `settings.cache.refresh` 使用独立的 `config-cache` 目录和跨进程锁，沿用候选宿主的快照摘要。刷新在隔离工作目录探测，预算 8 秒，同一 Agent 的并发请求共用一次探测。前台任务启动时取消同引擎的探测，刷新失败时读取仍与当前设置匹配的缓存。每个 Agent 最多保留 128 个模型的推理、速度等专属选项。

真实任务创建、恢复、修改配置和收到当前会话的选项公告时，按模型 ID 回填专属选项。独立探测只补缺，真实会话可更新已有模型并刷新淘汰顺序。已有任务的权限和模式不覆盖草稿默认值。仅首次创建且未指定任务配置变更时允许补齐缺失的默认值。

写入走有界后台队列，在跨进程锁内复核启动时的配置摘要，再读取最新快照合并。身份变动、锁冲突或队列满时跳过本次写入，聊天回执无需等待。CodeFree O 的项目配置可能依赖相对路径，项目会话不向隔离工作区的启动缓存回填。

[CodeFree O 模型预览](../../crates/acp-host/src/agents/codefree_models.rs)对空草稿优先调用独立适配器的 `models`，限制为 5 秒和 128 KiB。目录读取可与完整预览并行，第三方包装器或空目录回退到包含命令的 ACP 预览。默认预览按工作区、启动登记、原生配置、账号和设置区分，模型目录与完整预览分开缓存，共保留最多 12 项、每项 120 秒。

完整预览、启动缓存及真实任务创建和恢复均按原生 CLI 顺序读取 JSON5 配置。同供应商下保留仍可用的完整模型 ID，切换供应商时采用配置明确指定的 ID。仅已登录且声明 CodeFree O 扩展的连接会在显式选择缺失模型时请求 `_codefree/refreshModel`，在原会话重新验证并应用返回的配置。预览仍使用短连接，常驻任务按项目和配置摘要复用进程。

[应用侧供应商路由](../../crates/acp-host/src/agents/providers.rs)已接入 `providers.list`、`providers.set` 和 `providers.disable`。身份连接先按协商能力恢复路由。恢复失败时允许修复配置，禁止凭未恢复的身份启用。仅在供应商、协议和地址一致且未指定请求头时沿用原凭据，公开结果不含请求头和厂商元数据。路由写入复用共享存储锁，在锁内重读 `settings/<engine>.json`，保留并发修改的默认值并拒绝覆盖已变化的路由。写入后清理设置快照。Codex 与 Claude 的原生供应商跳过应用旧副本。

[原生供应商配置](../../crates/acp-host/src/agents/native.rs)通过同一组 Provider 接口读取、设置和禁用。Codex 保存自定义 API 时优先使用区分大小写的 `OpenAI`。若用户自己的同名表已占用该 ID，则使用 `Codexly`。两个名称都被用户占用时拒绝覆盖。新任务沿用当前配置档，旧会话恢复不会改写新任务的供应商选择。Claude 在 settings.json 中映射 Anthropic、Bedrock 和 Vertex。宿主先保留文件原文，ACP 验证通过后再领取 `native-config` 锁，复核内容并原子替换。登录文件不参与写入，系统环境和钥匙串中的密钥不复制到配置文件。常驻连接复用前复核启动登记、原生文件和设置摘要。摘要变化时，空闲连接重启并恢复原生会话，后台仍在写入或等待审批时拒绝切换。提交回合配置前再次复核，变化时拒绝发送。Codex 和 Claude 在原生账号登录或登出成功后重置文件路由，Claude 的 gateway 登录保留路由。回合进行期间，直接引导和队列追加也会在投递前复核配置摘要。路由变化时拒绝追加，原回合继续收尾。

Codex 恢复旧会话遇到明确的供应商冲突时，宿主可用当前供应商替代已移除的旧 ID，最多重试一次。进程池按实际启动环境隔离，内联令牌和请求头仅通过环境变量引用。旧 ID 为内置 openai、包含点号或非 ASCII 字符、与已有表同名时，[临时目录](../../crates/acp-host/src/agents/native/isolated.rs)仅使用当前路由并链接原生会话。内置 openai 使用当前网关的显式密钥，无法保留自定义请求头时拒绝恢复。仅含模型、推理档位、推理摘要和回答详细程度的 `CODEX_CONFIG` 会在恢复时保留。外部路由覆盖和无法完整转换的供应商配置暂不支持重映射。

同协议、同地址保存 Codex 供应商且省略请求头时，保留 `env_key` 和 `env_http_headers` 引用。替换地址或显式传入空请求头时清除引用。恢复旧会话时校验引用是否可用，网关只使用明确配置的密钥，不回退到个人账号。

隔离进程退出时，宿主检查本次临时目录对应的 SQLite 历史索引。冷恢复时仅按会话 ID 检查一条。路径格式、文件名和首行会话身份均匹配后才按原路径条件更新，避免覆盖并发归档。缺少索引或原生表结构不兼容时跳过修复。

首次发送时，显式模型可替代已经下架的冻结默认模型，依赖选项仍按新模型校验。普通 ACP 的模型列表缺少显式选择时，宿主在提交前最多重连一次，CodeFree O 继续在原连接刷新。

[`agents.install`](../../crates/acp-host/src/agents/install.rs) 与本机发现共用托管安装流程。Codex、Claude 和 CodeFree O 按内置 npm 版本安装，Antigravity 按平台校验 SHA-512。手动安装可修复损坏的托管修订。已启用的旧版在后台顺序准备，按[主程序启动时间和原修订](../../crates/acp-host/src/agents/release.rs)选择完整版本。

[连接前修复](../../crates/acp-host/src/agents/repair.rs)覆盖身份操作、手动启用和自动启用。旧 CodeFree O 原生入口迁移到托管适配器，外部 CLI 路径保留为覆盖项。托管 Codex 缺少配套 CLI 或 Code Mode 辅助程序时按需重装。锁内复核原登记和当前修订，失败保留旧记录。托管 Codex、Claude 和 CodeFree O 的可执行文件覆盖路径失效时，只在本次启动环境忽略该绝对路径。诊断模式不安装或改写登记。

Agent 安装和 Web 更新共用 [npm 源测速](../../crates/service/src/npm_registry.rs)。安装前并行探测目标版本的元数据，本地归档使用应用元数据。探测不可用时优先尝试官方源。手动安装和自动发现通过 npm 子进程内的 [Node 观测脚本](../../crates/acp-host/src/agents/npm-progress.cjs)采集 tarball 下载字节，宿主只转发校验后的计数。未知总量时省略 `total`，下载结束后恢复安装阶段。后台预下载不加载脚本。

开发时可用 `CODEXLY_LOCAL_CODEFREE=1 cargo test --locked --manifest-path crates/Cargo.toml -p acp-host --test stdio install` 验证 CodeFree O 本地安装。[构建脚本](../../crates/acp-host/build.rs)调用 pnpm 从工作区打包并将归档嵌入调试宿主。切换 npm 源时仍使用同一份归档，校验包名、版本和入口后发布修订。默认构建和 release 构建只使用固定版本，运行时环境无法更换来源。

[跨进程测试](../../crates/acp-host/tests/stdio.rs)可用 `cargo test --locked --manifest-path crates/Cargo.toml -p acp-host` 运行。Web 和桌面仍使用同一个 TS 宿主，切换条件见[实施顺序](#实施顺序与退出条件)。

### 三层协议分别兼容

| 边界                     | 必须保留的契约                                                                                                                                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 浏览器 / WebView 与 Rust | HTTP `/v1`、WS v3、Tauri 命令和事件、Channel 与 ACK、`task-attachment` URI。沿用 [Web 客户端](../../packages/client/src/event-client.ts) 和 [桌面客户端](../../desktop/src/platform/tauri/runtime-client.ts) 的解码及重连语义                                                                                             |
| Rust 应用与 Rust 宿主    | [现有私有协议](../../crates/acp-host/src/main.rs) `codexly-acp-host/1`。保留版本探测、目录参数、换行分帧、请求和取消 ID、反向目录回执、事件和快照屏障。对端进程之间继续走 [AcpLink](../../crates/service/src/acp_link.rs) 的长度前缀帧。外部 Agent 不接触这些方法                                                         |
| Rust 宿主与外部 Agent    | [ACP v1 初始化和能力协商](https://agentclientprotocol.com/protocol/v1/initialization)、[stdio 传输](https://agentclientprotocol.com/protocol/v1/transports)。按 UTF-8 行传 JSON-RPC，标准输出专用于协议。MCP 由所选 Agent 按其支持的[独立传输](https://modelcontextprotocol.io/specification/latest/basic/transports)接入 |

### 启动、并发和退出

1. 原生程序先确定用户目录、版本、运行模式和资源位置。`--help`、`version` 不开库、不启动宿主。需要升级时，在业务写入前完成迁移与完整性检查，先记录目录变更游标，再开放读写和订阅。Web 直接尝试绑定端口，收到有效的 `agents.progress` 响应后才报告就绪，沿用 5 秒上限。桌面保留当前按需唤醒宿主的行为。
2. 同协议、同库版本共用 `.acp-owner-rust-v1-db2` 文件锁和私有端点机制，Unix 用私有目录下的域套接字，Windows 用拒绝远程连接的命名管道。持锁方轮换连接凭据，逐连接重映射请求 ID。其他进程不能直接启动第二个会话宿主。读取同一目录不意味着继承另一个实例的 LAN 或文件权限。授权在来源端执行，宿主复核任务、引擎、目录和工作树归属。
3. 每个连接独立读取、串行写出。目录回调走独立有界队列，等待审批、写盘或模型响应时仍能处理取消、目录回执和其他会话。每个任务的首发、回放、回退、分支和队列交付按身份互斥，审批与中断走可推进的独立路径。禁止持有数据库写事务或全局互斥锁等待 Agent 或客户端。
4. 事件和快照在同一输出序列上定界，各端只在读取快照响应时确认之前的事件。窗口关闭和退订释放对应订阅，不能中断其他页面或桌面的任务。慢端耗尽预算只断开该端并要求重同步。目录失效通知不传聊天正文。
5. 正常退出先停止接单和计划领取，撤销连接，收尾已接受写入，持久化未决状态，再关闭宿主和子进程树，最后释放锁。沿用 Unix 进程组与生命周期连接、Windows Job Object。宿主或持锁者崩溃后由持锁方恢复中断任务并强制重新读取快照。未获确定回执时禁止自动重发。遵循 [Axum 优雅停机](https://docs.rs/axum/latest/axum/serve/struct.Serve.html)和 [Tokio 通知与等待](https://tokio.rs/tokio/topics/shutdown)，超时必须保留可恢复状态。

### 首次切换与混合版本

npm 和桌面可以独立升级，旧进程可能仍在托管 Bun 宿主。**新进程不得静默复用旧 TS 宿主。** 切换前在旧版本上实测双向连接和数据库兼容。沿用同一把锁，在新端点声明宿主实现、私有协议版本和数据兼容范围，双方握手时核对。先检查持锁者，再执行任何不兼容迁移。识别到旧端点、未知版本或存活状态无法确认时，在接收业务前明确提示用户结束旧实例并升级，不能抢锁、杀死旧回合或创建第二个宿主。

旧程序不会执行新检查。当前 `keys()` 只读取端点文件开头的 3 个 UUID，追加版本尾字段无法阻止旧端接入。建议保留原锁文件，新端使用带版本的端点文件，在取得所有权后撤销旧端点。连接失败时先重读持锁状态，区分初始化中的短暂空窗与不兼容。必须实测新旧两个方向，单独验证旧程序对共享库的直接访问。首发保留旧库，分别运行新旧版时队列和历史格式须保持兼容。凡是无法证明旧写入安全的变更，延后至两端都有版本保护的后续迁移。本轮不做破坏性格式升级。

## npm、原生命令与服务管理

### 安装布局和启动

保持以下入口可直接使用。主包声明两个 bin，继续在 npx 示例里显式指定包和命令，避免依赖命令推断。参见 [npm exec](https://docs.npmjs.com/cli/v11/commands/npm-exec/)。

```sh
npx --package @bryanhu/codexly@latest codexly start
npm install --global @bryanhu/codexly@latest
codexly start --lan
codeagent doctor
```

| 产物                                 | 内容与约束                                                                                                                                                                                                                                |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@bryanhu/codexly`                   | 保留 `dist/cli.js`、`dist/web`、五个 `dist/codexly-web-server-<target>[.exe]`、Windows 无控制台登录入口、现有文档及许可。不再安装 `better-sqlite3`，不携带宿主脚本、业务 JS、Worker 或 JS 更新器                                          |
| `@bryanhu/codexly-acp-host-<target>` | 同名同版平台包改装 Rust `acp-host[.exe]` 和对应许可。沿用 [beforePacking](https://pnpm.io/pnpmfile) 注入精确版本。目标为 `darwin-arm64`、`darwin-x64`、`linux-arm64`、`linux-x64`、`win32-x64`，Linux 限 glibc                            |
| 桌面安装包                           | macOS Apple Silicon / Intel、Windows x64、Ubuntu x64，沿用 [Tauri externalBin](https://v2.tauri.app/develop/sidecar/) 及目标三元组命名、资源清单、签名和原生路径解析。复用同版本宿主构建，允许平台签名造成文件摘要差异。桌面无需 npm 主包 |

1. 启动器只识别平台、从自身包位置定位原生程序和对应宿主包、原样传递参数和标准流、转发退出结果。可把解析出的平台包位置与启动环境版本作为启动元数据传入。不得读业务配置、解析命令、访问网络、安装依赖、生成密码或打开数据库。保留 Node 24+ 的 npm 入口要求。
2. 原生程序根据自身位置识别包根、静态资源、版本及发行标志。复核目标、包名、精确版本、完整性、执行权限和协议。平台包由 [npm 的 os、cpu、libc 及 optionalDependencies](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/) 筛选。缺包、禁用可选依赖、文件损坏和版本错配时给出对应修复命令并退出，不能下载未知二进制或回退 TS。帮助和版本无需宿主。登录启动的原生路径从登记的全局安装重新定位，不能依赖 npx 缓存。
3. Unix 沿用 [Node 24 的 execve](https://nodejs.org/docs/latest-v24.x/api/process.html#processexecvefile-args-env) 替换进程。Windows 没有该接口，前台允许薄启动器等待子进程并传递退出状态，Ctrl+C 由 Rust 优雅停机，避免重复发送信号。不要让 JS 解析 `CODEXLY_READY`、管理后台服务或维持业务管道。系统登录项直接启动 Rust。npm/npx 自身及 Windows 的等待进程应单列进程树检查。
4. [原生入口](../../crates/web-server/src/start_options.rs)统一解析启动参数并校验 LAN 配置。[命令分发](../../crates/web-server/src/entry.rs)直接构造 Rust 启动配置，普通启动与登录项登记共享校验规则，托管启动只使用已保存的参数。默认 `start`，保留 `-h/--help`、子命令帮助、`version/-V/--version`、`doctor`、`autostart`、`--` 分隔、重复选项和错误退出码。覆盖 `--port`、`--no-open`、`--lan`、`--lan-password`、`--session-ttl`、`--allowed-host`、`--workspace`、`--allow-external-files`，以及 `CODEXLY_PORT`、`CODEXLY_LAN_PASSWORD`、`CODEXLY_SESSION_TTL`、`CODEXLY_ALLOWED_HOSTS`、`CODEXLY_WORKSPACE`。保留显式参数覆盖环境默认值、可重复项和互斥检查。兼容显式密码参数但不重复拼装或回显，禁止把 LAN 凭据写入日志、登录项命令行、Agent 或更新子进程环境。
5. 本机默认 `127.0.0.1:3210`，遇占用递增，LAN 列出实际地址且不自动打开浏览器。保留随机配对码和固定密码的显示区别。`doctor` 输出启动环境、已启用且已安装的精选 Agent 握手、数据库可写性、迁移版本、完整性及真实 PRAGMA。复用宿主连接逻辑做短时探测，禁止创建任务或发送 prompt。保留[诊断 v1](../../packages/protocol/src/diagnostics.ts)的 `runtime.nodeVersion` 字符串，记录启动器版本，直接原生启动且无记录时明确为 `unknown`。不通过执行 Node 脚本补字段。

### 登录启动和更新

- [自启动管理](../../crates/web-server/src/autostart/mod.rs)由 Web 原生程序执行，保留 `enable`、`status`、`credentials`、`logs`、`restart`、`disable`、`repair`、`--now` 以及内部 `run --config`。仅稳定全局安装可登记。保留私有配置、PATH 快照、固定配对密码、状态、日志轮转、单实例、防重复登记、控制端点认证和失败恢复。托管启动不继承外部 `CODEXLY_*` 对监听和授权的覆盖。
- 读取旧 v1 配置，保留登记路径、主目录、平台目标及选项。macOS LaunchAgent、Ubuntu systemd 用户服务改为执行原生入口。Windows 用[无控制台的 Rust 入口](../../crates/web-server/windows_login.rs)承接计划任务，保留普通用户登录、隐藏窗口、等待服务退出及原退出码。旧 `--autostart <node> <cli> autostart run --config …` 仅按旧格式读取并验证私有配置路径，绝不执行传入的 Node 或脚本。校验并原子替换登记，失败恢复旧配置和登记，路径变化可用 `repair --now` 修复。保留 [v1 配置与权限规则](../user/web-autostart.zh-CN.md)。
- [启动检查](../../crates/web-server/src/entry.rs)、[独立更新进程](../../crates/web-server/src/package_update.rs)和 [Web 更新接口](../../crates/web-server/src/updates.rs)使用同一个 [Rust 版本检查模块](../../crates/web-server/src/update_registry.rs)。Web 查询直接访问 Registry，CLI 和 Web 通过同一 Rust 更新进程重新核验安装前缀与目标版本。更新进程在临时目录中用 npm 打包旧版和同版 ACP 宿主，验收新包后离线替换，启动探测失败时从本地备份回滚。只有带发行标记的构建在非托管启动时才自动检查。检查失败继续启动，交互式确认默认拒绝，成功后带原参数重启一次。保留更新日志、镜像回退、超时、进度、同一检查复用、并发安装互斥、`restart-required` 和错误码。桌面继续用 [Tauri 签名更新](https://v2.tauri.app/plugin/updater/)。
- 更新校验和编排全部在 Rust。复用当前语义，目标版本须高于本地且不高于核实的最新版本。仅在实际 npm 安装管理动作调用外部 npm，限定包名、目标版本、当前全局前缀、参数和授权方式，不接受远端提供的命令或路径。区分 npx 临时安装与全局安装，禁止误改另一套 Node 前缀。先缓存并验证原主包与当前平台宿主、下载并验证新包，再开始替换。使用安装目录外的短时 Rust 更新进程执行替换和回滚，浏览器断开不取消已开始的替换。Windows 须先验证[正在使用的文件限制](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-deletefilew)，若需退出后替换，先安全收尾并记录可恢复进度。不能结束其他用户任务来取得文件锁。
- 新进程须验证同版宿主、静态资源和启动就绪，失败回滚原包与登记。回滚失败保留备份并报告不可重试的 `UPDATE_ROLLBACK_FAILED`，备份路径只写入服务器终端。更新器只回滚程序，不自动恢复旧数据库。分别验证旧 JS 更新器升级到 Rust 版，以及 Rust 版后续自更新。

## ACP 宿主的迁移契约

以 [ACP 官方 Rust SDK](https://github.com/agentclientprotocol/rust-sdk) 的 [v1 客户端](https://docs.rs/agent-client-protocol/latest/agent_client_protocol/)为首选。锁定经互操作测试的版本和最小 [Cargo features](https://docs.rs/crate/agent-client-protocol/latest/features)。当前实现使用 TS SDK 的 unstable 入口，协议号相同不能证明类型和行为相同。先用真实握手样本验证字段保真、通知顺序、交互请求与背压，尤其是游标、fork、rewind、额度和厂商扩展。稳定 API 覆盖不到的已用字段只在宿主边界使用同一连接的扩展接口补齐。若 SDK 丢弃必须字段或不能实现安全取消，则阻止切换，评估其底层消息接口，禁止另起一套并行客户端或留 TS 兜底。本轮固定 v1。

### Agent 目录、安装与身份

| 责任               | 必须保留                                                                                                                                                                                                                        | 关键验证                                                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 精选目录           | [现有快照及别名](../../packages/provider-acp/src/agent-registry.ts)、本地发现、手工注册、启停、移除标记、旧 Antigravity 迁移。保留 `codex`、`claude`、`acp-*` 身份和已绑定任务                                                  | 本机 CLI 和托管适配器同时存在、无网络、路径含空格、禁用再启用、移除不删外部安装和历史。按 [Registry 格式](https://github.com/agentclientprotocol/registry/blob/main/FORMAT.md)读取快照，不把所有快照条目开放给 UI |
| 安装和修复         | [安装器](../../packages/provider-acp/src/agent-installer.ts)的 npm、uvx、平台归档、镜像、下载进度、空闲超时、摘要、解包边界、可执行校验和原子发布。私有 revision 目录与锁，已启用的旧托管版本后台顺序准备，按主程序启动时间切换 | 跨端抢装、下载取消、磁盘满、错误架构、损坏归档、Windows 命令入口、登录 shell PATH，失败后继续用上次完整版本。只由所选 Agent 请求对应运行时                                                                        |
| 登录和配置         | 探测认证方法、标准和扩展状态通知、退出、URL/表单、模型刷新、默认值、按模型预览、凭据摘要绑定的脱敏快照、原厂账号与自定义供应商路由、旧配置只读映射                                                                              | 切换账号或 API 时旧缓存不可复用。区分未登录、不可用、用户取消和过期。旧任务沿用原会话，不能因路由变化静默新建                                                                                                     |
| 额度和上下文       | 识别 [协议额度](../../packages/provider-acp/src/protocol-quota.ts)、厂商投影和 `_codexly/account/quota` 只读扩展。保留多窗口、重置时间、仅日期、时区、工作时段和未知值。上下文占用独立展示                                      | 原厂账号、API Key、网关、无限额度、部分窗口、手动刷新、缺失能力。不能用上下文百分比推算账号余额                                                                                                                   |
| 原生指令与辅助生成 | 保留跨 Agent 指令预览、版本校验、原子写入和失败回滚。任务自动标题、提示词优化和 Git 提交信息使用独立后台会话                                                                                                                    | 普通默认值不修改厂商文件。后台会话在发送前登记且不混入侧栏/历史导入。手动改名、归档和删除优先于晚到标题                                                                                                           |

按基线分别做真实 Agent 验收，不要求 Agent 改语言。

- **Codex** 保留适配器与固定 CLI 版本配对、平台依赖完整性、会话路由与隔离目录、按需修复 rollout 引用、图片恢复、账号刷新及重启回放。将 [node:sqlite 的受限读取](../../packages/provider-acp/src/codex-rollout-path.ts)替换为 Rust 只读访问，未知索引结构不得升级厂商库。原生分支点缺失须明确报错。
- **Claude** 保留原厂与自定义供应商配置、认证、权限模式、推理和历史兼容。覆盖安装归档和 npm 分发路径、无凭据、恢复与多轮审批。
- **Google Antigravity** 保留 `agy acp` 和托管参数差异、旧记录转换、有时限的临时会话登录探测、账号层级、历史消息修复与探测清理。握手成功不能推断已登录。
- **CodeFree O** 保留独立 `@bryanhu/codefree-o-acp`、浏览器授权和 `_codefree/refreshModel`。其 `codefree-o serve`、本机环回连接及 MCP 会话隔离仍归适配器所有。开发构建显式选用本地 tarball，正式构建读取独立包固定版本。另测已注册的第三方 Agent 及缺少可选能力的最小 v1 实现。

### 一次会话如何执行

1. **定位**。从应用目录读取项目、任务和原厂会话绑定。按入口授权校验项目根、临时目录及 worktree。只在 Agent 声明支持时合并已记录与本次允许的 `additionalDirectories`。通用会话保持 `mcpServers: []`，保留当前 MCP 状态、重试和交互请求的能力边界，无新增管理中心。[会话建立与附加目录](https://agentclientprotocol.com/protocol/v1/session-setup)规定了这些字段的协商条件。
2. **绑定**。首次执行先持久化冻结的设置和初始化阶段，按配置创建原生会话，记录会话绑定和应用配置的结果。崩溃后用已有日志恢复，未确定绑定前禁止创建替代会话。区分 `session/list` 的发现、`load` 的历史重放、`resume` 的续聊、`close` 的释放与 `delete` 的永久删除。保留不支持 close 的暖绑定和容量回收。按[配置协议](https://agentclientprotocol.com/protocol/v1/session-config-options)保留选项 ID、类型、顺序、布尔值及旧 modes 回退。
3. **执行**。校验消息、图片、文件、资源链接、目录、文本附件和模型能力。流式投影可见回答、推理摘要、命令、工具进度、文件差异、计划、用量、通知、压缩、命令列表、会话标题与配置。工具详情溢出按原格式落盘、按需读取。保留 [子 Agent](https://agentclientprotocol.com/protocol/v1/subagents)独立会话归属、后台活动与取消、AIR 通知兼容，不能将子会话正文重复写入主时间线。
4. **交互和中断**。保持原始 `optionId`、项目、任务、会话、请求与回合身份，处理审批、异步问题、登录和聊天中的 [elicitation](https://agentclientprotocol.com/protocol/v1/elicitation)。多端竞争回复只接受一次。主动中断发送 `session/cancel`，结束待审批并处理合法迟到更新。沿用 [5 秒宽限](../../packages/provider-acp/src/connection-cancellation.ts)，本地显示中断后仍隔离未收敛会话。[ACP 回合规范](https://agentclientprotocol.com/protocol/v1/prompt-turn)要求区分取消通知和最终响应。取消读取、停止等待、撤销发送与确认未提交必须分开处理。
5. **分支与接续**。仅从已完成的非后台助手回复派生。保留游标定位、原生 fork、临时快照校准和显式错误。允许接续时保留短上下文内联、长上下文摘录与完整 Markdown 附件，共享 50 MiB 额度。末轮回退核对期望回合、游标和协商方式对应的确认，结果不明时不重发。Agent 主动回退后重新同步，失败保留本地记录。
6. **能力限制**。保留[公共能力声明](../../packages/protocol/src/acp-capabilities.ts)和按会话协商的区别。直接引导、队列引导、目标暂停/恢复/清除只在相应扩展可用时开放。默认不启用通用引导、目标、旧技能市场、审查、压缩或反馈上传。保留 Agent 自己公布的斜杠命令。客户端未实现的 `fs/*` 和 `terminal/*` 不声明，桌面项目终端独立运行。

## 数据和副作用

### 合并数据库初始化

新版主库使用 `~/.codexly/state-v2.sqlite3`，原 `state.sqlite3` 留给旧版，Windows 使用用户主目录下的同名路径。`CODEX_HOME` 仅用于发现遗留应用数据和 Agent 自身配置。Web 与桌面各进程按规范化路径共享本进程的 `LocalCatalog` 连接。两端都必须能作为首次启动者，不允许依赖用户先运行 Web CLI。

阶段 1 已将[目录合并和只读快照](../../crates/service/src/app_data_migration.rs)、[版本升级和设置修复](../../crates/service/src/sqlite_migrations.rs)移至共享 service。Web 和桌面在迁移前取得 `.acp-owner` 共享锁并持有到退出，与旧版独占锁互斥，避免两个数据库的调度器同时领取计划。新版通过 `.acp-owner-rust-v1-db2` 选主，使用独立的 `.acp-endpoint-rust-v1-db2`。首次建库读取旧库的已提交快照，只在 `state-v2.sqlite3` 上升级。首次申请资源租约时按需创建 `state.sqlite3` 和 `acp_storage_locks` 表，后续始终在同一张表上领取和释放。旧库仍登记的上传目录只清理新版过期记录，保留原文件。两库没有增量同步，回退旧版看不到新版写入。文件目录仍共享，切换时需核对队列和计划。

Web 启动时由 Rust 服务直接执行迁移。CLI 通过 `--doctor-storage` 诊断实际业务连接。SQLite Worker 仅构建到 `.test-dist`，与 `better-sqlite3` 一起供测试和回放使用。[原生表初始化](../../crates/service/src/local_catalog/mod.rs)在启动锁内执行，表、回填、视图和变更触发器在同一事务提交。业务连接重新打开已升级数据库时跳过建表。

[迁移测试](../../crates/service/src/app_data_migration_tests.rs)覆盖活动旧宿主、WAL 快照、硬链接、只读连接、SQLite 页数耗尽和失败重试。[跨进程测试](../../crates/web-server/tests/storage_startup.rs)组合 Web 原生诊断进程与桌面使用的共享存储入口，覆盖两种先后顺序和并发启动。macOS 本机另用临时库验证 v1–35 升级、迁移中途强制终止和切回旧版。尚未在 Windows、Linux 或完整 Tauri 窗口中重复这些实验。以下为存储迁移约束。

1. **识别与互斥**。平台适配层提供已解析的 home、旧桌面应用目录与旧 Web 路径。服务库按真实路径去重 `$CODEX_HOME/codexly`、`~/.codex/codexly` 和各平台 `com.codexly.desktop` 目录。使用 `state-v2.sqlite3.startup-lock` 的 SQLite 写事务协调首次初始化，独立于会话选主、旧调度锁及存储租约。统一锁顺序，启动锁内不等待 Agent、网络或其他端的业务响应。检测未知未来版本、不可写、结构冲突和损坏后停止写入，绝不创建空库覆盖原库。
2. **可恢复快照**。只在需要升级数据时做备份。用 [SQLite Backup API](https://www.sqlite.org/backup.html) 或现有 [VACUUM INTO](https://www.sqlite.org/lang_vacuum.html)读取已提交状态。禁止运行中只复制主文件而丢掉 [WAL](https://www.sqlite.org/wal.html)。涉及 JSON、队列或历史文件的格式迁移必须先阻止并发写入，记录对应文件代际、大小和校验值，私有暂存后再原子发布。当前版本正常重启不全量复制用户数据。
3. **按库形态升级**。[共享迁移资源](../../packages/protocol/src/sqlite-migrations.json)记录 v1 至 v35 的 SQL、版本和名称。保留 `schema_migrations`，逐项核对记录和实际列、索引、触发器。复用 [目录 SQL](../../packages/protocol/src/local-catalog-schema.json) 与 [导入 SQL](../../packages/protocol/src/app-storage-migration.json)。桌面独有表不能作为已完成 Web 迁移的证据，空库也必须建齐 settings、todos 和 questions。迁移中出现同名表时先校验结构和既有数据，不能跳过未完成的数据变换。
4. **保留历史语义**。每个版本的 DDL、回填及版本记录按[事务](https://www.sqlite.org/lang_transaction.html)一起提交。覆盖 v13 保留列、v14 项目身份、v15 来源状态与 v16 重试、v22–25 无 `execution_json` 队列、v26 增列、v27 提交、v28 待办、v29 异步问题、v30 目录、v31–35 配置/投影和提示词。保留 [v34 外键投影与清理触发器](../../packages/protocol/src/sqlite-migrations.json)、[全局列兼容修复](../../crates/service/src/sqlite_migrations.rs)、项目 ID 重映射、迁移标记、旧设置、队列附件及应用文件。导入按来源记账，重启不得复活已删除的任务。
5. **完成后开放业务**。每个业务连接显式配置 WAL、外键、5 秒 busy timeout，沿用现有 Rust 的 `synchronous=FULL`。[doctor](../../crates/web-server/src/doctor.rs) 校验真实业务连接返回的配置。升级验证 [integrity_check 和 foreign_key_check](https://www.sqlite.org/pragma.html#pragma_foreign_key_check)、主外键映射、各表数量及合法去重差异、历史指纹、附件引用和重复启动。中断后从已提交点继续，源目录保留。
6. **低占用**。同步 SQLite 与有界文件工作在 [Tokio 阻塞池](https://docs.rs/tokio/latest/tokio/task/fn.spawn_blocking.html)执行，在排队前限制并发。已开始的阻塞工作仍需等待结束或协作取消，释放锁必须晚于写入完成。长时会话使用异步任务。沿用[目录触发器](../../crates/service/src/local_catalog/changes.rs)在同一事务记录资源 ID，每进程一个观察者、350 ms 合并、最多 1,024 次变更。序号缺口或任务与队列范围超过 128 时重读列表，不重建正在输出的聊天。

### 历史、附件与可回放性

- 原厂会话由 Agent 管理，应用目录决定任务 ID、引擎、标题、归属、绑定、置顶、归档及运行状态。保留 `engines/acp/` 下的注册记录、私有运行时、settings、冷启动快照、`session-initialization`、历史、旧队列和附件。历史文件写入和回收按 [SQLite 存储租约](../../crates/service/src/local_catalog/acp_storage_locks.rs)核对 owner。只有确认旧进程退出才能回收，超时或状态不明一律报忙。
- [历史头与正文](../../packages/provider-acp/src/history.ts)兼容旧裸回合与 v2 包络、JSONL 字节偏移、当前和前代游标、`incomplete`、`turnPending`、`recent`、分支标记及缺省字段。单条记录和整页共用 4 MiB 读取预算，每页最多 20 回合。回放匹配同时检查位置与[内容指纹](../../packages/provider-acp/src/replay-anchor.ts)。同一段内容出现两次不能合并。逐回合等待写盘，成功后再切换代际，损坏和过期游标显式处理。
- 升级前冻结含中文、emoji、换行、空值、浮点数和不同键序的字节样本。单独验证 JS `JSON.stringify` 对历史回执、回放锚点、配置摘要和提交指纹的序列化。Rust 默认对象顺序、数值格式和字符串字节数可能不同。对旧摘要必须复现原字节语义或按已知格式验证旧值，禁止直接重排历史 JSON 后判断为新消息。
- [重启回归](../../packages/provider-acp/src/provider-lifecycle.test.ts)要覆盖 Codex 发送后尚未持久化、完整落盘、失败、旧缓存没有标记和仅能 resume。按已有修复判据决定是否 load，只有历史完整时清理待提交标记。恢复不重发问题，不因新回合掩盖旧缺口。历史检索、导出、回放和新回合同时进行时禁止淘汰仍在读取的文件。
- 共用 256 MiB 可淘汰正文目标。只回收已确认能 load 的闲置历史，保留不可重放、能力未知、仅能 resume 的记录、原厂目录和用户独有附件。[缓存策略](../../packages/provider-acp/src/history-cache.ts)允许在租约保护下短暂超额。冷加载与导出按页处理，禁止一次读取全部会话。
- [上传](../../crates/web-server/src/attachments.rs)继续分块接收、校验媒体类型、大小、项目和来源，使用私有临时目录。Web 临时引用 30 分钟过期，待办引用仍有效，旧共享附件不能越权删除。计划、队列和历史使用各自副本或既有引用，回收先复核引用和提交状态。保留旧待办 BLOB、历史附件导出、下载名称与字节、任务删除清理、失败后补偿。
- 将 [图片预览](../../packages/provider-acp/src/image-preview.ts)、历史附件 Worker 与 [路径及清单解析](../../packages/provider-acp/src/managed-codex-runtime.ts)的 Bun/Node 依赖一并迁走。保持像素限制、方向、无损优先、逐级缩小、预览预算和原图可取。核对预览尺寸、可读性与原文件摘要，不能要求不同编码器产生相同预览字节。

### 重试、队列和计划

HTTP 回执、持久提交记录和 Agent 实际执行是三类不同证据。外部 Agent 接受后可能在回执前断线。此时只能报告未确定，不能承诺外部副作用恰好一次。

| 入口                                                        | 约束                                                                                                                                                                                                      | 必测最终结果                                                                                                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 写入                                                   | 只在现有幂等路由要求 `Idempotency-Key`，鉴权先于查表。按方法、有效目标与 key 合并并发，等价 JSON 对象键序复用，数组有序，建任务忽略无关查询参数，工作区目标参数保留                                       | 同键不同内容返回 409。相同请求复用成功状态与正文。维持 10 分钟、1,000 条进程内上限及 503 容量错误。上传、文件保存等独立协议不套用通用 JSON 规则                                           |
| 直接发送、引导、异步回答                                    | 沿用[提交账本](../../crates/service/src/local_catalog/acp_submissions.rs)和对应业务记录。先原子预留身份，再离开事务执行。成功存回执，只有确认未投递才释放。修正配置的恢复键在同一事务核对原键、任务和状态 | 同时从两端发送、写入后断线、响应丢失、崩溃后重试都不能重复投递。`SUBMISSION_OUTCOME_UNKNOWN` 保持占用。辅助生成断开可取消，已产生副作用的写入继续收尾                                     |
| [持久队列](../../crates/service/src/local_catalog/queue.rs) | 首读合并旧 `task_queue` 与桌面 `engines/acp/queues`，验证格式和归属，写事务重查，按记录及用户消息身份去重，冲突保留原始数据。空队列留导入标记                                                             | 编辑中的前项必须阻止越过。自动续发只选队首，手动领取须核对顺序、状态、正文、附件和其他占用。复原编辑、保存、移动、重排、删除、重启，以及 `starting` 未知与 `started` 仅清理分别测试       |
| [ACP 计划](../../crates/service/src/acp_plan_scheduler.rs)  | 固定来源 web / desktop，共享实现并按来源隔离。保留 RRULE 固定 UTC+8、UNTIL 绝对时间、最小间隔、定义与状态双修订、分页索引和独立分块资源                                                                   | 先恢复未决再扫描到期项。只有从 `claimed` 原子转为 `unknown` 的持有者可发送。确认后先保存完成意图、再清副本、再写 `started/failed`。未知时暂停。立即运行保留定时游标，重启只补收尾，不重发 |

计划回归复用[发现时间](../../tests/fixtures/acp-plan-discovery-times.json)、[有效定义](../../tests/fixtures/acp-scheduled-plan-definition.json)、[非法定义](../../tests/fixtures/acp-scheduled-plan-invalid.json)和[旧数据](../../tests/fixtures/acp-rollback-v0.53.0.json)，增加时钟跳变、跨日、两实例抢占与每个持久化边界断电样本。旧非 ACP 定时任务不自动转成新计划。

## 端到端能力验收

[接口清单](./rust-backend-inventory.md)中的 260 组 Web 方法与路径、100 个生产 Tauri 命令、76 个内部宿主方法、19 个反向目录操作和 30 个共享事件分支分别验收。一个入口可能包含多个操作，部分入口按能力拒绝。每项记录调用方、正反例、预期输出、落盘差异、外部调用次数、恢复结果与对应测试。下表补充不能从接口数量推导出的用户行为。

| 链路             | 验收场景                                                                                                                                                                                                                                                                                  |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地、LAN 和代理 | 未配对 API 仅放行原有健康、访问状态和配对入口。拒绝不合法 Host、来源、跨站写入及 WS 升级。保留配对频控、HttpOnly/SameSite、固定 TTL、过期/登出/容量淘汰即时撤销订阅。可信 LAN 的 HTTP 风险不变，域名白名单不能替代配对或加密                                                              |
| 项目和临时任务   | 添加、选目录、创建、重名、排序、重命名、重新关联、隐藏后恢复、永久移除应用记录。两种移除都保留磁盘项目。重新关联只迁移旧根下的工作目录，保留项目外工作树与任务顺序。切换临时根后授权的旧任务沿用旧目录。验证真实路径别名、大小写、UNC、中文和空格、项目忙和工作树失效                     |
| 会话与多端       | 新建、续聊、分支、跨 Agent 接续、重试、中断、审批、异步问答、后台活动、首条预览与自动标题、置顶、归档/恢复、批量删除及部分失败。删除原生会话先查能力和结果。四分屏、任务看板、完成列表、未读终态与延迟确认不相互覆盖                                                                      |
| 搜索和工作台     | 标题、历史、项目文件、归档与引擎筛选，游标与命中项定位，单引擎失败仍保留其他结果。取消冷搜索后回收连接。消息导出、草稿恢复、排队消息回到输入框、Markdown 表格、差异和工具详情保持可用                                                                                                     |
| 偏好和资源       | 全局/项目/任务设置、联合写入回滚、默认值覆盖、常用提示词、项目待办版本冲突和导入、应用指令与生成配置、壁纸、宠物资源、更新进度。保留 Web 专有入口与桌面特有能力差别                                                                                                                       |
| 文件和 Git       | 文件树、搜索与停止、源码分页、文本编码与换行、外部修改冲突 409、不覆盖原文、创建/改名/删除、系统打开、拖放与附件。图片条件请求、PDF 签名和 Range、弱网重试。Git 状态、历史、提交文件与差异、建/切分支、worktree 与任务启动、丢弃、提交、远端连接和推送，执行前重验快照                    |
| 文件授权         | 本机未限定工作区且无额外代理域名时保留项目外普通文件能力。LAN 默认限授权根，仅显式 `--lan --allow-external-files` 放开文件内容且与 workspace 互斥。保留桌面本地选择。覆盖相对路径、绝对路径、链接与父目录跳转、受保护 Git 目录。放开内容不能扩大远程应用启动、文件树、变更路径或 Git 权限 |
| 诊断与桌面专属   | Web 诊断 ZIP 脱敏、限量、会话绑定、五分钟单次下载，桌面保留导出选择与崩溃记录。主窗/文件窗/宠物窗权限分离，托盘与后台退出、登录启动、通知、快捷操作、独立文件窗、终端创建/输入/调整/ACK/关闭/重载回收、自动更新与签名安装                                                                 |
| 兼容与负例       | [compat.rs](../../crates/web-server/src/compat.rs) 中旧账号、引擎设置及历史压缩保留参数校验、502/503 和重试语义。6 组关闭的旧定时接口在授权后仍为 404。计划预览、事件、Agent 原生命令及按协商开放的扩展不得随旧入口一起删除                                                               |

## 性能与故障验收

以相同平台、Release 构建、隔离数据副本和固定 Agent 回放比较基线与候选。分别测本机 Web、移动浏览器、桌面独立、Web 与桌面同时打开。冷启动与热启动分开，记录样本量、硬件、系统、WebView 版本和重复运行波动。报告各进程及合计的 RSS、空闲 CPU、启动至可用、首个事件、首个可见字符、增量到 React 提交和下一帧的 P50/P95、传输字节、帧数、合并率、排队峰值、取消延迟、数据库等待及退出后遗留进程。Agent 与 npm 外部工具单列。

| 位置       | 迁移约束与测量                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主       | 本机与转发共用 32 个一般请求名额，另留 4 个控制请求名额。最多 64 个反向目录请求。单帧含换行最多 8 MiB。积压达到 4 MiB 或 2,048 帧时，正文和普通目录请求等待写端释放空间。控制回执、审批通知和写锁释放可继续入队，达到 8 MiB 或 3,072 帧时也等待。已响应的回合和快照修复按会话容量另计。按序批量写出已就绪的帧，立即刷新。Web 和桌面使用[共享传输校验](../../crates/service/src/acp_transport.rs)，跨进程套接字仍有独立的 32 MiB 预算。保留按需创建、128 个项目运行时及每连接 64 会话的现有容量行为，达到上限返回原错误。压测碎片帧、截断、双向管道写满、慢消费者及宿主退出后子进程仍持有管道 |
| 增量       | [Web 事件流](../../crates/service/src/events.rs)按项目保留至多 16,384 条或 4 MiB。单帧最多 64 个事件且不超过 512 KiB，合并只限相邻同类和同一目标。审批、工具边界、终态、快照不得被越过。WS 30 秒心跳，断线校验会话与序号，缺口、换代和超窗走快照。桌面保留 ACK、背压和重载清理                                                                                                                                                                                                                                                                                                               |
| 大数据     | 大型指定 JSON 读取保留 gzip/zstd 协商、静态 Brotli/gzip、缓存控制、SPA 回退。认证、下载与实时事件不走通用 JSON 压缩。文件分块、索引预算、取消搜寻、历史搜索四路并发及单引擎失败隔离保持原约束                                                                                                                                                                                                                                                                                                                                                                                                |
| 前端与移动 | 单窗 1,000 回合、四屏各 250 回合、手机 250 回合、120 批增量、开关三轮。无关历史读取和关闭后的 UI 订阅归零。手机锁屏两分钟、网络切换、后台恢复、弱网上传、断线重连、多标签同时审批，核对编号正文、附件、最后事件和唯一提交                                                                                                                                                                                                                                                                                                                                                                    |

沿用[性能预算](../../tests/performance-budgets.json)和[复测口径](../operations/performance-baseline.md)。例如现有预算文件定义服务发布 10 万事件、客户端重放 5 万事件各 1,500 ms，慢 WS 1 万条分发 500 ms，50 MiB 附件 8 秒。先核对每项测量对象是否仍覆盖真实链路。JS 堆预算不能替代 Rust RSS。缺少真实测量的项在切换前补基线，确认没有可重复的性能退化。不能通过缩短历史、移除校验或丢增量满足指标。

## 实施顺序与退出条件

开发期保留可复现的旧版本构建和脱敏样本，按领域对比。**同一业务在任何已发布版本中只有一个执行者。** 不向同一用户目录双写，不向真实 Agent 镜像提示词，不发布 TS/Rust 动态切换或失败回退开关。只在隔离测试中让旧版和候选分别处理等价输入。

| 阶段         | 要交付的改动                                                                                                                                                                                           | 合并或切换条件                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 固定契约   | 将[接口清单](./rust-backend-inventory.md)转为可重复执行的用例，补 3 个新增入口、83 组临时路径和桌面子操作。采集旧库、会话、事件、更新、CLI 和性能基线。先做 SDK 互操作、Windows 更新与旧登录项启动验证 | 每个入口有预期成功或拒绝结果及可追溯的验证方式。关键扩展、回放、取消和旧版本互斥都得到验证后再扩大迁移                                                          |
| 1 存储统一   | 在 `service` 合并目录导入、v1–35、原生增量表、设置修复、doctor 查询。桌面和 Web 均使用同一启动入口。Web CLI 移除开库路径                                                                               | 旧库、空库、桌面先启动、Web 先启动、两端并发、只读、磁盘满和中断重启通过。删除生产 Worker、JS 仓储和 `better-sqlite3` 运行时依赖                                |
| 2 Web 原生化 | 接管命令、LAN、自动更新、自启动与故障恢复。Rust 生成公共能力和诊断。既有宿主先作为未迁移整体保留，CLI 对其只用私有协议                                                                                 | 打包后 npm/npx 两入口、各系统登录项、更新与回滚、移除依赖后启动实测。删除 `src/cli-command*` 等对应业务实现及 `package-update-command.js`。薄入口无 JS 业务依赖 |
| 3 Rust 宿主  | 先完成双向协议、目录安装、连接与身份，再完成会话、扩展、事件、历史附件、交付队列和辅助生成。在迁移分支用固定样本对照旧宿主                                                                             | 76 个方法和 19 个反向操作含拒绝语义逐项核对。真实 Agent 与模拟故障均通过，重启、旧格式、选主及性能通过后，两端在同一变更中替换宿主并删除 TS 执行实现            |
| 4 发布验证   | 验证五个 Web 目标、四个桌面目标、外部适配器独立发包、旧版本升级及回滚。同步维护文档和用户运行要求                                                                                                      | 主包/平台包与桌面安装物来自同一提交，所有必测证据齐全。先发候选并从 Registry 实装，满足下述条件才发布稳定版                                                     |

阶段 1 和 2 若尚有未迁移的 TS 调用方，先让调用方通过同一原生入口获取结果。[doctor](../../crates/web-server/src/doctor.rs) 通过[现有宿主](../../crates/acp-host/src/main.rs)的私有 `--doctor` 入口逐个握手已启用且已安装的精选 Agent，[跨进程测试](../../tests/rust-doctor.test.ts)验证只发送初始化请求。不能用 `agents.progress` 代替协议握手。若阶段 2 时 Rust 宿主的探测入口尚未完成，将阶段 2 和 3 合并交付，避免在 CLI 中再写一套 ACP 客户端。每阶段删除对应的旧实现后才算完成。保留旧版 Git 提交、发布包、隔离夹具和行为样本供比对。

### 需要同步修改的工程入口

- **编译和分发**。调整 [根脚本](../../package.json)、[tsup](../../tsup.config.ts)、[pnpm workspace](../../pnpm-workspace.yaml)、锁文件、[宿主构建](../../tools/build-acp-host.mjs)、[资源清单](../../tools/build-acp-runtime.mjs)、`tools/acp-runtime-layout.mjs`、`build-desktop-runtime.mjs`、`stage-web-{server,acp}.mjs`、`verify-{package,web-acp}.mjs`、`test-acp-host.mjs`。替换对 Bun、旧许可证、JS Worker 以及 `.test-dist/acp.js` 的强制检查，保留协议、版本、摘要、权限和实际启动验证。原生版本及发行标志来自联合发布元数据，不能把 crate 的 `0.1.0` 当作产品版本。
- **工程引用**。逐个清理 `src` 中的业务命令、`packages/server`、`packages/provider-acp` 与 `packages/core` 内的生产代码。先迁出快照、共享协议、旧库资源和测试夹具。核对 `tsconfig*.json`、包 exports、依赖规则、Knip、Vitest 别名、覆盖率、源码检查与锁文件。前端、独立 CodeFree O 包仍需要的 SDK、TS 依赖或类型须保留。
- **测试和开发**。将 [createRustWebServer](../../src/rust-web-server.ts)及 [replay-dev](../../tools/replay-dev.mjs)改为只编排隔离进程、测试数据和外部假 Agent。`tools/prepare-e2e.mjs`、Vite 代理、Web Playwright、桌面 WebView 和打包测试不再调用旧 JS 仓储建库。测试用脚本注入、回放路径及取消探针只能进入测试构建。宿主本身的验收必须经过真实 Rust 宿主。
- **桌面和流水线**。同步 `desktop/src-tauri` 内资源解析、侧载宿主、关于页版本、Windows 安装钩子及更新检查。核对 [CI](../../.github/workflows/ci.yml)、[桌面质量](../../.github/workflows/desktop-quality.yml)、[WebView](../../.github/workflows/desktop-webview.yml)和[联合发布](../../.github/workflows/release.yml)。将原依赖 TS 内部函数的发布安装测试改为调用打包后的 Rust 宿主，保持 CodeFree O 独立的 tarball 与 Registry 双路径。
- **资料**。切换时同步 [开发说明](../../CONTRIBUTING.md)、[用户 Web 指南](../user/web.md)及英文版、自启动指南、ACP 审计、目录说明、调度说明、[发布手册](../operations/releasing.md)和[迁移验收](../operations/migration-acceptance.md)。只在行为已切换后修改面向用户的运行要求。

### 验证和发布

| 验证层     | 可复用入口及必须补的证据                                                                                                                                                                                                                                                                                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单元与契约 | `cargo test --locked --manifest-path crates/Cargo.toml`，补共享校验、错误分类、路径、日期、回执、权限和事件样本。将原 `connection-v1`、`provider-lifecycle`、`session-rewind`、`provider-subagents`、`host-queue` 等关键断言移入 Rust 或跨进程用例                                                                                                                                                   |
| 迁移与故障 | 复用 [旧队列](../../src/rust-queue-upgrade.test.ts)、[跨版本导入](../../src/rust-migration.test.ts)、[宿主传输](../../src/rust-acp-transport.test.ts)、[Web 集成](../../src/rust-web-server.test.ts)及[桌面合库](../../crates/service/src/app_data_migration_tests.rs)。用真实 SQLite、临时 HOME、独立工作树和固定时钟。在预留前后、Agent 接受后、落盘前后、ACK 前后中断，核对最终数据和外部执行记录 |
| 跨端       | [模拟 Agent](../../tests/fixtures/fake-acp-agent.mjs)提供可重复的协议流。[传输故障夹具](../../src/rust-acp-transport.test.ts)只用于传输故障。补真实 Web + Tauri 同时运行，分别由 Web 和桌面先持锁，旧版与新版交叉启动，比较快照、序号、审批、发送和接管。两个 Web 进程不能代替此项                                                                                                                   |
| 界面和资源 | `pnpm test:e2e`、`pnpm test:performance`、`pnpm test:performance:browser`，桌面执行 `pnpm --dir desktop check` 和现有 WebView 作业。覆盖 Chromium、Firefox、WebKit、真实手机及三种桌面 WebView。检查原生窗口授权、终端和无障碍交互                                                                                                                                                                   |
| 安装物     | 运行更新后的 `pnpm test:acp-host`、`pnpm package:check`、`pnpm check` 和桌面安装测试。检查实际 npm tarball、依赖树、二进制构建来源与运行进程。全局安装、npx、缺包、坏包、权限、路径、自动更新、断网、回滚、卸载重装都要测                                                                                                                                                                            |

**运行时验收**要从冷启动一直观察到退出。除启动器与外部包管理动作外，Codexly 的进程树不能运行自有 JS/TS、内嵌 Bun 或 Node 业务代码。单独运行原生程序和已打包桌面，在没有 Node/Bun 的环境验证本地操作及纯原生测试 Agent。再验证需要 Node、uv 或其他运行时的 Agent 能独立报告依赖并正常工作。检查安装物中没有后端 JS 分块、旧 Worker、脚本注入入口和打包的测试依赖。浏览器 JS、独立 Agent/MCP 和构建测试工具分别核对归属。

发布顺序遵循[现有联合发布流程](../operations/releasing.md)。先验证独立 CodeFree O 包，再构建并验证各平台宿主、Web 原生程序和桌面安装包。用同一提交与版本生成归档，沿用 [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)。先发五个宿主包，确认 Registry 可安装，再发依赖精确版本的主包。桌面验收包含 macOS 两种架构的安装和签名、Windows NSIS 与便携 ZIP、Ubuntu DEB 和 AppImage。便携版维持原有更新边界。

**只要有功能缺失、权限扩大、历史损坏、重复执行、关键性能退化，或有必测平台尚未验证，就停止稳定版发布。** 保留上一组可用的主包、宿主及桌面安装物。出现故障先停止新写入和计划领取，保全现场，核对未决回执。旧版本能读取候选新增数据时可退回已验证的一组程序。不能安全读取时优先前向修复，恢复备份前须保全升级后新增的数据并完成核对。禁止自动覆盖用户数据、重放未知请求或在运行时重新启用旧后端。
