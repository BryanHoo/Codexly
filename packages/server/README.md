# `@codexly/server`

维护面向电脑 Web 与移动浏览器的 Fastify 5 应用装配、HTTP/WebSocket 交付、持久化适配与 Worker 生命周期。桌面应用通过 Tauri 原生层与 `acp-host` 执行，不依赖启动本服务。

服务端通过 `@codexly/provider-acp` 按任务绑定连接各 ACP 智能体，同时承载 ACP 定时计划调度、工作台宠物目录、局域网配对访问、项目文件与 Git 操作、全局搜索以及整合诊断 ZIP 归档导出。项目、任务与计划目录保存在同机共享的 `~/.codexly`，原生会话由对应智能体维护。

路由只负责输入输出与鉴权适配，领域规则留在 `@codexly/core`；浏览器不得直接访问智能体进程或本地数据库。

持久化通过 Core Repository 端口接入 `SqliteStateRepository`；全部 `better-sqlite3` 同步操作、本地目录查询与定时规则展开均在独立 `worker_threads` Worker 中执行，Fastify 主线程不直接执行阻塞式数据库访问。
