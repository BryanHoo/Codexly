# CodeAgent 用户指南

[全部文档](../README.md) · [产品首页](../../README.md) · [English README](../../README.en.md)

本页说明 CodeAgent 的工作方式、使用前提，以及全部用户向操作文档的入口。

## 工作方式

CodeAgent 是一个本地 AI 编程工作台，统一通过 ACP v1 连接本机上的编程智能体，支持 **桌面应用**、**电脑 Web** 和 **移动浏览器** 三种入口。

- **执行主机与访问端**：项目代码、Git 仓库和智能体进程始终运行在启动 CodeAgent 的那台电脑上。桌面应用直接在本机工作；电脑和手机浏览器连接到这台电脑启动的 Web 服务。
- **连接已有智能体**：CodeAgent 本身不提供模型，直接调用你在本机安装并登录的智能体（Codex、Claude、Google Antigravity、CodeFree O、OpenCode 或其他官方 ACP Registry 智能体）。
- **项目与任务**：每个磁盘文件夹可以添加为一个项目，也可以不选项目直接开始临时对话。单个任务绑定创建时选中的智能体；完成回合后可以基于助手回复创建任务分支，或带着整理好的上下文交由另一个智能体继续。
- **多端数据关系**：同一台电脑、同一个系统用户下，桌面应用和 Web 服务共用 `~/.codexly` 中的项目、任务、定时计划、常用提示词和历史投影。另一台电脑不会自动云同步这些本地数据，共享目录也不支持两个进程同时控制同一个正在运行的会话。

## 使用前提与预期

- **自备账号或 API**：你需要至少安装并连接一个可用的 ACP 智能体。模型请求和对话上下文会按你选择的智能体配置发送到对应模型服务。
- **主机需要保持唤醒**：手机或平板通过局域网访问时，运行 Web 服务的电脑必须保持开机、唤醒且服务在运行；定时任务同样依赖主机唤醒与服务在线。
- **桌面端不承载手机连接**：需要手机访问同机项目时，请单独启动带 `--lan` 参数的 Web 服务。局域网模式使用未加密 HTTP，仅适合可信网络，不要直接暴露到公网。
- **Git 仓库按根目录识别**：项目根目录本身是 Git 仓库时才启用 Git 面板，普通子目录不会向上借用父仓库。
- **界面偏好按设备保存**：输入框草稿、分屏布局等界面状态保留在当前客户端，不保证跨设备同步。

## 快速上手

1. **选择入口**：下载[桌面安装包](../../desktop/docs/installation.md)，或在安装了 Node.js 24+ 的电脑上运行 `npx --package @bryanhu/codexly@latest codeagent start`。
2. **连接智能体**：打开「设置 → ACP → 添加 Agent」安装或启用本机智能体，完成账号登录或自定义 API 配置，再打开左侧启用开关。
3. **开始第一个任务**：添加本地项目文件夹、新建任务，选好智能体和模型后发送需求。详细步骤见[首次使用](./getting-started.md)。
4. **按需连接手机**：在主机运行 `codeagent start --lan`，手机连同一可信局域网后打开终端显示的地址并输入密码。详见[Web 与移动端](./web.md)。

---

## 用户文档目录

### 安装与入门

- [首次使用](./getting-started.md)（[English](./getting-started.en.md)）— 选择使用端、连接第一个智能体并完成首个任务。
- [桌面安装、更新与卸载](../../desktop/docs/installation.md)（[English](../../desktop/docs/installation.en.md)）— macOS、Windows、Ubuntu 安装包与便携版说明。
- [常见问题](./faq.md) — 三端关系、本地数据位置、备份迁移、手机连不上、更新与卸载。

### 日常使用

- [工作台使用](./usage.md)（[English](./usage.en.md)）— 项目与时间线、提问与队列、分支与跨智能体接续、右栏检查器、最多四分屏、文件浏览与编辑、定时任务与设置。
- [连接与使用 ACP 智能体](./agents.md) — 安装与更新精选智能体、登录认证、自定义 API、模型与思考强度、账号额度与能力范围。
- [Git 提交、分支与 worktree](./git-workflow.md) — 审阅差异、提交、推送、丢弃更改、远端同步与 worktree（中英双语）。

### Web 服务与后台运行

- [Web 与移动端](./web.md)（[English](./web.en.md)）— 启动参数、局域网移动访问、试用 Beta、更新卸载与终端排查。
- [Web 登录自启动](./web-autostart.zh-CN.md)（[English](./web-autostart.md)）— 在 macOS、Windows、Ubuntu 登录系统后后台运行 Web 服务。

### 排查与支持

- [诊断日志排查](../../desktop/docs/diagnostics.md) — 在「设置 → 关于」导出诊断 ZIP 及常见故障检查项。
- [问题反馈](https://github.com/BryanHoo/Codexly/issues) · [安全漏洞私密报告](../../SECURITY.md)
