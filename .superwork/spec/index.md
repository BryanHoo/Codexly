# Codexly 工程规范

本目录记录当前项目的长期约束；需求背景保存在 [prd](../prd/index.md)，具体实施记录保存在 [plans](../plans/index.md)。项目事实与可执行验证入口见 [config.json](../config.json)。

## 项目边界

- Web 和移动浏览器使用 `apps/web`。桌面使用 `desktop/src` 与 `desktop/src-tauri`，支持 macOS、Windows、Ubuntu。
- 各端共用 `packages/workbench` 和 `packages/client`。业务只在[独立后台](../../docs/internals/rust-backend-architecture.md)执行，桌面和 Web 入口按数据目录发现或启动同一进程。
- 后台通过 `crates/acp-host` 直连本机 Codex App Server，其他智能体使用 ACP。CodeFree O 适配器位于 `crates/codefree-o-acp`。
- 以低运行占用、低传输延迟、低渲染延迟为设计约束；性能事实见 [会话加载与性能](../../docs/internals/conversation-performance.md)。

## 包与层

| 包            | 代码位置                           | 规范                                                                    |
| ------------- | ---------------------------------- | ----------------------------------------------------------------------- |
| root          | `src`、`tools`                     | [CLI 与工具](root/backend/index.md)                                     |
| desktop       | `desktop/src`、`desktop/src-tauri` | [前端](desktop/frontend/index.md)、[原生能力](desktop/backend/index.md) |
| web           | `apps/web`                         | [Web 与移动前端](web/frontend/index.md)                                 |
| protocol      | `packages/protocol`                | [公开协议](protocol/shared/index.md)                                    |
| core          | `crates/service`                   | [共享服务与存储](core/shared/index.md)                                  |
| frontend-core | `packages/frontend-core`           | [前端共享逻辑](frontend-core/shared/index.md)                           |
| ui            | `packages/ui`                      | [共享组件](ui/shared/index.md)                                          |
| workbench     | `packages/workbench`               | [共享工作台](workbench/shared/index.md)                                 |
| client        | `packages/client`                  | [客户端 SDK](client/shared/index.md)                                    |
| provider-acp  | `crates/acp-host`                  | [共享智能体宿主](provider-acp/backend/index.md)                         |
| server        | `crates/web-server`                | [独立后台和 Web 入口](server/backend/index.md)                          |

跨端规则见 [工程约束导航](guides/index.md)。开发与文档要求以 [贡献指南](../../CONTRIBUTING.md) 为事实来源。
