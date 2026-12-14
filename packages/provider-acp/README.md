# `@codexly/provider-acp`（共享 ACP 运行时）

Web 与桌面端共用官方 [`@agentclientprotocol/sdk@2.15.0`](https://github.com/agentclientprotocol/typescript-sdk/releases/tag/v2.15.0) 的 ACP v1 实现（Schema 1.38.0），握手固定为 `protocolVersion: 1`，不使用 v2 预览入口。基础传输及通用内容使用稳定 `@agentclientprotocol/sdk` 入口；供应商设置、布尔配置、无回放恢复及关闭等可选能力通过 `@agentclientprotocol/sdk/unstable` 入口接入，仅在 Agent 明确声明后调用。SDK 包版本与线上协议版本分别管理，两端均从 ACP Agent 目录按需安装适配器。

Web CLI 通过 `AcpApplicationRuntime` 装配运行时，桌面端通过 Bun 编译的独立 `acp-host` 侧车与 Tauri IPC 调用同一套实现。Agent 负责会话执行与回放，Codexly 管理项目、任务身份和本地历史投影。

实现依据：[v1 初始化](https://agentclientprotocol.com/protocol/v1/initialization)、[v1 回合](https://agentclientprotocol.com/protocol/v1/prompt-turn)、[v1 会话恢复](https://agentclientprotocol.com/protocol/v1/session-setup)、[v1 子会话](https://agentclientprotocol.com/protocol/v1/subagents)和[官方 TypeScript 客户端示例](https://github.com/agentclientprotocol/typescript-sdk/blob/main/src/examples/client.ts)。保持流式背压和能力协商，不自动重试已提交的 prompt。

## 核心模块与职责

- **`AcpRuntime`**：通过动态引擎路由按项目按需装配任意合法 `AgentEngine`（`codex`、`claude`、`acp-*`）的 `AcpAgentProvider`，仅实际执行时启动目标 Agent。项目释放等待终态提交并清理进程；新连接先解析当前供应商配置，再创建或加载会话。
- **`AcpApplicationRuntime`**：实现 Core 全局运行时端口，提供 ACP 模型与配置发现、按应用偏好选择智能体的辅助生成（提交说明、提示词优化）与任务自动标题生成，以及任务分支、接续与额度查询；旧版原生引擎专属接口明确拒绝。
- **`AcpAgentCatalog` & `agent-installer` & `agent-registry-update`**：基于内置 ACP Registry 快照与 Codexly 内置 `codefree-o` 条目，支持首次启动 PATH 发现、npm / `uv` / 平台二进制托管安装（原子发布至 `agents/runtimes/<engine>/revision-<uuid>/`）、在线版本检查更新、停用与移除墓碑标记。
- **`codefree-adapter`（CodeFree O 原生适配）**：启动本机 `codefree-o serve`，通过带随机凭据的环回 HTTP 连接桥接内存 ACP 流，支持浏览器 OAuth 登录引导、原生模型/模式/命令发现、会话分支与删除、额度读取及 `/compact`。
- **`AcpAgentService` / `AcpSettingsStore` / `agent-auth-profile`**：提供 ACP 认证（含问卷与 URL 引导）、Antigravity 临时后台会话认证探测、原始 `configOptions` 与新会话默认值持久化；生产环境使用基于 SQLite 的 `AcpStorageLeases` 进行跨进程互斥与死进程锁回收（无租约注入时回退独占文件锁），文件以 `0600` 临时文件同步原子替换。
- **`startup-config` & `settings-snapshot`**：持久化脱敏后的启动配置缓存（含按模型隔离选项）与设置快照（绑定凭据及配置摘要，单项上限 2 MiB），加速冷启动渲染与首轮显式配置发送。
- **`AcpProviderRouting`**：调用协商后的 `providers/list`、`providers/set`、`providers/disable`，公开状态仅含非敏感路由字段。Codex 使用 `CODEX_HOME`（默认 `~/.codex`）中的全局配置。应用内保存的自定义 Bearer 密钥写入权限为 `0600` 的 `config.toml`，字段为 `experimental_bearer_token`。请勿分享该文件。
- **Codex 会话**使用当前配置发送。新任务和同供应商续聊沿用全局配置中的供应商 ID、认证和原生会话目录。跨供应商续聊会把上下文发给当前服务，保留原线程和供应商 ID。发送前检查全局配置和认证文件是否变化，只有跨供应商配置冲突时才隔离凭据。关闭隔离进程时将会话索引指回原生路径，恢复旧会话前按 ID 检查并修复遗留的临时路径。
- **Claude** 将 ACP 的 `main`（兼容旧标识 `anthropic`）映射到 `CLAUDE_CONFIG_DIR/settings.json` 的 `env`。保存前先验证 ACP 请求，再校验原文件并原子替换。Claude CLI 的账号存储由 CLI 自行维护。
- **`native-session-routing`** 为 Claude、OpenCode、CodeFree O、Gemini、Qwen Code 和 Copilot 检查已知原生配置文件的变更。OpenCode 和 CodeFree O 仅使用配置中明确选中的供应商及 ACP 公布的模型，保留原会话 ID。其他 Agent 通过协商的 ACP 能力配置供应商和登录。
- **`account-quota`**：聚合 Codex（`codex app-server`）、Claude、OpenCode、GitHub Copilot CLI、CodeFree O 及声明 `agentCapabilities._meta["codexly/account-quota"] === 1` 的第三方 ACP Agent（`_codexly/account/quota`）账号剩余额度查询。
- **`task-fork` & `task-continuation`**：
  - `task-fork.ts`：仅允许从已完成非后台助手回复派生分支，优先调用原生 `session/fork`（含游标），不支持时平稳降级为接续上下文前缀。
  - `task-continuation.ts`：支持跨智能体接续，短对话内联 `接续记录.md`，长对话附带 `接续摘录.md` 与完整 Markdown 附件。
- **`subagent-sessions` & `subagent-background`**：按父会话 `subagent_update` 登记并追踪子会话（单连接上限 512 项），防循环挂载、保护活跃子会话免被空闲回收，路由子会话输出与审批，并支持取消受支持的后台活动。
- **`AcpTaskTitles`**：仅为新建且无历史的空名称任务生成一次标题，收到首轮 Agent 接受/响应后后台执行（最多 2 并发），结合 SQLite `acp.title.claim` / `acp.title.finish` 确保手动改名、归档与删除始终优先。
- **`native-global-instructions`**：带乐观修订校验与回滚，原子读写各已启用 Agent 对应的原生全局指令文件（如 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`~/.config/opencode/AGENTS.md`、`copilot-instructions.md`、`QWEN.md`）。
- **`AcpHistory` & `AcpHistoryCache`**：逐回合写入 JSONL 并通过原子指针发布，分页读取上限 20 回合 / 4 MiB；支持旧版本代际清理（仅保留当前与上一代）、SQLite 存储租约保护与 256 MiB 同机 LRU 淘汰（仅淘汰确认支持 `loadSession` 的闲置正文缓存，用户上传附件独立保留）。
- **`AcpQueue`**：复用 `@codexly/core` 持久队列，支持入队、编辑、重排、删除与跨重启恢复；明确未提交时释放占用，结果未知时保留持久标记不盲目重发。
- **`AcpConnection` & `AcpProcess` & `AcpEventProjection` & `AcpPermissions` & `steering`**：管理 stdio 进程树生命周期与消息流背压；投影消息、思考、计划、工具调用、文件差异、通知与压缩状态；保留原始 `optionId`；`steering.ts` 仅在适配器显式协商 `_session/steering` 扩展时启用。
- **`AcpHost`（`host.ts`、`host-dispatch.ts`、`main.ts`）**：桌面独立 stdio JSON-lines 宿主（`ACP_HOST_VERSION = "codexly-acp-host/1"`），严格白名单分发 `agents.*`、`agent.*`、`settings.*`、`providers.*`、`application.*`、`catalog.import`、`attachment.export`、`search.occurrences` 及项目/任务/回合/队列方法；入站帧上限 8 MiB，内嵌历史附件 Worker。

## HTTP 交付路由（`@codexly/server`）

- 目录与安装：`GET /v1/acp/registry`、`GET /v1/acp/registry/progress`、`POST /v1/acp/registry/{install,update,remove}`、`PUT /v1/acp/registry/configuration`
- 智能体检查、认证、额度与配置：`GET /v1/acp/agents/:engine`、`GET /v1/acp/agents/:engine/quota`、`GET|POST /v1/acp/agents/:engine/{config-cache,settings-snapshot}`、`GET|PUT|PATCH /v1/acp/agents/:engine/defaults`、`POST /v1/acp/agents/:engine/authenticate`、`POST /v1/acp/agents/:engine/authenticate/elicitation`、`GET|PUT /v1/acp/agents/:engine/providers`、`DELETE /v1/acp/agents/:engine/providers/:providerId`
- 项目与任务会话：`POST /v1/projects/:projectId/acp/:engine/preview`、`GET|PUT /v1/projects/:projectId/tasks/:taskId/acp/config`、`GET .../acp/session`、`POST .../acp/background/cancel`
- ACP 定时计划：`/v1/acp/plans*` 与 WS `/v1/acp/plans/events`（由 `@codexly/server` 装配）

所有写接口沿用配对认证与 `Idempotency-Key` 校验，原始布尔值不做隐式类型转换。

## 独立宿主与桌面打包

- `pnpm test:acp-host`：编译真实 `acp-host` 并验证传输、目录回调、附件、队列恢复与协议边界。
- `pnpm build:desktop-runtime`：按 Tauri 目标（`CODEXLY_ACP_TARGET` / `TAURI_ENV_TARGET_TRIPLE`）用工作区锁定的 Bun 生成 `desktop/src-tauri/binaries/acp-host-<target>[.exe]` sidecar 与 `desktop/src-tauri/resources/runtime/{manifest.json,licenses/}`。
- `node --test tools/desktop-runtime-bundle.test.mjs`：校验当前平台真实产物、SHA-256 清单与版本输出。

POSIX 平台由 Rust 原生进程守卫注入 Unix 生命周期通道（`CODEXLY_ACP_LIFETIME_SOCKET`），宿主回收或硬退出时自动清理子进程组；Windows 使用原生 Job Object。

## 旧设置的只读导入

`AcpSettingsStore` 支持注入只读的 `AcpLegacySettingsSource`，在尚未存在 ACP 私有配置时于冷启动前采集一次旧版应用配置（单文件上限 512 KiB，原文件逐字节保留）。已有 ACP 显式配置后不再重读或覆盖，且不解析或改写厂商原生凭据文件。

## 验证命令

```sh
pnpm exec vitest run packages/provider-acp/src
pnpm exec tsc -b packages/provider-acp --pretty false
CODEXLY_REAL_RUNTIME_TEST=1 pnpm exec vitest run packages/provider-acp/src/official-agents.test.ts
CODEXLY_REGISTRY_RELEASE_TEST=1 pnpm exec vitest run packages/provider-acp/src/agent-installer.test.ts packages/provider-acp/src/registry-release.test.ts
CODEXLY_CODEFREE_LIVE=1 pnpm exec vitest run packages/provider-acp/src/codefree-adapter.test.ts
```

真实运行与目录发布测试默认关闭，显式传入对应环境变量启用（其中真实账号/CodeFree O 测试会消耗模型额度）。更多架构约束与协议边界见[ACP 智能体与运行时架构](../../docs/internals/agent-engines.md)与[ACP 协议接入覆盖](../../docs/internals/acp-integration-audit.md)。
