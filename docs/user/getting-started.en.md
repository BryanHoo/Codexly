# Get started with Codexly

[User guide](README.md) · [All docs](../README.md) · [简体中文](getting-started.md)

Choose a client, connect an agent, and start your first task in a local project.

## Choose a client

- **Desktop**: download from [Releases](https://github.com/BryanHoo/Codexly/releases) and follow [installation](./installation.en.md). The package includes the background service and agent host. Installing npm-distributed agents still requires Node.js / npm on the host computer.
- To use a **browser on the host computer**, start the server from **Settings → Web access** on desktop or run the command below with Node.js 24+. Open the local address without pairing.
- To connect a **phone or tablet**, set a key and enable LAN access in **Settings → Web access** on desktop or in a local browser. On the other device, open the LAN address on the same trusted network and enter the key. The CLI also supports `codexly start --lan`. See [Web and mobile](web.en.md).

```bash
npx --package @bryanhu/codexly@latest codexly start
```

Web and desktop show agent scan progress on first launch. The scan checks which assistants are installed. Install an assistant or select **Set up** next to an existing one. If you select **Set up later**, setup appears again the next time you open the app with no assistants enabled.

## Connect an agent

1. Open **Settings → ACP → Add Agent** to install an agent from the curated catalog (Codex, Google Antigravity, CodeFree O), or select a locally discovered agent. Each Codexly release pins the versions of managed agents for both installation and reinstallation. Codexly shows download progress for npm-distributed agents.
2. Codexly checks the host for an existing sign-in or custom API configuration. Sign in or configure an API if prompted. Once connected, the agent turns on and its switch appears. Select **Done** to return to the workspace.
3. On subsequent visits, Codexly shows saved settings when available. Select **Detect again** to check the current connection. Once connected, use **Session defaults** to adjust the model, reasoning, and permissions. Desktop uses the local computer. Web and mobile use the Web host's environment. [ACP agents (中文)](agents.md)

Codexly connects to the local Codex CLI using App Server. Other agents use ACP. Both are managed in **Settings → ACP**.

Automatic discovery and new registrations cover the three agents listed above. Agents registered in earlier versions, including OpenCode, are still available in **Settings → ACP**.

After a Codexly upgrade, Codexly downloads the matching versions for enabled managed agents that are out of date. The background service picks up the new versions on its next start. Reopening a client while the service is running keeps the current versions. [Managed agent versions (中文)](agents.md#发现安装与版本管理)

## Start a task

1. Add a folder as a project in the sidebar. Mobile selects a folder on the Web host.
2. Open the project, create a task, and choose an enabled agent in the composer (Codex is preferred by default when enabled).
3. Select a model and adjust permissions or session options. Permission semantics differ by agent; confirmation-based modes help you inspect operations.
4. Describe a concrete goal, such as "Explain how this project starts and find its test entry points." Attach files or images, reference project files with `@`, insert saved prompts with `#`, or invoke agent-published native commands with `/`.
5. Follow execution and respond to approvals or questions. Review code changes in the right-side Changes panel before committing.

Use **New task** for a conversation without a project. Existing tasks keep their bound agent; after a completed turn, you can fork a new branch from a completed assistant reply, switch to another enabled agent in the model menu to create a continuation task, or start a new task with another agent.

## Next steps

- [Workspace guide](usage.en.md): queues, forking and continuation, panes, files, inspector rail, and schedules.
- [Git workflow](git-workflow.md): branches, worktrees, commits, and pushes; includes English instructions.
- [FAQ (中文)](faq.md): connections, shared data, and updates.
- [ACP agents (中文)](agents.md): catalog installation, authentication, models, quota, and capability boundaries.
