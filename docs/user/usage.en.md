# Use the workspace

[User guide](README.md) · [All docs](../README.md) · [简体中文](usage.md) · [Getting started](getting-started.en.md)

This guide covers desktop, computer browsers, and mobile browsers. Files, Git operations, and ACP agents run on the computer hosting Codexly. Desktop adds a native project terminal, global shortcuts, system notifications, and tray integration.

## Projects and tasks

Add a disk folder as a project, or create a temporary task without project context. New projects appear at the top of the sidebar's project list. Git tools require a repository at the project root; ordinary subdirectories do not borrow a parent repository.

After moving or renaming a project folder, open the project's three-dot menu in the sidebar and choose **Link new folder**. Select the destination on the computer running Codexly and choose **Link this folder**. Codexly keeps the project name, tasks, and history, and updates task working directories under the old folder. Choose a folder that is not linked to another project and wait for running tasks in the project to finish. In Web and mobile browsers, the host's workspace permissions determine which folders you can select.

Choose **Remove project** from the project's three-dot menu to remove it from the sidebar. Add the same folder again to restore its chat history, project prompts, and settings. **Delete permanently** clears that Codexly data and cannot be undone. Both actions keep the folder and files on disk.

Pin, archive, restore, or permanently delete tasks. Permanent deletion also removes the underlying agent session when the agent supports `session/delete`. Deleting the current task opens a new chat in the same pane and preserves other panes. Sidebar shortcuts help you move between projects.

When a question needs an answer, the sidebar and task board group questions and approvals under **Needs attention**. Each task counts once. A task that needs both shows **Awaiting approval** first, then **Awaiting input** if a question remains. Select the card to open the task.

Search can find projects, tasks, messages, and files; history search coverage depends on the enabled ACP agents.

The task sidebar shows history for enabled agents. In the project or timeline view, use the agent filter to select an agent, then choose **Show more** to load the next page of matching tasks. After you confirm the CodeFree O connection, Codexly imports discoverable native sessions from the host computer in the background. Open them from their project's task list.

To look up an agent's native session, open **More actions → Copy Agent session ID** on a sidebar task or click the **ID** on its task board card. You can copy the ID once the task has established a session.

In the archive list, choose all archived tasks, tasks last updated more than 1, 3, 6, or 12 months ago, or tasks updated before a custom date. The cutoff uses midnight in your device's local calendar and excludes the cutoff date itself; the confirmation shows the exact date. Cleanup covers all archived tasks regardless of the current search. Check the scope and export conversations as needed before permanent deletion.

Open a sidebar task's **More actions → Export conversation** to save JSON with task information, all historical turns, messages, execution items, and attachment metadata. Earlier history is fetched automatically. Web and mobile browsers download to the current device; the desktop app opens a native save dialog. The export excludes attachment binaries and uses temporary disk space to assemble long conversations. Running tasks include content available while reading; the file is intended for inspection and processing and cannot be imported to restore a conversation.

Switch the sidebar between projects and a timeline grouped by Today, Yesterday, the last seven days, and Earlier. The task board follows New Task. Scheduled tasks are in the sidebar footer. Task row icons distinguish running, awaiting approval, awaiting an answer, completed, and failed states. Select a row to open its task. Visible foreground panes acknowledge corresponding system alerts. An asynchronous question shows the awaiting-answer state until it is answered or closed.

Read notifications and resolved requests remove their corresponding system alerts. Reading an alert does not approve an action or answer a question; other unread alerts for the same task remain. Notification history has automatic retention limits and prioritizes unread items, so use task history for the full record.

## Conversations, forking, continuation, and queues

In a new chat, select a quick-start suggestion to fill the composer. In project chats, saved prompts for that project appear first.

Choose a model and the permission, reasoning, and session options published by the connected ACP agent. Attach files or images, reference project files with `@`, insert saved prompts with `#`, and invoke agent-published native commands with `/`. New tasks let you pick an enabled agent (Codex is preferred by default when enabled); existing tasks stay bound to their original agent.

In a computer browser or desktop, drop files or images onto the center area of the intended task pane to attach them there. Other panes are unaffected, and nothing is sent automatically. Desktop accepts files from the system file manager; browsers use files from the current device. On mobile, use the attachment picker or supported paste actions. If import fails, check the reported file type or size before retrying.

