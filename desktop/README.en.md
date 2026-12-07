<p align="center"><img src="./public/brand/codeagent-mark.svg" alt="CodeAgent" width="88" /></p>

<h1 align="center">CodeAgent Desktop</h1>

<p align="center">A local AI coding workspace powered by ACP.</p>

[Product overview](../README.en.md) · [Download desktop](https://github.com/BryanHoo/Codexly/releases) · [简体中文](README.md)

![CodeAgent desktop workspace](../docs/images/codeagent-preview.webp)

## Get started

0.59.4 fixes conversations that get stuck while generating. It also lets you approve Codex plans in chat and copy Agent session IDs from the task menu or task board. [0.59.4 installers and release notes](https://github.com/BryanHoo/Codexly/releases/tag/v0.59.4)

1. Download the package for your system and architecture; follow [installation](docs/installation.en.md).
2. In **Settings → ACP**, install an agent from the catalog (Codex, Claude, Google Antigravity, CodeFree O, OpenCode) or select a locally discovered agent, sign in or connect a custom API, and turn it on.
3. Add a project folder, create a task, and send your request.

Packages include the shared ACP host so Bun is not required; ACP agents are installed on demand (npm-distributed agents require Node.js / npm, and Python agents require `uv`). Supported platforms are Windows 10/11 x64, Ubuntu 24.04+ x64, and macOS 14.5+ on Apple Silicon or Intel.

For Windows portable builds, extract the entire ZIP and keep the executable, `acp-host.exe`, and `runtime` directory together. Updates replace the complete directory.

## Desktop workspace

Desktop shares ACP conversations, approvals, interactive questions, task forking, cross-agent continuation, queues, project files, Git, saved prompts, and ACP scheduled plans with Web and mobile. It adds a native project terminal, standalone project file windows, global shortcuts, system notifications, a floating desktop pet, and tray integration. Enable startup at login in **Settings → General**.

User messages can be edited into the current composer and sent as new messages, preserving the original history. Completed assistant replies can be forked into new tasks, the model selector supports creating cross-agent continuation tasks, and signed-in agents show account quota next to context usage. The interface uses system fonts; elapsed-time refresh pauses in the background and recalibrates on return.

Sending focuses the new question and preserves your position while reading. Configure **Inspector initially open**, **Sticky messages**, and **Message navigation anchors** independently in **Settings → General → Editor**. Preview cited web sources and inspect ACP subagent sessions from the right inspector's **Context** tab in a dedicated dialog. Consecutive commands, tools, and image-view operations share a five-row summary window with complete output in separate detail dialogs.

File diffs expand as individual cards during streaming and move into execution history when the turn ends. Disable **Settings → General → Editor → Show file diffs separately** to restore the end-of-turn summary.

Optimize a nonempty text draft with AI using **Settings → AI generation**, then review the result before sending. The Send menu saves project todos or prompts without sending. Ordinary chat can also open its working directory in a host application from the header. Archive, restore, and permanent deletion synchronize with the underlying agent session when supported; generated text from interrupted replies survives task switches and restarts.

Toggle **Show status bar icon** in **Settings → General** to show or hide the system tray icon immediately. The choice persists after restart. Hiding it keeps the app running and preserves the behavior of minimizing to the tray when the window closes.

Open up to four task panes with independent drafts and queues. Files, Git, and the terminal follow the focused task. Discard changes to one file or a selected batch after confirmation, keeping other changes and the commit draft. See [first use](../docs/user/getting-started.en.md) and the [workspace guide](../docs/user/usage.en.md).

Drop files or images from your system file manager onto the intended task pane. Attachments belong to that pane and are not sent automatically. Switching between chat and document tabs preserves reading positions. Mermaid diagrams render on demand, without loading diagram support for ordinary conversations.

Switch the sidebar between projects and a timeline, or open the notification center for unread alerts. Tasks visible in foreground panes automatically mark their notifications as read; background tasks keep unread alerts. Reorder, pin, or bulk-close center file tabs and compare files with chat horizontally or vertically. Settings includes global or project saved prompts, inserted by title with `/` or `#` (`/` also suggests agent-published native commands); saved prompts are shared with Web and mobile browsers on the same host and refresh when a window regains focus.

Create files and folders in the project tree. The text editor provides search and replace, manual saving, unsaved markers, and disk conflict comparison. Closing files or switching projects offers Save, Don't save, or Cancel. Switching tasks in the same project returns to chat while keeping tabs and drafts. See the [workspace guide](../docs/user/usage.en.md#files-and-previews).

Marking notifications as read or resolving their requests removes the corresponding system alerts. Reading a notification does not approve an action or answer a question.

Use `⌘/Ctrl+Shift+7/8/9/0` (left, up, down, right) to split tasks and **Help → Keyboard shortcuts** to view available shortcuts. Export a diagnostic ZIP from **Settings → About** when troubleshooting.

Desktop and Web under the same OS user on the same computer share projects, tasks, schedules, saved prompts, and history projections in `~/.codexly`. Mobile access needs a separate Web server with LAN enabled; the desktop app does not host it. See [Web and mobile](../docs/user/web.en.md).

Relative links in file previews open from the current file's directory, making project documents easier to follow. Choose **Open remote repository** from the project quick-open or root directory menu to visit its repository in a browser; the action is disabled when no browsable remote is available.

## Documentation and help

- [Installation, updates, and uninstall](docs/installation.en.md)
- [Documentation index](../docs/README.md)
- [FAQ (中文)](../docs/user/faq.md) · [Diagnostics (中文)](docs/diagnostics.md) · [Crash diagnostics (中文)](../docs/operations/desktop-crash-diagnostics.md)
- [Development and builds](docs/development.en.md) · [ACP host distribution (中文)](docs/provider-runtime-management.md)
- [Client and ACP capabilities (中文)](docs/codexly-capability-matrix.md)
- [Changelog](../CHANGELOG.md) · [Issues](https://github.com/BryanHoo/Codexly/issues)

## License

[MIT](LICENSE)
