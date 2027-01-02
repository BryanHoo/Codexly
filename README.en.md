<p align="center">
  <img src="./apps/web/public/brand/codexly-mark.svg" alt="Codexly" width="88" />
</p>

<h1 align="center">Codexly</h1>

<p align="center">A local AI coding workspace for desktop, Web, and mobile browsers.</p>

<p align="center">
  <a href="https://github.com/BryanHoo/Codexly/releases">Download desktop</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="./docs/README.md">Documentation</a> ·
  <a href="./README.md">简体中文</a>
</p>

![Codexly workspace preview](docs/images/codexly-preview.webp)

Codexly brings AI coding conversations, parallel tasks, project files, and Git workflows into one local workspace. Use your existing coding agents, accounts, and API keys on your computer, or follow progress and approve actions from a phone or tablet browser on the same trusted network.

## Key Features

- **Bring your own coding agents**: Connect Codex, Google Antigravity, or CodeFree O using your own accounts or API keys.
- **Desktop, Web, and mobile** share one local background service. Start a task on your computer, then follow replies, edit the queue, and approve actions from a paired phone. Work continues when you close the clients.
- **Parallel tasks, forks, and handoffs**: Run up to four side-by-side task panes on desktop and Web, queue follow-ups, schedule recurring tasks, fork from any completed reply, or continue a task with another agent.
- **Live execution and approvals**: Stream replies, commands, tool calls, plans, and code diffs in real time, and handle approvals or interactive prompts right above the composer. Track subagents in the main conversation and select a member to review its execution history.
- **Built-in files and Git workflow**: Browse and edit project files, review diffs, manage branches and worktrees, commit, and push—plus an integrated project terminal on desktop.
- **Local-first workflow**: Your repository files and agents run on your machine, with history and preferences stored locally (model requests go to the model service you configure).

## Quick Start

### Desktop

Supports macOS 14.5+ (Apple Silicon / Intel), Windows 10/11 (x64), and Ubuntu 24.04+ (x64).

1. Download the package for your platform from [GitHub Releases](https://github.com/BryanHoo/Codexly/releases) (see [Installation](docs/user/installation.en.md)).
2. In **Settings → ACP**, install or select an agent. Codexly checks for a local sign-in or API configuration. Sign in or configure an API if prompted. The agent turns on once connected. Codex uses the local Codex App Server. Other agents use ACP.
3. Add a project folder, create a task, and start working.

### Web

In the desktop app, go to **Settings → Web access**, turn on **Start web server**, and open the local address in a browser. The bundled server works without a separate Node.js installation. Local access requires no pairing.

To run a standalone server from a terminal, use the following command on a computer with **Node.js 24+**.

```bash
npx --package @bryanhu/codexly@latest codexly start
```

For daily use, install globally:

```bash
npm install --global @bryanhu/codexly@latest
codexly
```

### Mobile / Tablet

Set a key and enable LAN access under **Settings → Web access** on desktop or in the local browser. On a phone or tablet on the same trusted network, open the LAN address and enter the key. You can also start LAN access from the command line.

```bash
npx --package @bryanhu/codexly@latest codexly start --lan
```

See the [Web and mobile guide](docs/user/web.en.md) for CLI options, launch at login, and troubleshooting.

## Documentation & More

- **User guides**: [Documentation index](docs/README.md) · [Getting started](docs/user/getting-started.en.md) · [Workspace guide](docs/user/usage.en.md) · [ACP agents (中文)](docs/user/agents.md) · [Git workflow](docs/user/git-workflow.md) · [FAQ (中文)](docs/user/faq.md)
- **Architecture & development**: [Architecture & internals](docs/README.md#参与开发与维护) · [ACP runtime architecture (中文)](docs/internals/agent-engines.md) · [Contributing (中文)](CONTRIBUTING.md) · [Releasing & operations (中文)](docs/operations/releasing.md)
- **Support & community**: [Changelog](CHANGELOG.md) · [Issues](https://github.com/BryanHoo/Codexly/issues) · [Security](SECURITY.md)

Thanks to the [LinuxDO](https://linux.do/) community for their support.

## License

[MIT](LICENSE)
