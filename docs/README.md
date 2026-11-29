# Codexly 文档

Codexly 统一基于 ACP v1 连接智能体，提供桌面应用、电脑 Web 和移动浏览器三种使用方式。移动端连接 Web 服务，项目与智能体运行在提供服务的电脑上。

[产品首页](../README.md) · [English README](../README.en.md) · [下载桌面版](https://github.com/BryanHoo/Codexly/releases)

## 安装与第一次使用

| 你想做什么                             | 中文                                            | English                                                    |
| -------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------- |
| 选择使用端、连接智能体并创建第一个任务 | [首次使用](getting-started.md)                  | [Getting started](getting-started.en.md)                   |
| 安装、更新或卸载桌面应用               | [桌面安装指南](../desktop/docs/installation.md) | [Desktop installation](../desktop/docs/installation.en.md) |
| 启动 Web、连接手机或配置局域网访问     | [Web 与移动端](web.md)                          | [Web and mobile](web.en.md)                                |
| 让 Web 服务在登录系统后启动            | [Web 登录自启动](web-autostart.zh-CN.md)        | [Web startup at login](web-autostart.md)                   |

## 日常使用

- [工作台使用](usage.md) · [Workspace guide](usage.en.md)：任务时间线、阅读导航、分支与跨智能体接续、右栏检查器、通知、队列、分屏、文件创建与编辑及定时任务。
- [Git 操作](git-workflow.md)：差异审阅、提交、远端同步、分支与 worktree，含英文说明。
- [聊天与文件工作区](document-workspace.md)：中栏标签、聊天对照、移动视图与设计依据。
- [文本编辑](text-file-editing.md)：手动保存、查找替换、未保存草稿、磁盘冲突与跨系统文件访问。
- [全局搜索](global-search.md)：项目、任务、消息与文件搜索。
- [常见问题](faq.md)：本地数据、跨端使用、连接失败与更新。

## ACP 智能体与数据参考

以下文档包含实现细节，日常使用可先读首次使用与工作台指南。

- [ACP 智能体与连接](agent-engines.md)：智能体发现与安装、CodeFree O 适配、账号额度、模型与上下文边界、跨智能体接续及历史缓存。
- [ACP 协议接入覆盖](acp-integration-audit.md)：ACP v1 已接入能力、当前边界与验证入口。
- [本地目录与任务](local-catalog.md)：同机共享数据、ACP 定时计划存储、应用偏好与旧数据升级。
- [会话加载与性能](conversation-performance.md)：历史与执行过程按需加载及容量预算。
- [定时任务调度与幂等](scheduled-task-idempotency.md)：ACP 定时计划调度、写接口幂等、恢复边界与东八区规则。

## 问题排查

Web、移动浏览器和桌面均可在「设置 → 关于」导出整合诊断 ZIP，包含应用诊断与文件清单。Web 服务默认不向终端持续输出运行日志，启动错误仍可在终端查看，按需运行 `codexly doctor`。先确认出错的使用端和智能体，再按[常见问题](faq.md)排查；[Web 诊断](web.md#排查问题)、[诊断日志指南](../desktop/docs/diagnostics.md)与[桌面崩溃诊断](desktop-crash-diagnostics.md)提供进一步分析方法。

[问题反馈](https://github.com/BryanHoo/Codexly/issues) · [安全漏洞私密报告](../SECURITY.md) · [更新日志](../CHANGELOG.md)

## 开发与维护

- [贡献指南](../CONTRIBUTING.md)：源码开发、验证、文档维护与提交约定。
- [桌面源码开发](../desktop/docs/development.md) · [English](../desktop/docs/development.en.md)。
- [三端与 ACP 能力参考](../desktop/docs/codexly-capability-matrix.md)。
- [桌面 ACP 宿主分发](../desktop/docs/provider-runtime-management.md)。
- [联合发布](releasing.md)。

当前行为以使用指南、工程规范与对应版本的更新日志为准；历史实现过程和测试产物可从 Git 历史追溯。
