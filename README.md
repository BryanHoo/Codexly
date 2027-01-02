<p align="center">
  <img src="./apps/web/public/brand/codexly-mark.svg" alt="Codexly" width="88" />
</p>

<h1 align="center">Codexly</h1>

<p align="center">本地 AI 编程工作台，支持桌面应用、Web 与手机浏览器。</p>

<p align="center">
  <a href="https://github.com/BryanHoo/Codexly/releases">下载桌面版</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="./docs/README.md">使用文档</a> ·
  <a href="./README.en.md">English</a>
</p>

![Codexly 工作台界面](docs/images/codexly-preview.webp)

Codexly 把 AI 编程对话、多任务协作、项目文件与 Git 工作流整合在一个本地工作台中。直接使用你已有的编程智能体与账号/API，在电脑上持续开发，也可以在同一局域网的手机或平板浏览器中随时跟进进度与审批操作。

## 核心特性

- **接入主流 AI 编程智能体**：内置精选目录（Codex、Google Antigravity、CodeFree O），并自动发现本机已安装的精选智能体；使用你自己的账号或 API，按需安装与切换。
- 桌面、Web 与手机可以**同时操作同一任务**。桌面应用和 Web 服务自动复用本机后台。可在电脑上发起任务，再从已配对的手机查看输出、调整队列和审批。退出客户端后任务继续运行。
- **多任务并行与分支接续**：电脑端支持最多四分屏并行处理任务，支持消息队列、任务看板与定时任务，可从任意回复创建分支或交由其他智能体接续推进。
- **透明可控的执行过程**：实时查看回复、命令执行、工具调用、计划与代码变更，在输入框上方直接确认审批或回答智能体提问。智能体委派任务后，可在主对话中跟进子代理进度，点击成员查看执行记录。
- **内置文件与 Git 工作流**：直接浏览与编辑项目文件、审阅代码差异、管理分支与 worktree、提交并推送改动；桌面端另提供集成项目终端。
- **本地运行与数据自主**：项目代码与智能体都在你的电脑上运行，本地历史与配置保存在本机（模型请求发送至你配置的模型服务）。

## 快速开始

### 桌面端

支持 macOS 14.5+（Apple Silicon / Intel）、Windows 10/11（x64）与 Ubuntu 24.04+（x64）。

1. 从 [GitHub Releases](https://github.com/BryanHoo/Codexly/releases) 下载对应平台安装包（详见 [安装指南](docs/user/installation.md)）。
2. 打开应用后，在「设置 → ACP」安装或选择智能体。应用会读取本机登录信息或 API 配置。如有需要，按提示登录或配置 API，连接成功后自动启用。Codex 直接使用本机 Codex App Server，其他智能体使用 ACP。
3. 添加项目文件夹，新建任务即可开始编程。

### Web 端

已安装桌面版时，在「设置 → Web 访问」中开启「启动 Web 服务」，即可用本机浏览器免配对访问。桌面版内置 Web 服务，无需另装 Node.js。

如果希望用命令行独立启动，可在装有 **Node.js 24+** 的电脑上运行以下命令。

```bash
npx --package @bryanhu/codexly@latest codexly start
```

日常使用建议全局安装：

```bash
npm install --global @bryanhu/codexly@latest
codexly
```

### 手机 / 平板访问

在桌面或本机网页的「设置 → Web 访问」中设置密钥并开启局域网。手机或平板连入同一可信网络后，打开局域网地址并输入密钥。也可以用命令行直接开启局域网。

```bash
npx --package @bryanhu/codexly@latest codexly start --lan
```

更多参数、登录自启动与排查说明见 [Web 与移动端指南](docs/user/web.md)。

## 文档与更多

- **使用文档**：[文档导航](docs/README.md) · [首次使用](docs/user/getting-started.md) · [工作台使用](docs/user/usage.md) · [智能体配置](docs/user/agents.md) · [Git 工作流](docs/user/git-workflow.md) · [常见问题](docs/user/faq.md)
- **架构、原理与开发**：[架构与原理索引](docs/README.md#参与开发与维护) · [ACP 运行时架构](docs/internals/agent-engines.md) · [开发与贡献指南](CONTRIBUTING.md) · [发布与运维](docs/operations/releasing.md)
- **支持与社区**：[更新日志](CHANGELOG.md) · [问题反馈](https://github.com/BryanHoo/Codexly/issues) · [安全策略](SECURITY.md)

感谢 [LinuxDO](https://linux.do/) 社区的支持。

## 许可证

[MIT](LICENSE)
