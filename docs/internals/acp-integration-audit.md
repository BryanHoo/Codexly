# ACP 协议接入覆盖

面向维护 Web、移动浏览器和桌面端的开发者，说明 Codexly 对官方 ACP v1 协议的当前覆盖范围、有意保留的边界与验证入口。协议可选能力不等于不合规，Agent 是否支持某项能力均以实时握手协商为准；本文不是所有第三方 Agent 的实测兼容性认证。

## 协议基线与官方参考

- [ACP v1 概览](https://agentclientprotocol.com/protocol/v1/overview)中定义了初始化握手。Web 和桌面端共用 [Rust ACP 宿主](../../crates/acp-host/src/agents/connection.rs)，固定握手 `protocolVersion: 1`。兼容测试和 CodeFree O 适配器使用 [TypeScript SDK 2.16.0](https://github.com/agentclientprotocol/typescript-sdk/releases/tag/v2.16.0)（Schema 1.39.0）。该版本移除了会话回退草案，宿主仍兼容旧版通知。
- [会话创建与加载](https://agentclientprotocol.com/protocol/v1/session-setup)：工作目录、历史回放与恢复边界。
- [配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options)：保留 Agent 返回顺序与原始值，优先于旧 `modes`；布尔选项按客户端能力声明。
- [内容块](https://agentclientprotocol.com/protocol/v1/content)与[工具调用](https://agentclientprotocol.com/protocol/v1/tool-calls)：文本、嵌入资源、资源链接、文件差异与终端引用。
- [问卷](https://agentclientprotocol.com/protocol/v1/elicitation)、[子 Agent](https://agentclientprotocol.com/protocol/v1/subagents)、[通知与压缩](https://agentclientprotocol.com/protocol/v1/prompt-turn)：按客户端能力声明接入。
- [文件系统](https://agentclientprotocol.com/protocol/v1/file-system)与[终端](https://agentclientprotocol.com/protocol/v1/terminals)：客户端实现对应 RPC 后才声明支持，不把 Agent 自行执行等同于客户端 RPC 已接入。

## 已接入的 ACP 能力

| 能力                                                                                                                | 当前实现与边界                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| v1 初始化、stdio 与协议版本校验                                                                                     | `crates/acp-host/src/agents/connection.rs`；客户端只声明已实现能力                                                                                                                                                                                                                               |
| 新建、加载与续聊                                                                                                    | [Rust 连接](../../crates/acp-host/src/agents/connection.rs)在 `session/new` 创建的连接上直接首发。需要回放时使用 `session/load`，仅恢复活动会话时可用 `session/resume`                                                                                                                           |
| 历史目录分页发现                                                                                                    | [Rust 历史导入](../../crates/acp-host/src/agents/history.rs)按引擎查重，按 [session/list](https://agentclientprotocol.com/protocol/v1/session-list) 原样传递游标，保留循环检测和 Agent 返回量上限                                                                                                |
| 单会话关闭与原生删除                                                                                                | 按能力调用 `session/close` 和 [session/delete](https://agentclientprotocol.com/protocol/v1/session-delete)。这两种操作收到 `-32002` 时视为已完成，加载和恢复仍会返回错误                                                                                                                         |
| 任务分支（`session/fork`）                                                                                          | [Rust 分支](../../crates/acp-host/src/task/history/fork.rs)只从已完成的非后台回复派生。直接使用原生分支返回的活动会话，历史分支必须有有效游标                                                                                                                                                    |
| [会话回退草案](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/rfds/session-rewind.mdx) | [Rust 回退逻辑](../../crates/acp-host/src/agents/connection/cursors.rs) 仅对声明 `rewind` 的游标请求末轮回退。核对 `session_rewound` 与响应后提交历史。仅在草案方法返回 `-32601` 且已协商 AIR 时使用 `_session/rewind`。Agent 主动回退时通过 `session/load` 同步，无法同步时保留本地记录并提示。 |
| 子 Agent 独立会话                                                                                                   | [子会话路由](../../crates/acp-host/src/agents/connection/children.rs)按根会话隔离子 Agent 的消息和工作状态，拒绝跨任务复用会话 ID                                                                                                                                                                |
| 消息、思考、计划、工具与文件 diff                                                                                   | [消息投影](../../crates/acp-host/src/task/history/replay/items.rs)和 `packages/ui/src/agent/acp-tool-content.tsx` 逐增量处理文本、资源和工具结果                                                                                                                                                 |
| 会话通知与上下文压缩                                                                                                | 支持 `session.notices` 与 `session.compaction`；原位更新压缩状态，按需展开 Agent 摘要并支持历史重放                                                                                                                                                                                              |
| 权限请求、取消与原生问卷                                                                                            | [Rust 连接](../../crates/acp-host/src/agents/connection.rs)保留原始 `optionId`，支持聊天与独立认证中的 URL 和表单交互                                                                                                                                                                            |
| 会话信息、配置选项与原生命令                                                                                        | [会话设置](../../crates/acp-host/src/agents/settings.rs)处理 `configOptions`、`modes` 和提前到达的命令公告，缓存脱敏设置快照                                                                                                                                                                     |
| 图片输入、文件引用与上下文占用                                                                                      | [前台回合](../../crates/acp-host/src/task/history/turn.rs)校验图片能力和预算，展示上下文占用                                                                                                                                                                                                     |
| 跨智能体接续与原生全局指令                                                                                          | [跨智能体接续](../../crates/acp-host/src/task/history/continuation.rs)支持长对话摘录和完整 Markdown 附件。[全局指令](../../crates/acp-host/src/agents/instructions.rs)原子同步至各已启用 Agent                                                                                                   |
| 账号额度与 CodeFree O 原生适配                                                                                      | [账号额度](../../crates/acp-host/src/agents/quota.rs)支持第三方只读扩展 `_codexly/account/quota`。CodeFree O 独立包通过 stdio 对接宿主，管理 `codefree-o serve`                                                                                                                                  |
| 运行中引导                                                                                                          | [Rust 引导](../../crates/acp-host/src/task/history/turn/steering.rs)仅对明确协商引导的 Codex ACP 正式版 2.8.0 及以上启用                                                                                                                                                                         |

排队、全局搜索、ACP 定时计划、256 MiB 历史正文缓存与 SQLite 跨进程租约属于 Codexly 应用能力，不替代 ACP 原生能力声明。详见[ACP Agent 与连接参考](agent-engines.md)和[本地目录与任务](local-catalog.md)。

## 当前有意未接入或受限项

| 类别                             | 当前状态与说明                                                                                                                               |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 客户端文件系统 RPC（`fs/*`）     | 未声明 `fs`；由 Agent 自身读写工作区磁盘。如需向 Agent 暴露编辑器未保存草稿，需先打通共享缓冲区与路径授权                                    |
| 客户端终端 RPC（`terminal/*`）   | 未声明 `terminal`；由 Agent 自行执行命令。标准终端引用暂不直接查询流式输出                                                                   |
| 通用会话 MCP / 多根目录传参      | 通用会话未配置额外的 MCP 服务。Agent 声明 `additionalDirectories` 后才传入经授权和重新校验的目录                                             |
| 富内容回退                       | 工具输出中的文本、嵌入文本资源与无凭据 HTTP(S) 链接按结构化方式展示；混合 diff / terminal、图片、音频或超过 128 块的结果整体回退为 JSON 展示 |
| 仅提供实验性旧 `models` 的 Agent | 配置入口优先消费标准 `configOptions` 与稳定 v1 `modes`；不针对非标准旧模型字段编写特判                                                       |
| 费用统计与远端 ACP 传输          | 不提供历史费用统计；远程访问统一由浏览器连接 Web 服务（`--lan`）承载，不直接暴露 ACP stdio/远端传输                                          |

## 验证入口

- ACP 运行时与适配器单测：`pnpm exec vitest run packages/provider-acp/src`
- 工具富内容与前端展示：`pnpm exec vitest run packages/ui/src/agent/acp-tool-content.test.tsx` 与 `pnpm --dir desktop test:browser tests/browser/acp-tool-content.browser.test.tsx`
- 独立宿主编译与协议测试：`pnpm test:acp-host`
- 官方目录与真机握手测试：见[ACP Agent 与连接参考 — 验证入口](agent-engines.md#验证入口)