Long pastes become text attachments. When the message, file names and inline text would exceed 1 MiB together, Codexly sends the extra text as a file. The agent needs access to that file to use its contents.

A message can include up to 1 GiB of regular files, with a limit of 512 MiB per file. Each message can also include up to 50 images, with a limit of 50 MiB per image and 256 MiB total. When images exceed the ACP inline transfer limit, Codexly sends compressed previews with links to the originals.

Select **Add folder** from the attachment menu to reference a directory on the computer running Codexly. When accessing Web over the LAN, choose the folder under **Deployment host**. On desktop, you can also drag in a folder from the file manager. A folder attachment sends a directory reference. Agents that support additional working directories can add it to the session workspace.

Select an attachment in the composer to preview images, UTF-8 text, or PDFs before sending. If your browser or system cannot preview a file, use the available open or download action. You can keep editing the draft while an ACP session reconnects. Send when the connection is ready and the Send button is available.

When you browse host files, images, or project folders in Codexly, the picker shows their last modified time in your device's local time zone.

Use **Copy message** to copy a chat message with its attachments. Paste it into another task's composer and review the draft and attachments before sending.

The composer grows with its content up to half the current viewport height. Turn on **Optimize prompts** in **Settings → AI generation**, where it is off by default. Enter text and select **Optimize prompt with AI** beside Send. The agent and model configured for AI generation rewrite the draft for you to review before sending. Canceling or encountering an error preserves the original text. Editing the draft or switching tasks protects your current input from late results.

Open the menu beside Send to save the text as a project todo or a saved prompt without sending a message. Saved prompts default to the current project in project conversations and to global scope in ordinary chat; you can select any project instead. Todos use the current project.

Save a title and instructions in **Settings → Saved prompts**, choosing global or project scope. Type `#` in chat to select a prompt by title. The prompt inserts at the cursor, preserves existing text, and does not send automatically. Project prompts override global prompts with the same title. Prompts are stored with shared host data and work across Web, mobile browsers, and desktop on the same host. Existing local prompts migrate automatically; refocusing a window refreshes changes made in another client. When space is limited, composer options such as model selection move into a menu.

Check session context usage beneath the composer. When the agent reports account quota, select the gauge beside **Context** to see quota windows, remaining allowances, and available reset times. You can refresh the figures manually. The ∞ symbol indicates an unlimited allowance.

Follow streaming replies, turn generation status and live output rate, commands, tools, plans, and file changes. Respond to approvals and interactive questions above the composer, or queue follow-ups persistently (reorder, withdraw for editing, or cancel before execution).

Follow-up messages queue by default. Choose **Settings → General → Follow-up messages → Steer** to send instructions into the current turn in supported Codex, Google Antigravity, and CodeFree O sessions. To steer once and keep the default, select **Send as a steer now** beside a queued message.

Select the edit button on a queued message to bring its text and attachments back into the composer. If the composer already contains text or attachments, confirm to replace the current draft. After switching tasks, return to the original task and choose **Resume editing** in the queue to continue.

The task appears in the sidebar as soon as you send its first message. Select the stop button beside the composer to cancel even while the agent is starting or connecting.

Approvals, questionnaires, and authentication prompts appear above the composer. Switch between questions, select options or enter a custom answer, then submit the current form. Asynchronous questions may leave the task running; answering or closing one affects only that question. Questions from completed turns move into the expandable execution history.

When Codex requests plan approval, review the plan in the **Plan approval** card above the composer and choose one of the approval actions. When Codex reports a session goal, open **Context** in the right inspector to see the goal and any available actions to pause, resume, or clear it.

When an agent provides multiple plans in one session, **Context** in the right inspector shows their descriptions and step progress together.

**Fork a task** Select the fork action on a completed, non-background assistant reply. Codex uses native thread forks. A historical fork point must uniquely identify the last reply in a completed turn. Other agents can use continuation context on the first send if they lack support for the selected fork point. If a native fork request fails, the app shows the error.

Codex can undo the most recent turn in an idle thread with paginated history and no background terminals. This changes the conversation only. File edits stay in the workspace.

