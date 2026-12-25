# Rust Web Server 迁移记录

Web 和移动端唯一的 HTTP / WebSocket 服务是 Rust 可执行文件。桌面通过 Tauri IPC 调用相同的 Rust 服务库。Fastify 服务入口、路由、测试注入层、插件和锁文件依赖均已移除。未完成跨平台验收，暂不建议发布。

[接口清单](../../tests/fixtures/web-route-contract.json)以 c413e9af 的 Web 接口为基线，列出 180 组方法和路径。实际启动 Rust 服务并发送 OPTIONS 请求，174 组匹配。局域网测试还会逐一用原方法访问受保护入口，检查未配对响应。另有 6 组旧定时任务接口在原 ACP 模式下就已关闭，逐项验证仍返回 404。该检查只核对路由表，动态路径也可能误匹配，不能作为业务验收。临时任务复用项目接口实现，另用浏览器测试验证。发布检查会拒绝包含旧服务工厂、旧开关或 Fastify 的后端 JS 包。

## 启动与边界

- npm 启动器只定位本机程序、传递参数和 Node 版本。macOS 和 Linux 用 Rust 替换当前进程并保留 PID，Windows 前台启动器等待原生服务退出。Rust 解析选项、检查更新、读取托管配置和解析旧目录路径。服务在接受请求前调用共享存储迁移，`doctor` 检查同一套存储。标准输入配置仅用于嵌入测试和更新后的启动探测。
- Rust 负责端口递增、就绪提示、打开浏览器、信号处理、托管实例控制和宿主回收。开发工具和测试调用的 `createRustWebServer` 保留原管道协议，父进程关闭管道后服务退出。
- 浏览器和移动浏览器直接访问 [Axum](https://docs.rs/axum/latest/axum/) 的 HTTP 和 WebSocket 入口。Rust 校验 Host、Origin 和局域网会话，限制配对失败次数。退出会话、过期和容量淘汰会通知对应 WebSocket。
- 桌面使用 [Tauri IPC](https://v2.tauri.app/develop/calling-rust/)，无需监听 Web 端口。两端编译同一份 `crates/service` 目录服务，复用共享 SQL、项目与任务投影、提示词、应用偏好、计划和提交记录。两端保留各自的 SQLite 连接和前端事件序号，共享运行中的 ACP 会话。
- 使用 `~/.codexly/state-v2.sqlite3`，首次从旧库[只读导入](local-catalog.md#旧版数据升级与只读兼容)，保留 [SQLite WAL](https://www.sqlite.org/wal.html) 和忙等待机制。同步查询通过 [Tokio 阻塞线程池](https://docs.rs/tokio/latest/tokio/task/fn.spawn_blocking.html) 执行。Web 文件与 Git 接口沿用路径摘要作为根目录 ID，桌面保留项目 ID 加后缀的格式。
- Web 必须使用与桌面共用的 Rust ACP Host。CLI 校验平台包版本和可执行文件，Rust 在报告就绪前通过共享连接请求 `agents.progress`，等待最多 5 秒。宿主不可用时启动失败，终端提示原因，退出码为 1。仅嵌入测试显式注入 JS 夹具。请求通过有界通道发送，宿主通过反向调用访问 Rust 目录。Web 在处理宿主响应帧时固定快照水位，按项目维护有界历史，超出保留窗口时请求前端重新同步。

## 一致性与兼容性

两端共用 Rust 的目录选择、目录创建、应用探测、附件导入、日历计算、计划校验及调度循环。Web 的文件预览只允许已授权根目录中的普通文件。图片按内容指纹支持条件请求，PDF 校验签名后使用 [ReaderStream](https://docs.rs/tokio-util/latest/tokio_util/io/struct.ReaderStream.html) 从同一文件句柄按范围传输。

计划沿用旧库的 web 和 desktop 来源隔离，入口固定来源。保存和领取均核对定义和状态两项修订号。调度器在启动时先处理未决运行，再扫描到期计划。只有原子地将 claimed 改为 unknown 的进程有权发送。缺少确切回执时保留未决状态，避免重复执行。两端共用提交账本，Web 的 recoveryKey 和桌面恢复请求都在同一 SQLite 事务中核对原键、任务和未提交状态。

两端共享任务改名、置顶、归档、恢复、删除和分支参数校验。Web 在宿主确认后读取更新后的列表，满足旧客户端的响应契约。桌面保留增量 IPC 返回。工作台状态、审批和终态序号由同一份 Rust 代码投影，Web 过期的已读请求不能消除下一轮提醒。传输层各自保留 WebSocket 重放与桌面 IPC 确认机制。

Web 的工作区入口核对注册目录，拒绝外部路径、父目录跳转和符号链接。桌面仍保留本机文件选择能力。两端复用项目与 Git 工作树授权、文件索引、文本版本冲突检查、Git 读写与远端操作。Web 限制下载路径在授权根目录内，旧版可以读取目录外绝对路径，依赖该能力的场景需要重新评估。Web 返回旧版字段集合，桌面保留分页、变更统计与截断标记。

队列首次访问时读取旧 Web 的 `task_queue` 和桌面的任务队列文件。宿主校验存储格式，Rust 在 SQLite 写事务中二次核对旧数据，按消息身份合并到 `native_acp_queues`。冲突时拒绝导入并保存原数据。空队列仍保留迁移标记，删除任务时通过外键清理。两端的原生宿主统一使用 Rust 校验任务归属、写队列、重排和领取。只有明确未提交才允许退回待发送，结果未知时保留占用。旧版本不会读取新表，不能混用新旧程序操作同一队列。Rust 校验归属后分配附件批次，在宿主的任务锁释放前，根据提交后的队列回收无引用批次。宿主负责编解码和交付附件。旧版历史引用可继续读取，队列删除不会回收共用历史正文。

使用 [Axum Multipart](https://docs.rs/axum/latest/axum/extract/multipart/struct.Field.html) 分块接收浏览器上传。上传内容经临时文件进入共享附件仓储，浏览器只持有项目级标识。下载和发送前都重新校验项目归属及文件元数据。历史附件通过 ACP 宿主按任务授权导出。旧待办的 SQLite BLOB 仅在引用仍存在时按项目读取，再交给共享附件仓储检查内容，删除待办后原链接失效。暂存文件回收尚未完成。

标题检索走本地 SQLite。历史检索复用桌面分页、游标、四路并发和单个引擎失败隔离逻辑。启动和搜索测试使用独立的测试目录与模拟 Agent 验证 Codex 和 Claude 的事件、续聊与恢复。

项目待办复用原 Web v28 表，写入事务内再次校验版本。全局设置和任务设置沿用原表，项目默认值优先读取与统一项目目录关联的新表，未覆盖时读取旧表。任务设置和项目默认值联合写入放入同一事务。

## 跨进程同步与重试

两端在同一 SQLite 文件上使用[事务触发器](https://sqlite.org/lang_createtrigger.html)记录项目、任务列表、队列和应用偏好的失效标识。每个进程共用一个观察者，每 350 毫秒批量读取，WebSocket 和 [Tauri 事件](https://v2.tauri.app/develop/calling-frontend/) 分别通知客户端。日志最多保留 1024 次变更。游标落后或单批超过 128 个范围时重新同步列表，正在生成的聊天正文保持原流式连接。消息正文、凭据、绝对路径不会写入通知日志。运行中的 Agent 会话通过独立的本地连接共享。

同一数据目录下，首个取得[文件锁](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_lock)的 Rust 进程启动编译版 ACP 宿主。其他进程通过 [Unix 域套接字](https://docs.rs/tokio/latest/tokio/net/struct.UnixListener.html)或 [Windows 命名管道](https://docs.rs/tokio/latest/tokio/net/windows/named_pipe/index.html)接入。连接凭据随持锁进程更换。每个连接独立映射请求编号，响应只返回请求方。事件和快照按宿主输出顺序转发，各端在本地计算快照水位。未完成的提交在断线后不会自动重发。持锁进程退出会终止其宿主，其他进程重新选举并通知客户端重读快照，运行中的回合可能中断。

队列续发先由 Rust 选出未决记录或可发送队首，宿主检查当前回合、准备附件，写入事务重新检查顺序、正文和占用。Web 和桌面共用确定性失败原因白名单。只有宿主确认未发送时才释放占用，未知结果重启后返回 SUBMISSION_OUTCOME_UNKNOWN。两个独立 Rust Web 进程已验证项目改名同步、同宿主请求、跨进程增量和快照顺序、断线重同步和接管。Linux ARM64 已通过容器内 Rust 测试，Ubuntu 22.04 ARM64 已验证二进制启动、首页、健康和项目列表。Windows 命名管道模块已单独通过 MSVC 目标类型检查，完整构建和原生运行待验证。

## 迁移范围

| 模块         | 已接入                                                                           | 仍需验收                                                                                                         |
| ------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 服务         | Axum 静态资源、HTTP、WS、配对、撤销、诊断 ZIP、事件指标、版本查询与更新          | 长连接压力、真实更新和重启                                                                                       |
| 项目与工作区 | 项目管理、目录、编辑、文件搜索、图片与 PDF、Git、工作树                          | 多根目录、宿主打开、平台差异                                                                                     |
| 任务         | 目录、快照、文本与附件、队列、归档、导航、活动、审批、异步问题、搜索、引导与中断 | 旧版未决提交恢复、Agent 故障、历史附件回收                                                                       |
| ACP          | 模型、注册、安装、认证、配置、会话和导入                                         | 真实账号、不同 Agent 的能力差异                                                                                  |
| 共享服务     | 目录、SQLite、文件和 Git、任务状态与事件序号、队列领取、计划调度、Bing 背景缓存  | Rust 选择续发消息并原子领取，TypeScript 宿主执行投递和附件协调。跨进程缓存同步覆盖项目、任务列表、队列与应用偏好 |
| 应用         | 偏好、旧设置兼容、提示词优化、常用提示词、待办、计划、宠物                       | 旧客户端实时权限变更、错误语义和交互验收                                                                         |

旧账号、专用引擎配置和历史压缩接口在原 ACP 运行时没有对应能力。兼容入口校验参数并返回错误，客户端继续走 ACP 认证和设置。诊断日志只收集路由模板和指定关联字段。下载绑定会话、限两份、五分钟内单次领取。更新通过安装目录外的一次性 Rust 进程 执行 npm 校验、备份和失败回滚，不提供端口。

本地构建只生成本机服务。发布作业采用 [GitHub 托管运行器](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) 和[工作流构件](https://docs.github.com/en/actions/tutorials/store-and-share-data) 汇总 macOS x64 / arm64、Windows x64 和 Linux x64 / arm64 文件。打包前核对五个服务文件和 Windows 无控制台登录入口，CLI 按系统和架构选择。尚未在全部目标系统执行发布作业。

## Web 宿主分发

主包使用 [pnpm 打包钩子](https://pnpm.io/pnpmfile#hooksbeforepackingpkg-dir-context-pkg--promisepkg)在 `optionalDependencies` 中声明五个同版本的平台包 `@bryanhu/codexly-acp-host-<平台>-<架构>`。[npm 按操作系统、架构和 libc 筛选](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#os)，Linux 构建面向 glibc。当前平台包是 Web 启动的必需依赖。CLI 需要 Node.js 24 及以上。源码构建通过 `pnpm build:node` 生成本机宿主，用户无需安装 Rust 工具链。

macOS arm64、macOS x64、Windows x64 和 Linux x64 直接取桌面构建的 sidecar。Linux arm64 单独运行同一套原生编译脚本。各平台核对运行时清单、摘要和协议，随包提供 项目与 Rust ACP SDK 许可。发布作业汇总并验证五个压缩包，在 Linux x64 验证编译宿主的实际响应和缺包、版本不符、文件缺失及损坏时的终端报错，先发平台包再发主包。首次发布需为五个包分别配置 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)，工作流为 `release.yml`，环境为 `npm`。

本机可在 `pnpm build` 后验证当前平台的发布包。

```sh
pnpm build:desktop-runtime
node tools/stage-web-acp.mjs
npm pack ./.artifacts/web-acp --pack-destination .artifacts
pnpm package:check .artifacts
```

## 隔离验证

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test:acp-host
cargo test --locked --manifest-path crates/Cargo.toml
pnpm exec vitest run src/rust-web-server.test.ts src/rust-project-directories.test.ts src/rust-assets.test.ts src/cli-claude-start.test.ts tests/realtime-path.test.ts tests/git-post-commit-http.test.ts apps/web/vite.proxy.test.ts src/cli-native.test.ts packages/provider-acp/src/host.test.ts packages/provider-acp/src/host-queue.test.ts
pnpm exec playwright test tests/e2e/lan-access.spec.ts tests/e2e/app-shell-prompt-optimization.spec.ts tests/e2e/app-shell-runtime-requests.spec.ts tests/e2e/rust-submission.spec.ts --project chromium
pnpm package:check
```

浏览器测试在独立构建副本中注入模拟 ACP Agent，取消探针只编译进测试二进制。手动执行 `node dist/cli.js start --no-open` 会读写真实应用目录。

## 发布前检查

逐条核对旧方法、路径、权限、响应体、错误、事件和幂等语义。旧 Fastify 注入测试依赖已移除，新的 HTTP 和浏览器测试尚未逐项覆盖原注入测试，需核对故障恢复、重试和实时权限变更。补测两端并发提交、跨进程队列抢占和重启恢复。在 macOS、Windows、Ubuntu 验证分发、更新、后台启动、浏览器、移动视口及桌面 WebView，对比空闲内存、首条事件延迟和大文件传输。
