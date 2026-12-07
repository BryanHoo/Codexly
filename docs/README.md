# CodeAgent 文档

[产品首页](../README.md) · [English README](../README.en.md) · [下载桌面版](https://github.com/BryanHoo/Codexly/releases) · [更新日志](../CHANGELOG.md)

## 使用 CodeAgent

第一次使用请从 **[用户指南与目录](./user/README.md)** 开始，了解桌面、Web 与移动端的协作方式、使用前提和完整功能入口。

### 入门与安装

- [首次使用](./user/getting-started.md)（[English](./user/getting-started.en.md)） · [桌面安装、更新与卸载](../desktop/docs/installation.md)（[English](../desktop/docs/installation.en.md)） · [常见问题](./user/faq.md)
- [Web 与移动端](./user/web.md)（[English](./user/web.en.md)） · [Web 登录自启动](./user/web-autostart.zh-CN.md)（[English](./user/web-autostart.md)）

### 工作台与智能体

- [工作台使用](./user/usage.md)（[English](./user/usage.en.md)） · [连接与使用 ACP 智能体](./user/agents.md) · [Git 提交、分支与 worktree](./user/git-workflow.md)

### 问题排查与反馈

Web、移动浏览器和桌面端都可以在「设置 → 关于」导出诊断 ZIP；Web 端排查连接或环境问题时可在终端运行 `codexly doctor`。

- [诊断日志排查](../desktop/docs/diagnostics.md) · [Web 排查步骤](./user/web.md#排查问题) · [常见问题](./user/faq.md)
- [问题反馈](https://github.com/BryanHoo/Codexly/issues) · [安全漏洞私密报告](../SECURITY.md)

---

## 参与开发与维护

源码开发和本地验证从 [贡献指南](../CONTRIBUTING.md) 与 [桌面源码开发](../desktop/docs/development.md)（[English](../desktop/docs/development.en.md)）开始。

三类文档分工明确：`docs/user/` 只写面向最终用户的操作说明和行为边界，不出现内部实现与开发工具；`docs/internals/` 记录跨端契约、存储规则、性能预算和实现陷阱，普通改动不必同步更新；`docs/operations/` 存放维护者的发布、崩溃排障与验收手册。

### 架构约束（`docs/internals/`）

- [ACP 智能体与运行时架构](./internals/agent-engines.md)
- [ACP 协议接入覆盖](./internals/acp-integration-audit.md)
- [本地目录、存储与任务](./internals/local-catalog.md)
- [会话加载与性能](./internals/conversation-performance.md)
- [聊天与文件工作区](./internals/document-workspace.md)
- [文本文件编辑](./internals/text-file-editing.md)
- [全局搜索](./internals/global-search.md)
- [定时任务调度与幂等](./internals/scheduled-task-idempotency.md)
- 桌面专项：[三端与 ACP 能力参考](../desktop/docs/codexly-capability-matrix.md) · [桌面 ACP 宿主分发](../desktop/docs/provider-runtime-management.md) · [macOS 构建支持范围](../desktop/docs/macos-build-profiles.md)

### 运维与发布（`docs/operations/`）

- [联合发布](./operations/releasing.md) · [桌面跨平台发布](../desktop/docs/releasing.md)
- [桌面崩溃诊断](./operations/desktop-crash-diagnostics.md) · [诊断日志排查](../desktop/docs/diagnostics.md)
- [性能基线复测](../desktop/docs/performance-baseline.md)
