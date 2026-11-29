# `@codexly/core`

维护领域模型、应用用例、ACP 运行时端口、状态机与调度边界，为 `@codexly/server` 与 `@codexly/provider-acp`（含桌面独立 `acp-host`）提供与具体智能体实现解耦的核心规则。同时导出统一数据目录解析（`app-storage-paths`）、直连 HTTP 客户端（`direct-fetch`，基于 `undici`）、持久任务队列（`persistent-task-queue`、`file-task-queue`）与历史附件存储及 Worker 池（`persistent-historical-attachment-store`、`historical-attachment-worker-pool`）。

该包只允许依赖 `@codexly/protocol`（及直连传输所需的 `undici`），不得依赖具体 Provider、Fastify HTTP 层、数据库驱动或浏览器实现。