When an agent reports a native session rewind, Codexly reloads the session history. If the reload fails, Codexly keeps the local history and displays a warning.

**Continue with another agent**: after a completed turn, open the model selector and pick another enabled ACP agent. Confirming **Create and send** creates a continuation task carrying your prompt plus curated history (inline for short chats, or an excerpt plus a full Markdown attachment for longer ones). Select the Markdown attachment in chat to preview the full record, or follow the back-reference link to open the original task.

Sending a new question positions its start near the top and leaves reading space below. Replies gradually use that space. Background output preserves your position while reading earlier content. In **Settings → General → Editor**, enable **Sticky messages** and **Message navigation anchors** independently. Both default to off and remember the current client's choice. Sticky summaries return to earlier questions; anchors on the right jump to messages. Turning either off keeps sending and search-result navigation available.

Web citations in replies display their source domain. Hover, click, or focus to preview the title and target address, then use the card's link to open the source. Tap on mobile; desktop opens links in the system browser. Cards use information already in the reply and do not fetch the source page.

Hover over or use the keyboard to focus a source file link in chat and preview the file and referenced lines. Click or tap the link to open the file in the workspace.

Open a chat table's actions menu and choose **Copy as Markdown** to copy the table on its own. Choose **Maximize width** to use the available chat width, or **Restore default width** to shrink it again. Scroll horizontally to read wider tables.

When an agent delegates work, the conversation shows the subagent's name, status, and latest progress at the point of delegation. Groups show separate counts for each status and give priority to running tasks. Once the main turn and all its subagents succeed, expand the completed turn to see the subagent cards again. Failed tasks and requests that need attention stay visible even when you collapse the group. **Dispatched** means only the launch is confirmed. **Idle** means the record has no confirmed outcome.

Select a member to view its assignment, replies, and execution history. The inspector's **Context** tab groups subagents by parent across turns and opens the same details. Scroll up or select text to pause automatic scrolling. Return to the bottom to resume. **Go to approval** and **Go to question** take you to the original request in the conversation, where the usual queue order applies.

Consecutive commands, tools, image-view operations, and wait activities share a group with up to five summary rows visible when expanded. Scroll within the group for more rows, or open an item's details in a separate dialog for complete parameters and output. File changes retain their diff entry point. Scrolling or opening details pauses following; returning to the bottom resumes it. Later replies collapse groups by default while preserving manual expansion. File diffs expand as individual cards during streaming and move into execution history when the turn ends. Disable **Settings → General → Editor → Show file diffs separately** to restore the end-of-turn summary.

Recent history loads first. Load older turns from the top, and expand execution groups for their details. Commands and capabilities follow the connected agent.

Use the edit button beside a user message to replace the current task's text draft with its text and focus the composer. Historical attachments are not automatically reattached; add them as needed. Review and send it as a new message; the original conversation is preserved. In split views, only that task's draft changes.

## Inspector rail, panes, and mobile

The right inspector contains **Project**, **Changes**, **History**, and **Context** tabs and starts collapsed. Use the top button on the right rail to reopen the last tab or select a shortcut below it to open a specific tab. On narrow Web screens, use the button in the task header. When the inspector opens as a drawer, click or tap outside it to close it. Change the default expansion in **Settings → General → Editor**. The **Context** tab displays turn outcomes, background activity, runtime warnings, subagents, attachment sources, and plans.

Desktop and computer browsers support up to four task panes. Use **Split layout** in the task header, a task's sidebar menu, or the blank-chat context menu. Both clients use `⌘/Ctrl+Shift+7/8/9/0` for left, up, down, and right. Open **Help → Keyboard shortcuts** for available actions on your platform.

New panes share the available space equally according to the pane count. Drag dividers to resize them. Drafts and queues are independent; files, Git, and the desktop terminal follow the focused task. Navigation from notifications, search, or the task board preserves the layout.

Use the drag handle in a task pane header to move it onto another pane to swap their positions; drop feedback identifies the target.

