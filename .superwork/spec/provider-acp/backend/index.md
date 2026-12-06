# 共享 ACP 适配器与桌面宿主

Web CLI 通过 [运行时装配入口](../../../../src/cli-acp-runtime.ts) 使用 `AcpApplicationRuntime`。桌面通过 [Tauri ACP 运行时](../../../../desktop/src-tauri/src/infrastructure/acp_runtime.rs) 调用独立 `acp-host`，宿主从 [main.ts](../../../../packages/provider-acp/src/main.ts) 启动。模块职责和协议入口见 [ACP 适配器 README](../../../../packages/provider-acp/README.md)。

## 契约与检查项

- [ ] Web 与桌面共用 ACP v1 会话、历史、队列和 Agent 配置逻辑。可选能力以握手结果为准，提交结果未知时保留原提交记录。参见 [ACP 存储与恢复约束](../../core/shared/index.md#acp-生产存储与恢复)。
- [ ] 改动共享接口时核对 Web CLI 和桌面宿主。改动宿主请求或响应时同步核对 Rust 客户端的参数校验、请求身份和错误语义。
- [ ] 在仓库根目录执行 `pnpm exec vitest run packages/provider-acp/src`。涉及宿主传输或打包时，执行 `pnpm test:acp-host`。涉及 Rust 桥接时，执行 `pnpm --dir desktop check:rust`。
