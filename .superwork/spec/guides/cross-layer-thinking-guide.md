# Codexly 跨层契约

## 共享执行链路

- `apps/web` 和 `desktop/src` 均经 `packages/workbench` 与 `packages/client` 访问同一个 [Daemon](../../../docs/internals/rust-backend-architecture.md)。浏览器通过 Web 入口转发，桌面通过受窗口权限约束的 Tauri 桥接私有本机连接。
- 后台通过 `crates/service` 管理数据、调度与事件，按需启动 `crates/acp-host`。Codex 使用本机 App Server，其他智能体使用 ACP。客户端关闭只释放连接。

## 长期契约

- 公开请求、响应、Agent Event 与 checkpoint 定义在 `packages/protocol/src`；协议变化同时检查 SDK、后台路由、两套传输及窗口权限。
- 项目和任务目录由应用管理，任务 ID 与 provider session ID 分开，既有任务的引擎绑定保持稳定。按需启动对应智能体。见 [引擎参考](../../../docs/internals/agent-engines.md)。
- 两端业务数据共用 `~/.codexly`，目录 Schema 和迁移契约见 `packages/protocol/src/local-catalog-schema.json`、`app-storage-migration.json` 及 [本地目录与任务](../../../docs/internals/local-catalog.md)。不得从 Codex 配置目录或 Tauri 应用目录派生新业务存储。
- 事件更新保持序列、重连与 checkpoint 一致；流式正文增量不应触发全量历史重建、额外轮询或重复持久化。详见 [会话加载与性能](../../../docs/internals/conversation-performance.md)。
- Git 写操作、幂等键和目录权限遵循 [Git 工作流](../../../docs/user/git-workflow.md)；文件条件保存遵循 [文本编辑契约](../../../docs/internals/text-file-editing.md)。

## 检查项

- [ ] 从输入 Schema 跟踪到执行、存储、事件投影和两端展示，核对取消、错误与重试。
- [ ] 按 App Server 或 ACP 握手与会话能力处理配置和审批。
- [ ] 修改共享存储时同时检查 Web 和桌面入口，覆盖迁移、幂等与并发读取。
- [ ] 运行相关协议 / Provider / 交付测试、`pnpm lint:architecture` 和两端类型检查；ACP 协议变化补充 `pnpm test:acp-host`。
