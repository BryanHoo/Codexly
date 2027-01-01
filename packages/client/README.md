# `@codexly/client`

桌面、Web 和移动浏览器访问[同一个 Rust 后台](../../docs/internals/rust-backend-architecture.md)。通过本包公开的 `CodexlyClient` 调用业务接口，复用协议校验、错误映射、幂等键、请求取消、快照和事件恢复。浏览器使用 HTTP 与 WebSocket。Tauri 只注入[原生传输](../../desktop/src/platform/tauri/daemon-transport.ts)和资源地址。

- `src/http-client*.ts` 提供任务、审批、计划、设置、文件、Git、搜索和诊断等操作。
- `src/event-client.ts` 从项目检查点订阅，校验会话身份和序号，超出补发范围时通知调用者重新同步。
- `src/runtime/` 维护客户端视图、任务缓存、订阅、增量提交和恢复。业务执行、权限判定和持久回执由后台负责。

本包可依赖 `@codexly/protocol` 与 `@codexly/frontend-core`。应用和工作台通过公开入口使用 SDK，传输层不得依赖具体界面、Tauri 或服务实现。
