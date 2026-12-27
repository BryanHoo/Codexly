# Git 提交与远端同步

本指南适用于 Codexly Web（含移动端）与桌面端。在工作台 Git 面板选择项目根目录和当前分支后，可保存变更、配置远端、发布分支、获取或拉取更新，以及推送已有提交。项目根目录必须是 Git 仓库；普通子目录不会借用父目录的仓库。

## 选择操作

| 操作         | 使用场景             | 结果                                                     |
| ------------ | -------------------- | -------------------------------------------------------- |
| 提交         | 先在本地保存变更     | 用所选文件和提交信息创建本地提交，不推送                 |
| 提交并推送   | 保存变更并同步到远端 | 先创建本地提交，再推送当前分支的本地提交                 |
| 推送已有提交 | 已提交，稍后再同步   | 推送当前分支已有提交，不创建新提交，不改动暂存区或工作区 |

变更工作区顶部显示当前分支、推送目标与待推送/待拉取数量，中间审查文件，底部编辑提交信息。顶部推送入口始终可见，未提交文件不影响推送已有提交。主按钮执行「提交」；从「更多 Git 操作」选择「提交并推送」，独立推送统一使用顶部入口。

提交信息草稿按项目、工作树和分支保存在当前设备，刷新或重新打开后保留。每次打开「变更」默认全选当前文件，包含已暂存和未暂存文件；打开后可取消勾选，普通刷新保留本次选择。项目审阅将部分暂存文件的未暂存和已暂存改动分段展示。提交面板只提交该文件的已暂存内容，面板内的差异预览和 AI 使用相同范围。桌面分页中的全选仅针对已加载文件，后续新增文件或继续加载不自动扩大提交范围。

提交信息使用单一输入框，支持多行内容。可在「设置 → AI 生成」控制「生成 Git 提交信息」。启用后，点击「AI 生成」，结果会直接替换当前提交信息。生成期间可取消并保留草稿，完成后可通过「撤销生成」恢复替换前的内容。修改所选文件后，迟到结果会被丢弃。成功提交后清除已使用的草稿，失败后可继续编辑。

顶部工具栏展示当前分支与推送目标、待推送/待拉取数量和下一步操作；状态切换不改变文件列表的位置。同步后主操作为获取更新；获取进度显示在获取入口。配置、状态检查和远端信息位于更多菜单，发布分支与创建分支使用弹窗。未推送数量可点击打开历史；检查时间、地址和提交哈希在信息弹窗中展示。失败时显示简短原因与详情入口，完整建议放在弹窗中。

历史中的「未推送」标记表示该提交尚未包含在当前推送目标的本地远端引用中。点击变更顶部的「待推送 N 个提交」可打开当前项目历史；推送成功后标记自动更新。状态依据已获取的远端引用，需要最新远端信息时先获取更新；没有明确推送目标或对应引用时不猜测状态。

## 丢弃单个或多个文件

单文件丢弃：在「变更」列表悬停或聚焦文件行，点击行尾的恢复图标（触屏常显）。批量丢弃：勾选文件，打开列表右上角「更多变更操作（⋯）」菜单，选择「丢弃所选变更」。核对弹窗中的文件列表后确认。该操作恢复所选文件的暂存及未暂存内容，并删除所选新增文件，无法撤销；未选中的变更和提交信息草稿保留。重命名会同时恢复旧路径并移除新路径。未跟踪目录中的忽略文件及嵌套仓库保留；子模块需在外部 Git 工具处理。

确认期间变更快照发生变化时，请取消并重新审阅。操作后自动刷新 Git 状态和文件视图；失败后也会刷新，避免展示部分执行之前的旧状态。单次最多选择 500 项，桌面分页只处理已加载且明确勾选的文件。

## 推送失败后继续

「提交并推送」可能完成提交但未完成推送。看到「提交已保存，推送未完成」时，本地提交已经存在；排查远端连接或权限后使用「重试推送」，无需重新提交。只执行「提交」时，结果显示「已保存到本地，尚未推送」。推送失败仅在顶部显示一次按应用语言提供的简短原因和详情入口，处理建议与技术原文在详情弹窗中展示；下方不重复显示红色错误，没有变更时留白。

尚未配置远端时点击「配置远端」，在弹窗中填写名称和地址；保存失败保留输入以便重试。已有远端但当前分支没有上游时，点击「发布分支」，审阅远端和分支后发布。首次发布会建立跟踪关系。

错误卡片按认证、权限、网络、远端更新、分支规则等原因提供处理建议，并保留提交 SHA。刷新后仍能恢复同一 HEAD 的错误分类；原始日志只放在「查看详情」弹窗，不写入持久回执。

远端包含新提交时先「获取远端更新」，再「拉取更新」。拉取要求先提交当前变更，并且只允许快进更新，不创建合并或冲突。本地与远端历史分叉，或存在未完成的 Git 操作时，请在外部 Git 工具处理，然后回到应用「刷新状态」。本软件不提供冲突编辑、标记解决、完成或取消合并。分支保护拒绝推送时可创建功能分支，再发布并到远端发起 Pull Request。