Mobile keeps a single-task view. Switch projects and tasks through the sidebar and open files, changes, or settings as needed. Native desktop terminals and global shortcuts are unavailable. See [mobile connections](web.en.md#mobile-and-lan-access).

## Files and previews

Open source, Markdown, images, and PDFs in center tabs while the project tree stays visible on the right. Diffs, file reviews, and commit details also use center tabs. Select **Chat** to return to the conversation. Images support zoom and pan; attachments keep their dedicated previews.

Choose **New file** or **New folder** from the project root or folder menu, enter a name, and create it. Names cannot contain path separators or reserved system names; an existing item is never overwritten. File menus also offer rename and delete. Failed operations keep your input for correction and retry. Web and mobile operate on files on the server computer, whose path and file format rules apply.

Drag document tabs to reorder them. Right-click a tab or open the tab actions menu to pin, move, or bulk-close tabs; the menu also works on mobile. Standard bulk-close actions preserve pinned tabs. Closing unsaved files offers Save, Don't save, or Cancel together for all affected files, including background tabs. Failed saves keep tabs and drafts open. Chat stays first and cannot be closed.

Use the file toolbar to compare with chat side by side or above, drag the divider to resize, and click the selected comparison button again to focus on the document. The tab bar is hidden when only chat is open. Switching tasks within the same project returns to chat while preserving file tabs, pins, and unsaved drafts without saving. Switching to another project closes that pane's file tabs after one confirmation for unsaved changes; cancelling or a failed save keeps the original task open. Each task pane owns its tabs. Mobile uses a single tab group and closes overlay sidebars when opening a file.

Switching between chat and document tabs preserves their reading positions within the current workspace; this does not promise scroll restoration after refresh or restart. Desktop can render Mermaid code blocks as diagrams on demand.

On a phone or another LAN device, download files that cannot be previewed and open them with an app on that device. Choosing the system default from the file tree, chat file links, or search results first shows a download prompt; transfer starts when you select Download. Local Web access and desktop can still open files with applications on the host.

Edit text in source mode; switch Markdown to source first. UTF-8 files up to 8 MiB are editable, preserving line endings and BOM. Other files remain read-only. Unsaved tabs show a dot. Click Save or press `⌘/Ctrl+S` to write changes; blur, file navigation, and window switching do not save automatically. Use undo and redo, `⌘/Ctrl+F` for search and replace, and `Alt+Z` to toggle line wrapping.

Failed saves keep your draft and offer retry. When the disk file changes, compare it with your draft and choose to continue editing, use the disk version, or save your draft. The latter two require confirmation, and another disk change after comparison still prevents overwriting. Pasting text preserves the file's original LF or CRLF line endings. Drafts are held in memory and may not survive refreshes, forced exits, or crashes. Confirm save status before leaving.

Relative links in file previews resolve from the current file's directory, including parent paths, encoded paths, and line references. Supported files open in the workspace; other formats use the existing host application or remote download flow. In-page anchors stay within the current file panel, and navigation preserves unsaved-change confirmation.

## Git and worktrees

Review changes, select files, and commit locally or commit and push. Push existing commits independently. A failed push preserves the local commit; resolve the connection or authentication problem and retry pushing.

After editing files in another tool, use the refresh button in the Changes panel to reload Git changes.

Choose **Open remote repository** from the project quick-open, root context menu, or root actions menu. The entry appears only for Git project roots and is disabled without a browsable remote. Web opens a new tab; desktop uses the system browser.

Use the restore icon at the end of a file row to discard that file; touch devices always show the icon. For a batch, select files and choose **Discard selected changes** from the list's more menu (⋯). Review the fixed file list before confirming. This restores staged and unstaged content and deletes selected new files; it cannot be undone. Other files and the commit draft remain. If the snapshot changes, cancel and review again. See the [Git guide](git-workflow.md).

The toolbar supports remote setup, branch publication, fetch, and fast-forward-only pull. Commit drafts are scoped to the device, project, worktree, and branch. Git uses the host computer's identity and credentials, including from mobile.

Choose or create a worktree from the branch menu beneath the composer, then send the first message there. Existing conversations retain their original directory. Dependencies and ignored environment files are not copied automatically. Resolve merge conflicts in an external Git tool. See the bilingual [Git guide](git-workflow.md).

Chat and project conversations share the header's quick-open control. Select the app button to open the working directory, or use the adjacent arrow to choose another app. Chat prefers the directory selected in the draft or the task's actual directory. The control appears only when host applications are available and is hidden for remote LAN access.

## Scheduled work

Open **Scheduled tasks** from the sidebar footer to search, filter (All / Active / Inactive), create, and edit ACP scheduled plans in a split workspace. Plan creation and editing reuse the workbench composer and raw ACP agent options, with support for attachments, recurrence rules, and upcoming run previews (calendar expansion uses UTC+8). You can also click **Run now** to trigger an immediate run without shifting the recurring cursor, and open generated tasks from the run history.

Desktop and Web show the same plans. An enabled plan with a future run keeps the background service running after you close every client. Keep the host awake. After a reboot, launch desktop or Web, or enable startup at login. An unknown outcome (`unknown`) pauses further runs and changes to that plan. Open the linked conversation in the run history to check the result.

Existing ACP scheduled plans remain available after upgrading. Recreate legacy non-ACP schedules in this workspace. Their previous run history stays outside the new plans.

## Agent and application settings

Settings are organized into three groups:

- **Shared** includes General (appearance, language, background, editor, notifications, plus desktop autostart, tray icon, and temporary workspace folder), Saved prompts, and Workbench pet.
- In **AI generation**, set the default agent and model and control task titles, Git commit messages, and prompt optimization independently. Leave custom instructions blank to use the built-in prompts. Each custom instruction can contain up to 4,000 characters.
- **Agents**: ACP (install, update, remove, authenticate, custom API routing, enable switch, and session defaults) and Global instructions (preview and sync native global instruction files such as `AGENTS.md` for enabled agents).
- **Application** includes **Web access** for managing LAN connections, pairing keys, and access to files outside the workspace. Desktop can also start and stop its web server. Paired browsers use **LAN access** to sign out. **About** includes versions, update checks, and diagnostic ZIP export.

Under **Settings → General**, you can change the **Product name** and **Brand logo**. Upload a PNG, JPEG, or WebP up to 2 MB. Remove the custom logo to restore the default icon.

On desktop, toggle **Settings → General → Show status bar icon** to control the system status bar or tray icon. It is visible by default, changes immediately, and remembers your choice after restart. Closing the window still minimizes the app to the tray. To stop a generation, use the stop control in the task. Web and mobile browsers do not offer this setting.

New sessions use the defaults in **Settings → ACP**. Selecting a model or approval policy in an existing task saves the choice immediately for that session. Available models and reasoning levels depend on the agent. [ACP agents (中文)](agents.md)

Open the agent’s details in **Settings → ACP** to edit its provider or repair a failed connection. Each time you save a custom Codex API, enter the URL first and then re-enter the API key. Changing the URL clears the key field. Codex saves custom API settings to the agent’s native configuration on the computer hosting Codexly. After a provider switch, resuming an existing task sends conversation context to the current service for Codex and for CodeFree O when its native configuration explicitly selects a provider and model. [Authentication and configuration (中文)](agents.md#认证默认配置与全局指令)

Turn off an agent in **Settings → ACP** to disconnect it and block connections from chats and background tasks. The session history is retained. Turn the agent back on to reconnect, and follow any authentication prompts.

## Data across clients

Desktop and Web share a background service for the same OS account on the same computer. Projects, tasks, schedules, saved prompts, and history live in `~/.codexly`. Open the same task on a paired phone to follow replies, edit queued messages, approve actions, or answer questions. A request handled on another device needs no further action.

**Windows permissions** Start the desktop app and Web server with the same privileges. If the background service is running as administrator, choose **Run as administrator** for the desktop app or start the Web server from an administrator terminal. Open your browser as usual. If the service is running with standard privileges, connect with standard privileges. To change the service's privileges, let active tasks finish, check for upcoming schedules, close both clients, and wait for the service to exit before restarting.

If someone else changes a queued message or a todo while you edit it, review the latest version before saving. Reconnecting restores task state. If you lose the connection during a submission, check the conversation before sending again. Unsent drafts and pane layouts stay on each device.

Submitted tasks continue when clients close. Once all clients disconnect and no work remains, the background service normally exits after about two minutes. Opening desktop or visiting a running Web server starts it again. Data does not automatically sync to a separate host. See [Backup and migration (中文)](faq.md).
