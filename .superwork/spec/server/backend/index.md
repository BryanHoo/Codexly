# 独立后台与 Web 入口

## 位置与职责

`crates/web-server/src/daemon.rs` 运行独立后台并装配统一的 Axum 路由。`gateway.rs` 保留端口和入口配置。`crates/daemon-client` 负责本机连接与选主，`crates/service` 提供文件、Git、存储、调度和宿主通信。详见 [Rust 后端架构](../../../../docs/internals/rust-backend-architecture.md)。

## 契约与检查项

- [ ] 后台按任务绑定选择智能体，Codex 直连 App Server，其他智能体使用 ACP。所有客户端使用同一个后端执行路径。
- [ ] 同步 I/O 放入阻塞线程池，业务数据统一位于 `~/.codexly`，遵循共享 Schema 与迁移契约。
- [ ] HTTP / WebSocket 交付遵循 Protocol，保留认证、目录权限、幂等和取消清理；事件按增量发送，保持背压与有界保留，避免逐 token 触发历史或统计 I/O。
- [ ] 文件读取与条件保存遵循 [文本编辑契约](../../../../docs/internals/text-file-editing.md)；Git 动作遵循 [Git 工作流](../../../../docs/user/git-workflow.md)，写锁、快照校验和幂等边界不能被路由拆分绕过。
- [ ] Git 状态快照须覆盖 HEAD、分支、暂存对象与模式以及变更文件元数据。porcelain v2 的 NUL 记录须保留完整文件路径和对象信息，提交前重新读取并校验快照。Git 工作流回归覆盖相同状态码下替换索引对象、改变索引模式和移动 HEAD。
- [ ] Git 提交接受状态列表中的完整文件选择，提交请求与状态读取共用文件数上限。Git 通过标准输入接收批量写入路径，并按字节分批读取暂存对象，最终创建一个提交。回归覆盖 800 个长路径以及未勾选的暂存文件。
- [ ] 本地任务目录和搜索分别遵循 [本地目录与任务](../../../../docs/internals/local-catalog.md)、[全局搜索](../../../../docs/internals/global-search.md)。
- [ ] 运行 `cargo test --locked --manifest-path crates/Cargo.toml`，再运行 `pnpm build` 和 `pnpm exec vitest run src/daemon.test.ts src/rust-*.test.ts`。跨端与性能验证分别见[迁移验收](../../../../docs/operations/migration-acceptance.md)和[性能基线](../../../../docs/operations/performance-baseline.md)。

## WebSocket 事件补发

- 宿主响应和事件按同一输出顺序进入后台。[宿主接收](../../../../crates/web-server/src/host.rs)在交付快照前通过 `observe_snapshot` 推进对应检查点。客户端只在同代次、同任务内合并，超窗重新同步。每条连接的 `taskViews` 单独计算，断开时不得释放其他连接的历史引用。

- 项目事件连接按 `connection.ready`、保留事件、实时事件的顺序发送。每条连接等待当前帧的写入回调再发送下一帧，事件保留窗口与单连接写缓冲分别计量。实时积压超过预算或写入超时的连接以 `1013` 退出，客户端从快照恢复。网络重连的退避在收到 `connection.ready` 所报告序号对应的事件后重置。
- [真实回环测试](../../../../src/rust-web-server.test.ts)覆盖配对撤销、心跳、快照和事件。 [客户端测试](../../../../packages/client/src/event-client.test.ts)覆盖退避及快照恢复。

## 诊断快照

- `GET /v1/diagnostics` 沿用全局访问认证，局域网模式要求有效配对 Cookie；响应为 `DiagnosticsResponseSchema`，设置 `Cache-Control: no-store`，不触发外部版本查询。
- 诊断日志限制条数和总字节，只保留允许的字段，排除正文、原始请求、凭据及任意异常附加字段。
- Web CLI 将结构化运行日志交给现有有界日志写入器。前台按实际监听端口轮转，托管运行沿用后台日志。进程退出、ACP 回合终态和 WebSocket 转发异常记录阶段、原因码和可用的关联标识。ACP 回合静默告警只记录一次，并提供是否在等待用户的状态。
- 回归入口为 `src/rust-web-server.test.ts` 与 `packages/client/src/http-client-diagnostics.test.ts`。
- `POST /v1/diagnostics/archive` 将有界应用快照写入私有临时 ZIP，清单标明 ACP 运行时。下载标识绑定创建者且只能领取一次。
- `GET /v1/diagnostics/downloads/:downloadId` 复用全局配对认证，随机标识绑定创建会话、一次领取、5 分钟失效，响应禁止缓存。生成中、待领取及传输中的归档合计最多 2 份；通过流传输，完成、断连、到期、生成失败及关闭时清理临时文件。POST 正文正常结束也会关闭请求流，不能把它误认为响应连接断开。
- 两端诊断导出见 [常见问题与诊断导出](../../../../docs/user/faq.md#怎样反馈问题) 与 [桌面崩溃诊断](../../../../docs/operations/desktop-crash-diagnostics.md)。

## Web 升级与静态入口缓存

- HTML 等无内容哈希的入口使用 `Cache-Control: no-store`，并在静态交付前忽略旧浏览器携带的 `If-None-Match` / `If-Modified-Since`。npm tarball 会固定文件时间，两个版本等长的入口可能产生相同弱 ETag，不能据此返回 304；普通、Brotli、gzip 和 SPA 深链均遵循此规则。
- `assets/` 内容哈希资源保留长期 immutable 缓存及条件请求。缺失资源返回禁止缓存的 JSON 404，不把旧 JS/CSS 请求回退成 HTML；SPA 回退仅接受页面导航，保留带点号的项目和任务深链。
- [静态资源回归](../../../../src/rust-assets.test.ts)覆盖缓存与内容协商。

## 聊天宿主应用快捷打开

- 公开聊天路由 `/v1/temporary/open-capabilities` 与 `/v1/temporary/open` 共用项目宿主应用服务。聊天不要求项目根查询参数，基准目录由服务端聊天作用域确定，不能用客户端 `rootPath` 替换；普通项目仍要求显式有效项目根。能力探测不得创建聊天运行时或订阅引擎事件。保留宿主能力访问限制、幂等和错误映射。

## ACP 模型预览取消与错误

- 模型草稿预览、辅助生成和 ACP 登录共用响应流取消边界。客户端响应连接关闭或超时才取消，处理结束释放监听和计时器。POST 正文正常结束时仍需等待调用和授权。
- `/v1/temporary/acp/{engine}/preview` 复用项目 ACP 授权和预览处理，不把客户端传入的任意路径交给 Agent。
- 预览超时使用可重试 `PROVIDER_ERROR`；Protocol 的 mutation 错误枚举包含服务端兜底 `INTERNAL_ERROR`，客户端不能把正常结构的 HTTP 500 二次误报为协议不匹配。

## 后台生命周期与调度

- 新版取得后台锁和旧宿主锁后才可迁移。检查[并发启动](../../../../crates/web-server/tests/storage_startup.rs)和[客户端恢复](../../../../src/daemon.test.ts)。禁止根据 PID 或端点文件时间强制接管。
- 关闭窗口、浏览器和 Web 入口只能释放连接。后台独立完成已接受的写入。无连接、无待执行工作时默认空闲两分钟退出，确认退出前复核宿主、目录和连接代次。
- 计划目录全端共享，规则按 UTC+8 展开。启动时事务合并旧分区。手动运行校验定义及状态修订，按运行 ID 复用重试并保留下次触发时间。已有未确认或正在领取的运行时拒绝新的领取。见[调度与幂等](../../../../docs/internals/scheduled-task-idempotency.md)。