「检查远端状态」只读取 Git 主机上的本地配置与已有远端引用，界面显示本地检查时间；点击「获取远端更新」才访问网络并更新引用。提交后的状态检查会等待 Git 写操作完成再执行；提前到达的新状态不会触发竞争检查，通常无需手动重试。推送前读取当前分支的最新提交，再绑定该 HEAD 和分支执行；新增工作区修改不阻塞推送，执行期间 HEAD 或分支变化则停止并提示刷新确认后重试。只读检查可在工作区快照过期后刷新状态。Git 操作发生在运行 Codexly 的电脑上；Web 从其他设备访问时也使用服务端电脑的 Git 身份和远端认证配置。

## Commit and remote synchronization

This guide applies to Web, including mobile, and desktop. Select a project root and branch in the Git panel. The project root must be a Git repository; ordinary subdirectories do not use a parent repository.

| Action                | Result                                                                             |
| --------------------- | ---------------------------------------------------------------------------------- |
| Commit                | Create a local commit from the selected files and message, without pushing         |
| Commit and push       | Create a local commit, then push the current branch's local commits                |
| Push existing commits | Push saved commits without creating a commit or changing the index or working tree |

The workspace keeps remote actions at the top, file review in the middle and the commit editor at the bottom. Messages survive refreshes and reopening on the same device, scoped by project, worktree and branch. Each opening selects all current files by default; manual exclusions survive refreshes within that opening. Project review shows unstaged and staged changes in separate sections for each partially staged file. The commit panel uses only the staged version for its preview, AI message and commit. Newly discovered or paged files are not silently selected.

The footer uses one message field, including multiline content, and commit actions only. Control the feature with **Generate Git commit messages** in **Settings → AI generation**. When enabled, AI generation replaces the current message on success. You can cancel a pending request and keep your draft, or undo a completed generation to restore the previous message. Responses for an outdated selection are discarded. Only a successful commit clears the draft. Push existing commits from the persistent remote toolbar, even with working changes.

To discard one file, hover or focus its row and use the restore icon at the end; touch devices always show it. For a batch, select files and choose **Discard selected changes** from the file list’s more menu (⋯). Review the confirmation dialog before proceeding. Discarding restores both staged and unstaged content and deletes selected new files; it cannot be undone. Renames restore the old path and remove the new one. Other changes and the commit draft remain. Ignored files inside untracked directories and nested repositories are preserved; manage submodules in an external Git tool.

If the change snapshot becomes outdated, cancel and review again. Git status and file views refresh after success or failure. Select at most 500 entries per operation; desktop pagination includes only files explicitly selected from the loaded pages.

The toolbar shows branch and destination context, incoming/outgoing counts and the next action, keeping the file list in place when the status changes. Fetch is the primary action after synchronization, and its progress stays on its own control. The more menu contains configuration, status checks and remote information; publishing and branch creation use dialogs. Click the outgoing count to open history. Addresses, check time and commit hashes appear in the information dialog. Failures show a short reason and a details link, with full guidance in a dialog.

History marks commits as **Unpushed** when they are not included in the cached reference for the current push destination. Click **N commits to push** in Changes to open the project history. Marks refresh after a successful push. Fetch to update cached remote references; no status is guessed when the destination or its reference is unknown.

If the result says **Commit saved, push incomplete**, the local commit already exists. Resolve the remote connection or authentication problem and use **Retry push**. A plain commit shows **Saved locally, not pushed yet**. Failures appear once in the remote toolbar with guidance in the app language; original technical errors appear only in the details dialog. The area below stays blank when there are no working changes.

Use the **Configure remote** dialog to edit the destination; failed saves keep your inputs for retry. Use **Publish branch** to establish upstream tracking. The primary action adapts to connection, authentication, remote updates and repository rules; persisted receipts retain the failure category for the same HEAD, without storing raw logs.

Fetch remote updates, then pull after committing working changes. Pulls allow fast-forward updates only and do not create a merge or conflicts. Handle diverged histories or unfinished Git operations in an external Git tool, then refresh the status. The app does not provide conflict editing, marking resolved, or completing or cancelling merges. Protected-branch failures offer feature branch creation; publish that branch and open a pull request on the remote host.

Status checks read local configuration and cached remote references; fetch explicitly to update them. After a commit, automatic checks wait for Git writes to finish, so early metadata updates do not trigger competing reads or leave transient errors requiring manual retry. Pushes first read the current commit, then bind its HEAD and branch, so unrelated working edits do not block them. A concurrent commit or branch change stops the push; refresh, confirm the branch, and retry. Read-only checks can refresh an outdated worktree snapshot. Web uses the Git identity and credentials on the computer running its server, even when accessed from another device.

## Worktrees and new tasks

Open the branch menu below the composer to select an existing worktree or create a new one. These Git operations do not create a task or choose an engine. The selected directory also drives files, Git tools, and desktop terminal creation. Choose an enabled ACP agent, a model, and other settings in the composer; the first message creates the task in that directory under the original project.

Selecting a worktree from an existing conversation opens a new draft in that directory. The original conversation keeps its saved directory. Split panes retain their own draft directory and settings. The project sidebar only opens ordinary drafts.

New checkouts live at `<main-project>/.worktree/<branch-slug>`, including when creation starts from a linked worktree. Slashes in branch names become hyphens; occupied paths receive `-2`, `-3`, and so on. A local `.worktree/.gitignore` excludes the container contents without changing tracked project files. Existing tasks keep their saved paths. Dependencies and ignored environment files are not copied automatically.

Codexly creates and validates the checkout with Git and passes its path to the selected ACP agent as the session working directory. [Git worktree documentation](https://git-scm.com/docs/git-worktree)
