# 共享工作台

桌面和浏览器都从 [ApplicationProviders](../../../../packages/workbench/src/views/application-providers.tsx) 与[共享路由](../../../../packages/workbench/src/views/workbench-router.tsx)装配工作台。由 [WorkbenchHost](../../../../packages/workbench/src/workbench-host.ts) 注入原生或浏览器能力，SDK 由同一渲染进程的上下文提供。

- 项目、输入框、队列、时间线、审批、全局搜索、文件和 Git 检查器、定时计划、设置与通知共用视图及控制逻辑。按实际能力与可用宽度呈现，业务状态流转不得按客户端分类实现。
- 共享组件位于 `packages/ui`，纯状态推导位于 `packages/frontend-core`，请求、缓存与恢复由 [SDK](../../client/shared/index.md) 负责。工作台不导入应用目录或平台实现。
- 未发送输入和设备界面偏好可按设备保留。已提交任务、队列、计划、项目待办与共享设置以后台为准。编辑冲突要保留用户输入，异步响应先确认目标、当前视图与修订。外部写入者占用时保持历史可读。
- 修改共享交互应检查[桌面](../../desktop/frontend/index.md)和[浏览器](../../web/frontend/index.md)调用方、窄屏和分屏。业务变更同时验证[多端状态与断线恢复](../../../../docs/operations/migration-acceptance.md)。
