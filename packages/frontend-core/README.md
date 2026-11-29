# `@codexly/frontend-core`

维护电脑 Web、移动浏览器与桌面应用共用的框架无关前端状态与领域呈现逻辑，涵盖 ACP 智能体选择与原生命令投影、会话时间线与归约状态、分屏布局与文档工作区模型、设置导航与自动保存状态、常用提示词同步、对话导出、Git 变更与全局搜索逻辑。

该包仅依赖 `@codexly/protocol`，不绑定 React、DOM、Fastify HTTP 客户端或 Tauri IPC 实现，由 `apps/web` 与 `desktop` 共同消费。
