# Get started with Codexly

[User guide](README.md) · [All docs](../README.md) · [简体中文](getting-started.md)

Choose a client, connect an ACP agent, and start your first task in a local project.

## Choose a client

- **Desktop**: download from [Releases](https://github.com/BryanHoo/Codexly/releases) and follow [installation](./installation.en.md). The package includes the shared ACP host; installing npm-distributed agents still requires Node.js / npm on the host computer.
- **Computer browser**: install Node.js 24+, run the command below, and open the printed local address.
- **Phone or tablet**: add `--lan` to the command on your computer, then open the printed LAN address on your mobile device and enter the password. See [Web and mobile](web.en.md).

```bash
npx --package @bryanhu/codexly@latest codexly start
```

Web and desktop show agent scan progress on first launch. Codexly automatically enables newly discovered agents with an existing account sign-in or custom API connection. Install an assistant or connect an existing one from the setup screen. If you select **Set up later**, setup appears again the next time you open the app with no assistants enabled.

## Connect an agent

1. Open **Settings → ACP → Add Agent** to install an agent from the curated catalog (Codex, Claude, Google Antigravity, CodeFree O), or select a locally discovered agent. Each Codexly release pins the versions of managed agents for both installation and reinstallation. Codexly shows download progress for npm-distributed agents.
2. In the agent details pane, sign in using an authentication method published by the agent or connect a custom API. Agents relying on local credentials read them from the computer hosting Codexly.
3. Once connected, toggle the agent on in the left list and adjust its model, reasoning, and permission options under **Session defaults**. Desktop uses the local computer; Web and mobile use the Web host's environment. [ACP agents (中文)](agents.md)

Starting in 0.68.0, automatic discovery and new registrations cover the four agents listed above. Agents registered in earlier versions, including OpenCode, are still available in **Settings → ACP**.

After a Codexly upgrade, Codexly downloads the matching versions for enabled managed agents that are out of date. Once the download is complete, quit and reopen the desktop app or restart the Web server to switch versions. [Managed agent versions (中文)](agents.md#发现安装与版本管理)

## Start a task

1. Add a folder as a project in the sidebar. Mobile selects a folder on the Web host.
2. Open the project, create a task, and choose an enabled agent in the composer (Codex is preferred by default when enabled).
3. Select a model and adjust permissions or session options. Permission semantics differ by agent; confirmation-based modes help you inspect operations.
4. Describe a concrete goal, such as "Explain how this project starts and find its test entry points." Attach files or images, reference project files with `@`, or trigger saved prompts and agent-published native commands with `/` or `#`.
5. Follow execution and respond to approvals or questions. Review code changes in the right-side Changes panel before committing.

Use **New task** for a conversation without a project. Existing tasks keep their bound agent; after a completed turn, you can fork a new branch from a completed assistant reply, switch to another enabled agent in the model menu to create a continuation task, or start a new task with another agent.

## Next steps

- [Workspace guide](usage.en.md): queues, forking and continuation, panes, files, inspector rail, and schedules.
- [Git workflow](git-workflow.md): branches, worktrees, commits, and pushes; includes English instructions.
- [FAQ (中文)](faq.md): connections, shared data, and updates.
- [ACP agents (中文)](agents.md): catalog installation, authentication, models, quota, and capability boundaries.
