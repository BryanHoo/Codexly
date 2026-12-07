<p align="center">
  <img src="./apps/web/public/brand/codexly-mark.svg" alt="Codexly" width="88" />
</p>

<h1 align="center">Codexly</h1>

<p align="center">A local AI coding workspace powered by ACP, across desktop, Web, and mobile browsers.</p>

<p align="center">
  <a href="https://github.com/BryanHoo/Codexly/releases">Download desktop</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="./docs/README.md">Documentation</a> ·
  <a href="./README.md">简体中文</a>
</p>

Codexly brings AI conversations, coding tasks, project files, changes, and Git into one workspace. Work on your computer, or follow progress, answer questions, and continue tasks from a phone or tablet on the same trusted network.

Projects and ACP agent processes run on the computer hosting Codexly. Your phone needs no coding environment. Model requests and relevant context are still sent to the model service you configure.

![Codexly workspace showing the project sidebar, new chat, and task composer](docs/images/codexly-preview.webp)

## Choose how to use it

| Client  | Best for                                                                                         | Get started                                                                                                                              |
| ------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop | Daily local development with a project terminal, global shortcuts, and system tray               | [Download for macOS, Windows, or Ubuntu](https://github.com/BryanHoo/Codexly/releases) · [Installation](desktop/docs/installation.en.md) |
| Web     | Working in a computer browser or hosting a workspace on your LAN                                 | Install Node.js 24+ and [start the Web server](#web)                                                                                     |
| Mobile  | Following tasks, approving tools, and reviewing files and changes from a phone or tablet browser | Connect to a Web server with LAN access enabled; see [Mobile](#mobile)                                                                   |

Desktop supports Windows 10/11 x64, Ubuntu 24.04+ x64, and macOS 14.5+ on Apple Silicon or Intel. Packages include the shared ACP host so Bun is not required; ACP agents are installed on demand (npm-distributed agents require Node.js / npm on the host). Mobile uses a touch-friendly Web interface and requires no separate app.

## What you can do

- **Connect ACP agents**: runs exclusively on ACP v1 with a curated quick-add catalog (Codex, Claude, Google Antigravity, CodeFree O, OpenCode) plus automatic discovery of locally installed official ACP Registry agents.
- **Follow execution**: see streaming replies, generation status and output rate, commands, tools, plans, and file changes. Respond to approvals and interactive questions above the composer, queue follow-up messages persistently, and inspect subagent output and turn results in the collapsible right inspector rail.
- **Fork and continue across agents**: fork a new task branch from any completed assistant reply, or switch to another enabled ACP agent after a completed turn to create a continuation task with curated conversation history.
- **Refine and reuse prompts**: optimize a nonempty text draft with AI, save project todos or saved prompts from the Send menu, and trigger saved prompts (`/` or `#`) or agent-published native slash commands. Saved prompts are shared across desktop, Web, and mobile browsers on the same host.
- **Reuse earlier questions**: edit a user message into the current composer and send it as a new message without altering earlier history.
- **Read long conversations**: sending focuses the new question, scrolling preserves your reading position, and optional sticky messages, navigation anchors, and default-open inspector preferences help you revisit content. Preview cited sources and open operation or subagent details on demand.
- **Organize projects, tasks, and schedules**: browse by project or timeline, pin, archive, or restore conversations, clean up archived tasks by date, and export complete conversations as JSON. Open the task board and ACP scheduled tasks from the sidebar to edit plans, preview schedules, run immediately, and inspect run history.
- **Work in parallel**: open up to four task panes in the desktop app or a computer browser, drag to swap their positions, and keep independent drafts and queues. Mobile uses a single-task view.
- **Read and edit project files**: create files and folders in the project tree, browse code, Markdown, images, and PDFs, and edit supported text with manual saving, search and replace, and disk conflict comparison. Reorder, pin, or bulk-close document tabs and compare files with chat. Attach files and images or reference project files with `@`. LAN devices can download files that cannot be previewed through an explicit prompt.
- **Complete Git work**: review diffs and history, manage branches and worktrees, commit selected files, commit and push, or push existing commits. Discard changes to one file or a selected batch after confirmation.
- **Configure agents and preferences**: use the model, reasoning, and permission options returned by the ACP adapter, with defaults and per-session settings stored separately. Check account quota for signed-in agents, sync native global instruction files in **Settings → Global instructions**, and configure auxiliary generation in **Settings → AI generation**.

Drop files and images onto a task pane to attach them to that pane independently. Switching between chat and document tabs preserves reading positions. Desktop also renders Mermaid diagrams on demand and provides an integrated project terminal.

Web and desktop execute through the shared ACP runtime, supporting native session restoration and task forking from completed replies. Available actions follow the implemented ACP capabilities and agent-published options; live steering is only enabled when an adapter advertises an explicit extension. Legacy Extension Center, network proxy settings, Skills pickers, and engine-specific legacy actions are no longer provided. See [capability boundaries (中文)](docs/user/agents.md#当前功能边界).

File diffs expand as individual cards during streaming and move into execution history when the turn ends. Disable **Settings → General → Editor → Show file diffs separately** to restore the end-of-turn summary.

Relative links in file previews open from the current file's directory, making project documents easier to follow. Choose **Open remote repository** from the project quick-open or root directory menu to visit its repository in a browser; the action is disabled when no browsable remote is available.

## Quick start

**0.60.0** lets you customize the workspace name and logo, see agent update notices, and paste messages with attachments across tasks. Use `codexly` to start the Web app from the command line. [0.60.0 release notes](https://github.com/BryanHoo/Codexly/releases/tag/v0.60.0)

### Desktop

1. Download the package for your system and architecture from [Releases](https://github.com/BryanHoo/Codexly/releases).
2. In **Settings → ACP**, install an agent from the catalog (or select a locally detected agent), sign in or connect a custom API, and turn it on.
3. Add a project folder, create a task, and send your request.

For Windows portable builds, extract the entire ZIP and keep the executable, `acp-host.exe`, and `runtime` directory together. See [installation, updates, and uninstall](desktop/docs/installation.en.md).

### Web

On a computer with **Node.js 24+**, run:

```bash
npx --package @bryanhu/codexly@latest codexly start
```

The browser opens automatically. Otherwise, use the address printed in the terminal, normally `http://127.0.0.1:3210`. Keep the terminal running; press `Ctrl+C` to stop. Complete agent setup on first use, then add a project.

For regular use, install globally:

```bash
npm install --global @bryanhu/codexly@latest
codexly
```

See the [Web guide](docs/user/web.en.md) for options, background startup, and updates.

### Mobile

On the computer hosting your projects, run:

```bash
npx --package @bryanhu/codexly@latest codexly start --lan
```

Connect your phone or tablet to the same trusted LAN. Open the printed LAN address in its browser and enter the access password. Files, Git credentials, and agent settings belong to the host computer, which must remain awake with the service running.

LAN mode uses HTTP: use it only on trusted networks and never expose it directly to the internet. The desktop app does not host mobile connections; start the Web server for mobile access. See [mobile and LAN access](docs/user/web.en.md#mobile-and-lan-access).

## Connect an ACP agent

Open **Settings → ACP → Add Agent** to install Codex, Claude, Google Antigravity, CodeFree O, or OpenCode, or enable an automatically discovered official ACP Registry agent. The connected agent provides authentication, custom API routing, models, and session options. Desktop uses the local environment; browsers use the Web host. [ACP agents guide (中文)](docs/user/agents.md)

## Documentation and help

- [Documentation index](docs/README.md): user guides, architecture internals, and operations runbooks.
- [User guide (中文)](docs/user/README.md): how Codexly works, prerequisites, and full user index.
- [First task](docs/user/getting-started.en.md): connect an agent and start working.
- [Workspace guide](docs/user/usage.en.md): conversations, panes, files, Git, forking, continuation, and schedules.
- [Web guide](docs/user/web.en.md): startup, mobile connections, and updates.
- [FAQ (中文)](docs/user/faq.md): storage, cross-client use, connections, and updates.
- Export an integrated diagnostic ZIP from **Settings → About** on every client. Review its contents before sharing; see the [diagnostic guide (中文)](desktop/docs/diagnostics.md).
- [Changelog](CHANGELOG.md) · [Issues](https://github.com/BryanHoo/Codexly/issues) · [Security](SECURITY.md)
- [Contributing](CONTRIBUTING.md): development, verification, and releases.

Thanks to the [LinuxDO](https://linux.do/) community for their support.

## License

[MIT](LICENSE)
