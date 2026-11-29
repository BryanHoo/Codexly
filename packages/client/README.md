# `@codexly/client`

维护电脑 Web 与移动浏览器使用的轻量 HTTP/WebSocket 客户端和协议解码边界，负责 ACP 目录与智能体管理、ACP 定时计划、应用偏好、项目文件与文本编辑、Git、全局搜索、任务/回合控制以及 Agent Event 校验、Sequence Gap 检测、重连与取消清理。

该客户端承载与具体智能体解耦的共享 ACP 协议；桌面应用直接通过 Tauri 原生传输与内置 `acp-host` 交互，不绕行 Web 服务。

该包内部仅依赖 `@codexly/protocol`（搭配 `@sinclair/typebox` 与 `uuid`），不得导入 `@codexly/server`、`@codexly/core` 或 `@codexly/provider-acp`。
