# `@codexly/protocol`

维护前后端及桌面端共享的公开协议、TypeBox JSON Schema、Agent Event v1、WebSocket 控制帧与 Snapshot checkpoint，涵盖 ACP 能力声明（`acp-capabilities`）、ACP 配置校验（`acp-config-validation`）、ACP 定时计划契约（`acp-scheduled-plan`、`acp-plan-api`）、应用偏好与辅助生成（`application-preferences`、`application-generation`）以及本地目录与任务队列存储契约。

该包位于依赖图最底层，仅依赖 `@sinclair/typebox`，不得依赖其他内部包，也不得包含运行时编排或具体智能体专有逻辑。修改计划或应用偏好 Schema 后须运行对应生成脚本同步 Node Worker 使用的 JS Schema。
